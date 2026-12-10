import {
  BadGatewayException,
  ConflictException,
  ForbiddenException,
  HttpException,
  Inject,
  Injectable,
  NotFoundException,
  Optional,
  ServiceUnavailableException,
} from "@nestjs/common";
import {
  BaseService,
  enqueue,
  newEvent,
  notifyData,
  Repository,
  type Actor,
} from "@sc/nest-common";
import { createHash, randomUUID } from "node:crypto";
import {
  BeneficiaryDirectory,
  buildBeneficiarySnapshot,
  UnavailableBeneficiaryDirectory,
  type BeneficiarySnapshot,
} from "../payment-orders/beneficiary-snapshot";
import {
  PAYMENT_RESERVATION_INTENTS,
  type ReservationIntent,
} from "../payment-orders/reservation-intent";
import {
  isPayableDecision,
  isStorableAmount,
  PAYMENT_ORDERS,
  type PaymentOrder,
} from "../payment-orders/payment-order";
import { type BankTransferResponse } from "./bank-client";
import { BankProvider } from "./bank-provider";
import { isValidPayOSIdempotencyKey } from "./payos-provider";
import {
  assertLivePayoutEnabled,
  assertNonDemoLivePayout,
  assertSourceOfFundsAuthorized,
  assertTransactionLimit,
  LIVE_PAYOUT_DAILY_USAGE,
  reserveDailyPayoutLimitInTables,
} from "./live-payout-guard";
import {
  checkedRecipients,
  SettlementRecipients,
} from "./settlement-recipients";
import {
  BANK_TRANSFER_INTENTS,
  type BankTransferStatus,
  type TransferIntent,
} from "./transfer-intent";

type BankResult = Pick<
  BankTransferResponse,
  | "transferId"
  | "orderId"
  | "amountVnd"
  | "status"
  | "providerPayoutId"
  | "providerTransactionId"
  | "approvalState"
  | "transactionState"
  | "providerReference"
>;
export type TransferView = Omit<
  TransferIntent,
  | "idempotencyKey"
  | "providerIdempotencyKey"
  | "inFlightUntil"
  | "recipientIds"
  | "recoveryLeaseOwner"
  | "recoveryLeaseUntil"
  | "beneficiarySnapshot"
  | "requestPayload"
>;

@Injectable()
export class BankTransfersService {
  constructor(
    @Inject(Repository) private readonly repo: Repository,
    @Inject(BaseService) private readonly base: BaseService,
    @Inject(BankProvider) private readonly bank: BankProvider,
    @Inject(SettlementRecipients)
    private readonly recipients: SettlementRecipients,
    @Optional()
    @Inject(BeneficiaryDirectory)
    private readonly beneficiaries: BeneficiaryDirectory = new UnavailableBeneficiaryDirectory(),
  ) {}

  private view(row: TransferIntent): TransferView {
    const {
      idempotencyKey: _key,
      providerIdempotencyKey: _providerKey,
      inFlightUntil: _lease,
      recipientIds: _recipients,
      recoveryLeaseOwner: _lockOwner,
      recoveryLeaseUntil: _lockUntil,
      beneficiarySnapshot: _beneficiary,
      requestPayload: _payload,
      ...visible
    } = row;
    return visible;
  }

  private assertProvider(intent: TransferIntent) {
    const intentProvider = intent.provider ?? "SIMULATOR";
    // Historical payOS payout records are history: readable, never mutable.
    if (intentProvider === "PAYOS")
      throw new ConflictException("LEGACY_PAYOUT_READ_ONLY");
    if (intentProvider !== this.bank.name) {
      throw new ConflictException("BANK_PROVIDER_MISMATCH");
    }
  }

  private async order(id: string, actor: Actor): Promise<PaymentOrder> {
    if (actor.role !== "FINANCE_APPROVER")
      throw new ForbiddenException("PERMISSION_DENIED");
    const row = ((await this.repo.list(PAYMENT_ORDERS)) as PaymentOrder[]).find(
      (item) => item.id === id,
    );
    if (!row || row.organizationId !== actor.organizationId)
      throw new NotFoundException("RECORD_NOT_FOUND");
    return row;
  }

  private async transfer(orderId: string): Promise<TransferIntent | undefined> {
    return (
      (await this.repo.list(BANK_TRANSFER_INTENTS)) as TransferIntent[]
    ).find((row) => row.orderId === orderId);
  }

  private async confirmed(orderId: string) {
    const intent = (
      (await this.repo.list(PAYMENT_RESERVATION_INTENTS)) as ReservationIntent[]
    ).find((row) => row.orderId === orderId);
    if (!intent || intent.state !== "CONFIRMED")
      throw new ConflictException("ORDER_NOT_CONFIRMED");
  }

  async send(
    orderId: string,
    actor: Actor,
    token?: string,
  ): Promise<TransferView> {
    if (this.bank.name === "PAYOS_QR")
      throw new ConflictException("USE_QR_COLLECTION");
    const order = await this.order(orderId, actor);
    await this.confirmed(orderId);
    const recipientIds = checkedRecipients(
      await this.recipients.resolve(actor),
    );
    const now = new Date().toISOString();
    let beneficiarySnapshot: BeneficiarySnapshot | undefined;
    let referenceId: string | undefined;
    let requestPayload: Record<string, unknown> | undefined;
    let requestHash: string | undefined;
    let dailyLimitVnd: bigint | undefined;

    if (this.bank.name === "PAYOS") {
      const limits = assertLivePayoutEnabled();
      if (
        !order.decision?.evaluationId ||
        !/^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/i.test(
          order.decision.evaluationId,
        ) ||
        !/^[a-f0-9]{64}$/.test(order.decision.decisionSha256 ?? "") ||
        !isPayableDecision(order.decision.decision) ||
        !isStorableAmount(order.amountVnd)
      ) {
        throw new ConflictException("INVALID_PINNED_DECISION");
      }
      beneficiarySnapshot = buildBeneficiarySnapshot(
        order,
        await this.beneficiaries.resolveForOrder(order, token),
      );
      assertNonDemoLivePayout(actor, order, beneficiarySnapshot);
      assertSourceOfFundsAuthorized(actor, order);
      assertTransactionLimit(order.amountVnd, limits);
      dailyLimitVnd = limits.dailyLimitVnd;
      referenceId = `scw_${order.id.replaceAll("-", "")}`;
      requestPayload = {
        referenceId,
        amount: Number(order.amountVnd),
        description: `SCW ${order.milestoneId}`.slice(0, 50),
        toBin: beneficiarySnapshot.bankBin,
        toAccountNumber: beneficiarySnapshot.bankAccountNumber,
      };
      requestHash = createHash("sha256")
        .update(JSON.stringify(requestPayload))
        .digest("hex");
    }

    const fresh: TransferIntent = {
      id: randomUUID(),
      version: 1,
      createdAt: now,
      updatedAt: now,
      organizationId: order.organizationId,
      orderId: order.id,
      transferId: null,
      idempotencyKey: `payment:${order.id}`,
      ...(this.bank.name === "PAYOS"
        ? { providerIdempotencyKey: randomUUID() }
        : {}),
      amountVnd: order.amountVnd,
      provider: this.bank.name,
      ...(beneficiarySnapshot
        ? {
            providerChannelId: process.env.PAYOS_CLIENT_ID?.trim() ?? null,
            referenceId,
            beneficiarySnapshot,
            requestHash,
            requestPayload,
          }
        : {}),
      status: "PENDING",
      attempts: 0,
      reference: null,
      error: null,
      history: [],
      recipientIds,
    };
    const collections =
      dailyLimitVnd !== undefined
        ? [BANK_TRANSFER_INTENTS, LIVE_PAYOUT_DAILY_USAGE]
        : [BANK_TRANSFER_INTENTS];
    try {
      await this.repo.transact(
        collections,
        (tables) => {
          if (
            (tables[BANK_TRANSFER_INTENTS] as TransferIntent[]).some(
              (row) => row.orderId === orderId,
            )
          )
            throw new ConflictException("TRANSFER_EXISTS");
          if (dailyLimitVnd !== undefined) {
            reserveDailyPayoutLimitInTables(
              tables,
              order.organizationId,
              order.amountVnd,
              dailyLimitVnd,
              now,
            );
          }
          tables[BANK_TRANSFER_INTENTS].push(fresh);
        },
        [
          this.base.auditRecord(
            "PAYMENT_TRANSFER_INTENT",
            BANK_TRANSFER_INTENTS,
            fresh.id,
            actor,
          ),
        ],
      );
    } catch (error) {
      if (
        error instanceof ConflictException &&
        error.message === "DUPLICATE_RECORD"
      )
        throw new ConflictException("TRANSFER_EXISTS");
      throw error;
    }
    return this.dispatch(fresh, order, actor);
  }

  async get(orderId: string, actor: Actor): Promise<TransferView> {
    await this.order(orderId, actor);
    const row = await this.transfer(orderId);
    if (!row) throw new NotFoundException("TRANSFER_NOT_FOUND");
    return this.view(row);
  }

  async history(orderId: string, actor: Actor) {
    const row = await this.get(orderId, actor);
    return { orderId, transferId: row.transferId, attempts: row.history };
  }

  async reconcile(orderId: string, actor: Actor): Promise<TransferView> {
    const order = await this.order(orderId, actor);
    const row = await this.transfer(orderId);
    if (!row) throw new NotFoundException("TRANSFER_NOT_FOUND");
    return this.reconcileIntent(row, order, actor);
  }

  /** Reconcile an existing transfer intent by looking up the provider before any retry. */
  async reconcileIntent(
    row: TransferIntent,
    order: PaymentOrder,
    actor: Actor,
    options?: { allowRecoveredDispatch?: boolean; token?: string },
  ): Promise<TransferView> {
    this.assertProvider(row);
    if (row.status === "SETTLED" || row.status === "FAILED")
      return this.view(row);
    let remote: BankResult;
    try {
      remote = await this.bank.byIdempotencyKey(row.idempotencyKey, {
        providerPayoutId: row.providerPayoutId,
        referenceId: row.referenceId ?? row.idempotencyKey,
        orderId: order.id,
        amountVnd: row.amountVnd,
        toBin: row.beneficiarySnapshot?.bankBin,
        toAccountNumber: row.beneficiarySnapshot?.bankAccountNumber,
      });
    } catch (error) {
      if (!(error instanceof HttpException) || error.getStatus() !== 404)
        throw error;
      if (row.inFlightUntil && row.inFlightUntil > Date.now())
        return this.view(row);
      if (this.bank.name === "PAYOS" && row.attempts > 0) {
        const eligibleRecoveredDispatch =
          options?.allowRecoveredDispatch === true &&
          actor.role === "FINANCE_APPROVER" &&
          actor.id !== "system" &&
          order.status === "APPROVED" &&
          row.recoveredDispatchAuthorized === true &&
          isValidPayOSIdempotencyKey(row.providerIdempotencyKey) &&
          row.status === "PENDING" &&
          !row.providerPayoutId &&
          row.history.some((h) => h.outcome === "PAYOS_ERROR_605") &&
          row.history.some(
            (h) => h.outcome === "RECOVERED_PROVIDER_IDEMPOTENCY_KEY",
          );
        if (!eligibleRecoveredDispatch) {
          throw new ServiceUnavailableException(
            "PAYOS_LOOKUP_NOT_FOUND_AMBIGUOUS",
          );
        }
        await this.confirmed(order.id);
        const limits = assertLivePayoutEnabled();
        const beneficiary = buildBeneficiarySnapshot(
          order,
          await this.beneficiaries.resolveForOrder(order, options.token),
        );
        assertNonDemoLivePayout(actor, order, beneficiary);
        assertSourceOfFundsAuthorized(actor, order);
        assertTransactionLimit(row.amountVnd, limits);
        return this.dispatch(row, order, actor, {
          consumeRecoveredDispatch: true,
        });
      }
      return this.dispatch(row, order, actor);
    }
    return this.record(row, order, actor, remote);
  }

  async retry(
    orderId: string,
    actor: Actor,
    token?: string,
  ): Promise<TransferView> {
    const order = await this.order(orderId, actor);
    const row = await this.transfer(orderId);
    if (!row) throw new NotFoundException("TRANSFER_NOT_FOUND");
    if (row.status === "SETTLED" || row.status === "FAILED")
      throw new ConflictException("TRANSFER_FINAL");
    return this.reconcileIntent(row, order, actor, {
      allowRecoveredDispatch: true,
      token,
    });
  }

  /**
   * Audited recovery for an existing payOS intent rejected with error 605 before any
   * payout was created. Preserves idempotencyKey, referenceId, requestPayload, and history.
   */
  async recoverRejectedPayosIntent(
    orderId: string,
    actor: Actor,
    options: { confirmNoProviderPayout: boolean },
  ): Promise<TransferView> {
    if (!options?.confirmNoProviderPayout) {
      throw new ConflictException("EXPLICIT_CONFIRMATION_REQUIRED");
    }
    const order = await this.order(orderId, actor);
    const row = await this.transfer(orderId);
    if (!row) throw new NotFoundException("TRANSFER_NOT_FOUND");
    this.assertProvider(row);
    if (row.provider !== "PAYOS") {
      throw new ConflictException("BANK_PROVIDER_MISMATCH");
    }
    const had605 = row.history.some((h) => h.outcome === "PAYOS_ERROR_605");
    if (
      row.status !== "PENDING" ||
      row.providerPayoutId ||
      (!had605 &&
        row.error !== "PAYOS_ERROR_605" &&
        row.error !== "PAYOS_INVALID_IDEMPOTENCY_KEY")
    ) {
      throw new ConflictException("TRANSFER_NOT_ELIGIBLE_FOR_KEY_RECOVERY");
    }

    try {
      const existing = await this.bank.byIdempotencyKey(row.idempotencyKey, {
        providerPayoutId: row.providerPayoutId,
        referenceId: row.referenceId ?? row.idempotencyKey,
        orderId: order.id,
        amountVnd: row.amountVnd,
        toBin: row.beneficiarySnapshot?.bankBin,
        toAccountNumber: row.beneficiarySnapshot?.bankAccountNumber,
      });
      return this.record(row, order, actor, existing);
    } catch (error) {
      if (!(error instanceof HttpException) || error.getStatus() !== 404) {
        throw error;
      }
    }

    const now = new Date().toISOString();
    const nextProviderKey = randomUUID();
    return this.repo.transact(
      [BANK_TRANSFER_INTENTS],
      (tables) => {
        const target = (tables[BANK_TRANSFER_INTENTS] as TransferIntent[]).find(
          (item) => item.id === row.id,
        )!;
        if (target.status !== "PENDING" || target.providerPayoutId) {
          throw new ConflictException("TRANSFER_NOT_ELIGIBLE_FOR_KEY_RECOVERY");
        }
        target.providerIdempotencyKey = isValidPayOSIdempotencyKey(
          target.providerIdempotencyKey,
        )
          ? target.providerIdempotencyKey
          : nextProviderKey;
        target.recoveredDispatchAuthorized = true;
        target.recoveredDispatchAuthorizedAt = now;
        target.recoveredDispatchAuthorizedBy = actor.id;
        target.error = null;
        target.recoveryStatus = "IDLE";
        target.manualReconciliationRequired = false;
        target.nextRetryAt = null;
        target.lastRecoveryError = null;
        target.history.push({
          number: target.attempts,
          actorId: actor.id,
          at: now,
          outcome: "RECOVERED_PROVIDER_IDEMPOTENCY_KEY",
        });
        target.version++;
        target.updatedAt = now;
        return this.view(target);
      },
      [
        this.base.auditRecord(
          "PAYMENT_TRANSFER_RECOVER_KEY",
          BANK_TRANSFER_INTENTS,
          row.id,
          actor,
        ),
      ],
    );
  }

  private async claim(
    id: string,
    actor: Actor,
    options?: { consumeRecoveredDispatch?: boolean },
  ): Promise<TransferIntent> {
    return this.repo.transact(
      [BANK_TRANSFER_INTENTS],
      (tables) => {
        const row = (tables[BANK_TRANSFER_INTENTS] as TransferIntent[]).find(
          (item) => item.id === id,
        );
        if (!row || row.status === "SETTLED" || row.status === "FAILED")
          throw new ConflictException("TRANSFER_FINAL");
        if (row.inFlightUntil && row.inFlightUntil > Date.now())
          throw new ConflictException("TRANSFER_IN_PROGRESS");
        if (options?.consumeRecoveredDispatch) {
          if (!row.recoveredDispatchAuthorized) {
            throw new ConflictException("RECOVERED_DISPATCH_ALREADY_CONSUMED");
          }
          row.recoveredDispatchAuthorized = false;
        }
        row.inFlightUntil = Date.now() + 10_000;
        row.attempts++;
        row.history.push({
          number: row.attempts,
          actorId: actor.id,
          at: new Date().toISOString(),
          outcome: "SENDING",
        });
        row.version++;
        row.updatedAt = new Date().toISOString();
        return { ...row, history: [...row.history] };
      },
      [
        this.base.auditRecord(
          "PAYMENT_TRANSFER_DISPATCH",
          BANK_TRANSFER_INTENTS,
          id,
          actor,
        ),
      ],
    );
  }

  private async dispatch(
    intent: TransferIntent,
    order: PaymentOrder,
    actor: Actor,
    options?: { consumeRecoveredDispatch?: boolean },
  ): Promise<TransferView> {
    this.assertProvider(intent);
    const claimed = await this.claim(intent.id, actor, options);
    try {
      const response = await this.bank.transfer({
        idempotencyKey: claimed.idempotencyKey,
        ...(claimed.providerIdempotencyKey
          ? { providerIdempotencyKey: claimed.providerIdempotencyKey }
          : {}),
        orderId: claimed.orderId,
        amountVnd: claimed.amountVnd,
        ...(claimed.referenceId ? { referenceId: claimed.referenceId } : {}),
        ...(claimed.requestPayload &&
        typeof claimed.requestPayload.description === "string"
          ? { description: claimed.requestPayload.description }
          : {}),
        ...(claimed.beneficiarySnapshot
          ? {
              toBin: claimed.beneficiarySnapshot.bankBin,
              toAccountNumber: claimed.beneficiarySnapshot.bankAccountNumber,
            }
          : {}),
      });
      return this.record(claimed, order, actor, response);
    } catch (error) {
      const code =
        error instanceof HttpException ? error.message : "BANK_UNAVAILABLE";
      await this.repo.transact(
        [BANK_TRANSFER_INTENTS],
        (tables) => {
          const row = (tables[BANK_TRANSFER_INTENTS] as TransferIntent[]).find(
            (item) => item.id === intent.id,
          )!;
          row.error = code;
          row.inFlightUntil = undefined;
          row.history[row.history.length - 1].outcome = code;
          row.version++;
          row.updatedAt = new Date().toISOString();
        },
        [
          this.base.auditRecord(
            "PAYMENT_TRANSFER_ERROR",
            BANK_TRANSFER_INTENTS,
            intent.id,
            actor,
          ),
        ],
      );
      throw error;
    }
  }

  private async record(
    intent: TransferIntent,
    order: PaymentOrder,
    actor: Actor,
    remote: BankResult,
  ): Promise<TransferView> {
    if (
      remote.orderId !== order.id ||
      remote.amountVnd !== intent.amountVnd ||
      !remote.transferId
    )
      throw new BadGatewayException("BANK_TRANSFER_MISMATCH");
    const status: BankTransferStatus =
      remote.status === "PENDING" ? "PROCESSING" : remote.status;
    if (intent.transferId && intent.transferId !== remote.transferId)
      throw new BadGatewayException("BANK_TRANSFER_MISMATCH");
    return this.repo.transact(
      [BANK_TRANSFER_INTENTS, "outbox"],
      (tables) => {
        const row = (tables[BANK_TRANSFER_INTENTS] as TransferIntent[]).find(
          (item) => item.id === intent.id,
        )!;
        if (row.transferId && row.transferId !== remote.transferId)
          throw new BadGatewayException("BANK_TRANSFER_MISMATCH");
        if (row.status === "SETTLED" || row.status === "FAILED")
          return this.view(row);
        const terminal = status === "SETTLED" || status === "FAILED";
        // Older intents predate recipient storage. Their dispatch actor was authenticated and
        // recorded before the bank call; never use contract members or the reconciler's identity.
        const recipientIds = terminal
          ? checkedRecipients(
              row.recipientIds === undefined
                ? row.history[0]?.actorId
                  ? [row.history[0].actorId]
                  : undefined
                : row.recipientIds,
            )
          : [];
        if (terminal && row.recipientIds === undefined)
          row.recipientIds = recipientIds;
        row.status = status;
        row.transferId = remote.transferId;
        row.reference = remote.providerReference ?? remote.transferId;
        if (remote.providerPayoutId !== undefined)
          row.providerPayoutId = remote.providerPayoutId;
        if (remote.providerTransactionId !== undefined)
          row.providerTransactionId = remote.providerTransactionId;
        if (remote.approvalState !== undefined)
          row.approvalState = remote.approvalState;
        if (remote.transactionState !== undefined)
          row.transactionState = remote.transactionState;
        if (remote.providerReference !== undefined)
          row.providerReference = remote.providerReference;
        row.error = status === "FAILED" ? "BANK_FAILED" : null;
        row.inFlightUntil = undefined;
        if (terminal) {
          row.recoveryStatus = "RECOVERED";
          row.manualReconciliationRequired = false;
          row.nextRetryAt = null;
          row.lastRecoveryError = null;
          row.recoveryLeaseOwner = null;
          row.recoveryLeaseUntil = null;
        }
        if (
          row.history.length &&
          row.history[row.history.length - 1].outcome === "SENDING"
        )
          row.history[row.history.length - 1].outcome = status;
        else
          row.history.push({
            number: row.attempts,
            actorId: actor.id,
            at: new Date().toISOString(),
            outcome: `RECONCILED_${status}`,
          });
        row.version++;
        row.updatedAt = new Date().toISOString();
        if (terminal) {
          enqueue(
            tables,
            newEvent({
              type: status === "SETTLED" ? "payment.settled" : "payment.failed",
              source: "payment",
              subject: { resource: PAYMENT_ORDERS, id: order.id },
              organizationId: order.organizationId,
              actor,
              data:
                status === "SETTLED"
                  ? notifyData(recipientIds, {
                      orderId: order.id,
                      milestoneId: order.milestoneId,
                      amountVnd: order.amountVnd,
                    })
                  : notifyData(recipientIds, {
                      orderId: order.id,
                      milestoneId: order.milestoneId,
                      reason: "BANK_FAILED",
                    }),
            }),
          );
        }
        return this.view(row);
      },
      [
        this.base.auditRecord(
          "PAYMENT_TRANSFER_RESULT",
          BANK_TRANSFER_INTENTS,
          intent.id,
          actor,
        ),
      ],
    );
  }
}
