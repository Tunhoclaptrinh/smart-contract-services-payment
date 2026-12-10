import {
  BadGatewayException,
  ConflictException,
  ForbiddenException,
  Inject,
  Injectable,
  NotFoundException,
  UnauthorizedException,
} from "@nestjs/common";
import {
  BaseService,
  enqueue,
  newEvent,
  notifyData,
  Repository,
  type Actor,
  type RecordEntity,
} from "@sc/nest-common";
import { createHash, randomInt, randomUUID } from "node:crypto";
import {
  isPayableDecision,
  isStorableAmount,
  PAYMENT_ORDERS,
  type PaymentOrder,
} from "../payment-orders/payment-order";
import {
  PAYMENT_RESERVATION_INTENTS,
  recoverySystemActor,
  type ReservationIntent,
} from "../payment-orders/reservation-intent";
import { BankProvider } from "./bank-provider";
import {
  mapCollectionStatus,
  PayOSCollectionClient,
  type PayOSPaymentInfo,
  type PayOSPaymentLink,
} from "./payos-collection-client";
import { verifyCollectionSignature } from "./payos-collection-signature";
import {
  checkedRecipients,
  SettlementRecipients,
} from "./settlement-recipients";
import {
  BANK_TRANSFER_INTENTS,
  type BankTransferStatus,
  type TransferIntent,
} from "./transfer-intent";

export const PAYOS_WEBHOOK_EVENTS = "payos-webhook-events";
export const PAYOS_COLLECTION_CLIENT = "PAYOS_COLLECTION_CLIENT";

/** Fixed notice carried by every collection view: a collected QR is not a supplier payout. */
export const COLLECTION_NOTICE =
  "QR_COLLECTION_ONLY_NOT_SUPPLIER_PAYOUT" as const;

export type CollectionView = Omit<
  TransferIntent,
  | "idempotencyKey"
  | "providerIdempotencyKey"
  | "inFlightUntil"
  | "recipientIds"
  | "recoveryLeaseOwner"
  | "recoveryLeaseUntil"
  | "beneficiarySnapshot"
  | "requestPayload"
> & { notice: typeof COLLECTION_NOTICE; supplierPaid: false };

interface WebhookEventRow extends RecordEntity {
  eventKey: string;
  orderCode: number;
  paymentLinkId: string;
  reference: string | null;
  amount: number;
  outcome: string;
}

const TTL_SECONDS = (env: NodeJS.ProcessEnv = process.env) => {
  const n = Number(env.PAYOS_QR_TTL_SECONDS ?? 900);
  return Number.isSafeInteger(n) && n >= 60 && n <= 86_400 ? n : 900;
};

function frontendBase(env: NodeJS.ProcessEnv = process.env) {
  return (env.PAYOS_RETURN_BASE_URL ?? "http://127.0.0.1:5174").replace(
    /\/+$/,
    "",
  );
}

/** payOS orderCode: positive safe integer, unique per payment link. */
export function newOrderCode(): number {
  return Math.floor(Date.now() / 1000) * 1000 + randomInt(0, 1000);
}

@Injectable()
export class PaymentCollectionsService {
  constructor(
    @Inject(Repository) private readonly repo: Repository,
    @Inject(BaseService) private readonly base: BaseService,
    @Inject(BankProvider) private readonly bank: BankProvider,
    @Inject(SettlementRecipients)
    private readonly recipients: SettlementRecipients,
    @Inject(PAYOS_COLLECTION_CLIENT)
    private readonly client: PayOSCollectionClient | null,
  ) {}

  private view(row: TransferIntent): CollectionView {
    const {
      idempotencyKey: _k,
      providerIdempotencyKey: _p,
      inFlightUntil: _l,
      recipientIds: _r,
      recoveryLeaseOwner: _o,
      recoveryLeaseUntil: _u,
      beneficiarySnapshot: _b,
      requestPayload: _q,
      ...visible
    } = row;
    return { ...visible, notice: COLLECTION_NOTICE, supplierPaid: false };
  }

  private collector(): PayOSCollectionClient {
    if (!this.client) throw new ConflictException("QR_COLLECTION_DISABLED");
    return this.client;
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

  private async confirmed(orderId: string) {
    const intent = (
      (await this.repo.list(PAYMENT_RESERVATION_INTENTS)) as ReservationIntent[]
    ).find((row) => row.orderId === orderId);
    if (!intent || intent.state !== "CONFIRMED")
      throw new ConflictException("ORDER_NOT_CONFIRMED");
  }

  private async intentOf(orderId: string): Promise<TransferIntent | undefined> {
    return (
      (await this.repo.list(BANK_TRANSFER_INTENTS)) as TransferIntent[]
    ).find((row) => row.orderId === orderId);
  }

  private assertCollection(row: TransferIntent) {
    if (row.provider === "PAYOS")
      throw new ConflictException("LEGACY_PAYOUT_READ_ONLY");
    // One money instruction per order: a simulator transfer already took it.
    if (row.provider !== "PAYOS_QR")
      throw new ConflictException("TRANSFER_EXISTS");
  }

  /** `qr`: collection available; `simulator`: the bank simulator transfer is available too. */
  mode(): {
    mode: "QR" | "SIMULATOR";
    qr: boolean;
    simulator: boolean;
    supplierPayout: false;
  } {
    const qrOnly = this.bank.name === "PAYOS_QR";
    return {
      mode: qrOnly ? "QR" : "SIMULATOR",
      qr: this.client !== null,
      simulator: !qrOnly,
      supplierPayout: false,
    };
  }

  /** Create the QR for an order. Safe to repeat: one intent per order, one live link per intent. */
  async create(orderId: string, actor: Actor): Promise<CollectionView> {
    const client = this.collector();
    const order = await this.order(orderId, actor);
    await this.confirmed(orderId);
    if (
      !order.decision?.evaluationId ||
      !/^[a-f0-9]{64}$/.test(order.decision.decisionSha256 ?? "") ||
      !isPayableDecision(order.decision.decision) ||
      !isStorableAmount(order.amountVnd)
    )
      throw new ConflictException("INVALID_PINNED_DECISION");
    const existing = await this.intentOf(orderId);
    if (existing) {
      this.assertCollection(existing);
      if (existing.status === "COLLECTED")
        throw new ConflictException("TRANSFER_FINAL");
      if (existing.status === "FAILED") {
        // Only an unpaid, closed link may be replaced; anything else needs a human.
        if (
          existing.collectionStatus !== "CANCELLED" &&
          existing.collectionStatus !== "EXPIRED"
        )
          throw new ConflictException("TRANSFER_FINAL");
        if (existing.manualReconciliationRequired)
          throw new ConflictException("MANUAL_RECONCILIATION_REQUIRED");
        return this.renew(existing, order, actor, client);
      }
      return this.ensureLink(existing, order, actor, client);
    }
    const recipientIds = checkedRecipients(
      await this.recipients.resolve(actor),
    );
    const now = new Date().toISOString();
    const fresh: TransferIntent = {
      id: randomUUID(),
      version: 1,
      createdAt: now,
      updatedAt: now,
      organizationId: order.organizationId,
      orderId: order.id,
      transferId: null,
      idempotencyKey: `payment:${order.id}`,
      amountVnd: order.amountVnd,
      provider: "PAYOS_QR",
      purpose: "COLLECTION",
      orderCode: newOrderCode(),
      paymentLinkId: null,
      checkoutUrl: null,
      qrCode: null,
      collectionStatus: "PENDING",
      status: "PENDING",
      attempts: 0,
      reference: null,
      error: null,
      history: [],
      recipientIds,
    };
    try {
      await this.repo.transact(
        [BANK_TRANSFER_INTENTS],
        (tables) => {
          const rows = tables[BANK_TRANSFER_INTENTS] as TransferIntent[];
          if (rows.some((row) => row.orderId === orderId))
            throw new ConflictException("TRANSFER_EXISTS");
          while (rows.some((row) => row.orderCode === fresh.orderCode))
            fresh.orderCode = newOrderCode();
          rows.push(fresh);
        },
        [
          this.base.auditRecord(
            "PAYMENT_COLLECTION_INTENT",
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
    return this.ensureLink(fresh, order, actor, client);
  }

  /** Replace a cancelled or expired link by a new one on the same intent (same order, new orderCode). */
  private async renew(
    intent: TransferIntent,
    order: PaymentOrder,
    actor: Actor,
    client: PayOSCollectionClient,
  ): Promise<CollectionView> {
    // Look at payOS first: a payment that landed after our last look must not be renewed over.
    if (intent.paymentLinkId) {
      const info = await client.getPaymentRequest(intent.orderCode!);
      if (info.status === "PAID") {
        await this.applyRemote(intent, info, actor, "PRE_RENEW");
        throw new ConflictException("MANUAL_RECONCILIATION_REQUIRED");
      }
    }
    const renewed = await this.repo.transact(
      [BANK_TRANSFER_INTENTS],
      (tables) => {
        const rows = tables[BANK_TRANSFER_INTENTS] as TransferIntent[];
        const row = rows.find((item) => item.id === intent.id)!;
        if (row.status !== "FAILED") return { ...row };
        let code = newOrderCode();
        while (rows.some((item) => item.orderCode === code))
          code = newOrderCode();
        row.previousOrderCodes = [
          ...(row.previousOrderCodes ?? []),
          row.orderCode!,
        ];
        row.orderCode = code;
        row.paymentLinkId = null;
        row.checkoutUrl = null;
        row.qrCode = null;
        row.collectionStatus = "PENDING";
        row.collectionExpiresAt = null;
        row.status = "PENDING";
        row.error = null;
        row.history.push({
          number: row.attempts,
          actorId: actor.id,
          at: new Date().toISOString(),
          outcome: "QR_RENEWED",
        });
        row.version++;
        row.updatedAt = new Date().toISOString();
        return { ...row };
      },
      [
        this.base.auditRecord(
          "PAYMENT_COLLECTION_RENEW",
          BANK_TRANSFER_INTENTS,
          intent.id,
          actor,
        ),
      ],
    );
    return this.ensureLink(renewed, order, actor, client);
  }

  /** Make sure the intent has a payOS link: adopt one already created, else create it. */
  private async ensureLink(
    intent: TransferIntent,
    order: PaymentOrder,
    actor: Actor,
    client: PayOSCollectionClient,
  ): Promise<CollectionView> {
    if (intent.paymentLinkId && intent.qrCode) return this.view(intent);
    const orderCode = intent.orderCode!;
    let link: PayOSPaymentLink | undefined;
    try {
      const found = await client.getPaymentRequest(orderCode);
      if (found.orderCode === orderCode)
        return this.recordLink(intent, actor, {
          orderCode,
          paymentLinkId: found.id,
          amount: found.amount,
          status: found.status,
          checkoutUrl: `https://pay.payos.vn/web/${found.id}`,
          qrCode: "",
        });
    } catch (error) {
      if (!(error instanceof NotFoundException)) throw error;
    }
    const expiresInSec = TTL_SECONDS();
    const ret = `${frontendBase()}/payment/qr/return`;
    link = await client.createPaymentLink({
      orderCode,
      amount: Number(intent.amountVnd),
      description: `SCW ${order.milestoneId}`.slice(0, 25),
      returnUrl: ret,
      cancelUrl: `${ret}?cancel=1`,
      expiredAt: Math.floor(Date.now() / 1000) + expiresInSec,
    });
    return this.recordLink(
      intent,
      actor,
      link,
      new Date(Date.now() + expiresInSec * 1000).toISOString(),
    );
  }

  private async recordLink(
    intent: TransferIntent,
    actor: Actor,
    link: PayOSPaymentLink,
    expiresAt?: string,
  ): Promise<CollectionView> {
    if (link.amount !== Number(intent.amountVnd))
      throw new BadGatewayException("COLLECTION_AMOUNT_MISMATCH");
    return this.repo.transact(
      [BANK_TRANSFER_INTENTS],
      (tables) => {
        const row = (tables[BANK_TRANSFER_INTENTS] as TransferIntent[]).find(
          (item) => item.id === intent.id,
        )!;
        if (row.paymentLinkId && row.qrCode) return this.view(row);
        row.paymentLinkId = link.paymentLinkId;
        row.checkoutUrl = link.checkoutUrl;
        row.qrCode = link.qrCode || row.qrCode || null;
        row.collectionStatus = "PENDING";
        row.collectionExpiresAt = expiresAt ?? row.collectionExpiresAt ?? null;
        row.status = "PROCESSING";
        // A link now exists: earlier transient lookup failures no longer need a human.
        if (
          row.manualReconciliationRequired &&
          /^PAYOS_|^UPSTREAM_|^PAYOS/.test(row.lastRecoveryError ?? "")
        ) {
          row.manualReconciliationRequired = false;
          row.recoveryStatus = "IDLE";
          row.lastRecoveryError = null;
          row.recoveryAttempts = 0;
          row.nextRetryAt = null;
        }
        row.attempts++;
        row.history.push({
          number: row.attempts,
          actorId: actor.id,
          at: new Date().toISOString(),
          outcome: "QR_CREATED",
        });
        row.error = null;
        row.version++;
        row.updatedAt = new Date().toISOString();
        return this.view(row);
      },
      [
        this.base.auditRecord(
          "PAYMENT_COLLECTION_LINK",
          BANK_TRANSFER_INTENTS,
          intent.id,
          actor,
        ),
      ],
    );
  }

  async get(orderId: string, actor: Actor): Promise<CollectionView> {
    await this.order(orderId, actor);
    const row = await this.intentOf(orderId);
    if (!row) throw new NotFoundException("TRANSFER_NOT_FOUND");
    if (row.provider === "PAYOS_QR") return this.view(row);
    // Historical payout rows stay readable and are labelled as such.
    const { notice: _n, supplierPaid: _s, ...legacy } = this.view(row);
    return { ...legacy, notice: COLLECTION_NOTICE, supplierPaid: false };
  }

  async reconcile(orderId: string, actor: Actor): Promise<CollectionView> {
    this.collector();
    const order = await this.order(orderId, actor);
    const row = await this.intentOf(orderId);
    if (!row) throw new NotFoundException("TRANSFER_NOT_FOUND");
    return this.reconcileIntent(row, order, actor);
  }

  /** Look the link up at payOS and apply the result. Used by the user, the worker and webhooks. */
  async reconcileIntent(
    row: TransferIntent,
    order: PaymentOrder,
    actor: Actor,
  ): Promise<CollectionView> {
    this.assertCollection(row);
    if (row.status === "COLLECTED" || row.status === "FAILED")
      return this.view(row);
    const client = this.collector();
    if (!row.paymentLinkId) return this.ensureLink(row, order, actor, client);
    const info = await client.getPaymentRequest(row.orderCode!);
    return this.applyRemote(row, info, actor, "RECONCILE");
  }

  async cancel(orderId: string, actor: Actor): Promise<CollectionView> {
    const client = this.collector();
    await this.order(orderId, actor);
    const row = await this.intentOf(orderId);
    if (!row) throw new NotFoundException("TRANSFER_NOT_FOUND");
    this.assertCollection(row);
    if (row.status === "COLLECTED")
      throw new ConflictException("TRANSFER_FINAL");
    if (row.status === "FAILED") return this.view(row);
    if (row.paymentLinkId) {
      // Re-check first: a payment that landed a moment ago must win over a cancel.
      const info = await client.getPaymentRequest(row.orderCode!);
      const applied = await this.applyRemote(row, info, actor, "PRE_CANCEL");
      if (applied.status === "COLLECTED")
        throw new ConflictException("TRANSFER_FINAL");
      if (applied.status === "FAILED") return applied;
      await client.cancelPaymentRequest(row.orderCode!, "Cancelled by finance");
      const after = await client.getPaymentRequest(row.orderCode!);
      return this.applyRemote(row, after, actor, "CANCEL");
    }
    return this.applyRemote(
      row,
      {
        id: "",
        orderCode: row.orderCode!,
        amount: Number(row.amountVnd),
        amountPaid: 0,
        amountRemaining: Number(row.amountVnd),
        status: "CANCELLED",
        transactions: [],
      },
      actor,
      "CANCEL",
    );
  }

  /** Apply one payOS observation (poll or webhook) to the intent. Never regresses a final state. */
  private async applyRemote(
    intent: TransferIntent,
    info: PayOSPaymentInfo,
    actor: Actor,
    source: string,
  ): Promise<CollectionView> {
    const amount = Number(intent.amountVnd);
    const mapped = mapCollectionStatus(
      info.status,
      info.amountPaid,
      info.amount,
    );
    const mismatch =
      info.orderCode !== intent.orderCode ||
      info.amount !== amount ||
      (intent.paymentLinkId && info.id && info.id !== intent.paymentLinkId) ||
      (mapped === "PAID" && info.amountPaid !== amount);
    const reference =
      info.transactions.find((t) => t.reference)?.reference ?? null;
    return this.repo.transact(
      [BANK_TRANSFER_INTENTS, "outbox"],
      (tables) => {
        const row = (tables[BANK_TRANSFER_INTENTS] as TransferIntent[]).find(
          (item) => item.id === intent.id,
        )!;
        const touch = (outcome: string) => {
          row.history.push({
            number: row.attempts,
            actorId: actor.id,
            at: new Date().toISOString(),
            outcome,
          });
          row.version++;
          row.updatedAt = new Date().toISOString();
        };
        const flag = (reason: string) => {
          row.manualReconciliationRequired = true;
          row.recoveryStatus = "MANUAL_RECONCILIATION_REQUIRED";
          row.lastRecoveryError = reason;
          row.nextRetryAt = null;
          touch(reason);
        };
        if (row.status === "COLLECTED") return this.view(row);
        if (row.status === "FAILED") {
          // Paid after the link was closed here: money moved, so a human must look.
          if (mapped === "PAID" && !row.manualReconciliationRequired)
            flag("COLLECTION_PAID_AFTER_CLOSED");
          return this.view(row);
        }
        if (mismatch) {
          flag("COLLECTION_MISMATCH");
          return this.view(row);
        }
        row.collectionStatus = mapped;
        if (mapped === "PAID") {
          row.status = "COLLECTED";
          row.paidAmountVnd = String(info.amountPaid);
          row.paidAt =
            info.transactions[0]?.transactionDateTime ??
            new Date().toISOString();
          row.reference = reference ?? row.paymentLinkId ?? null;
          row.providerReference = reference;
          row.transferId = row.paymentLinkId ?? row.transferId;
          row.error = null;
          row.inFlightUntil = undefined;
          row.recoveryStatus = "RECOVERED";
          row.manualReconciliationRequired = false;
          row.nextRetryAt = null;
          touch(`COLLECTED_${source}`);
          enqueue(
            tables,
            newEvent({
              type: "payment.collected",
              source: "payment",
              subject: { resource: PAYMENT_ORDERS, id: row.orderId },
              organizationId: row.organizationId,
              actor,
              data: notifyData(checkedRecipients(row.recipientIds), {
                orderId: row.orderId,
                amountVnd: row.amountVnd,
                supplierPaid: false,
              }),
            }),
          );
        } else if (mapped === "CANCELLED" || mapped === "EXPIRED") {
          row.status = "FAILED";
          row.error = `COLLECTION_${mapped}`;
          row.inFlightUntil = undefined;
          row.recoveryStatus = "RECOVERED";
          row.manualReconciliationRequired = false;
          row.nextRetryAt = null;
          touch(`COLLECTION_${mapped}_${source}`);
          enqueue(
            tables,
            newEvent({
              type: "payment.collection_failed",
              source: "payment",
              subject: { resource: PAYMENT_ORDERS, id: row.orderId },
              organizationId: row.organizationId,
              actor,
              data: notifyData(checkedRecipients(row.recipientIds), {
                orderId: row.orderId,
                reason: `COLLECTION_${mapped}`,
              }),
            }),
          );
        } else if (mapped === "UNDERPAID") {
          flag("COLLECTION_UNDERPAID");
        }
        return this.view(row);
      },
      [
        this.base.auditRecord(
          "PAYMENT_COLLECTION_RESULT",
          BANK_TRANSFER_INTENTS,
          intent.id,
          actor,
        ),
      ],
    );
  }

  /**
   * payOS webhook. Authenticity = HMAC of `data` with the channel checksum key. It always answers
   * 200 to a well-signed call (payOS retries otherwise), and never trusts anything unsigned.
   */
  async handleWebhook(body: unknown): Promise<{ ok: true; result: string }> {
    const client = this.client;
    if (!client) throw new ConflictException("QR_COLLECTION_DISABLED");
    const b = body as {
      code?: unknown;
      success?: unknown;
      data?: unknown;
      signature?: unknown;
    } | null;
    if (
      !b ||
      typeof b !== "object" ||
      !b.data ||
      typeof b.data !== "object" ||
      Array.isArray(b.data) ||
      !verifyCollectionSignature(
        b.data as Record<string, unknown>,
        b.signature,
        client.checksumKey,
      )
    )
      throw new UnauthorizedException("PAYOS_WEBHOOK_SIGNATURE_INVALID");
    const data = b.data as Record<string, unknown>;
    const orderCode = Number(data.orderCode);
    const amount = Number(data.amount);
    const linkId =
      typeof data.paymentLinkId === "string" ? data.paymentLinkId : "";
    const reference =
      typeof data.reference === "string" && data.reference
        ? data.reference
        : null;
    const intent = (
      (await this.repo.list(BANK_TRANSFER_INTENTS)) as TransferIntent[]
    ).find((row) => row.provider === "PAYOS_QR" && row.orderCode === orderCode);
    if (!intent) return { ok: true, result: "UNKNOWN_ORDER_CODE" };
    const eventKey = createHash("sha256")
      .update(`${orderCode}:${linkId}:${reference ?? ""}:${amount}`)
      .digest("hex");
    const success =
      b.success === true && b.code === "00" && (data.code ?? "00") === "00";
    const actor = recoverySystemActor(
      intent.organizationId,
      "system:payos-webhook",
    );
    const duplicate = await this.repo
      .transact(
        [PAYOS_WEBHOOK_EVENTS],
        (tables) => {
          const rows = tables[PAYOS_WEBHOOK_EVENTS] as WebhookEventRow[];
          if (rows.some((row) => row.eventKey === eventKey)) return true;
          const now = new Date().toISOString();
          rows.push({
            id: eventKey,
            version: 1,
            createdAt: now,
            updatedAt: now,
            eventKey,
            orderCode,
            paymentLinkId: linkId,
            reference,
            amount,
            outcome: success ? "RECEIVED" : "NOT_SUCCESS",
          });
          return false;
        },
        [
          this.base.auditRecord(
            "PAYMENT_COLLECTION_WEBHOOK",
            PAYOS_WEBHOOK_EVENTS,
            eventKey,
            actor,
          ),
        ],
      )
      .catch((error: unknown) => {
        if (error instanceof ConflictException) return true;
        throw error;
      });
    if (duplicate) return { ok: true, result: "DUPLICATE_IGNORED" };
    if (!success) return { ok: true, result: "NOT_SUCCESS_IGNORED" };
    if (
      (intent.paymentLinkId && linkId && intent.paymentLinkId !== linkId) ||
      amount !== Number(intent.amountVnd)
    ) {
      await this.flagMismatch(intent, actor);
      return { ok: true, result: "MISMATCH_FLAGGED" };
    }
    await this.applyRemote(
      intent,
      {
        id: linkId || intent.paymentLinkId || "",
        orderCode,
        amount,
        amountPaid: amount,
        amountRemaining: 0,
        status: "PAID",
        transactions: [
          {
            reference: reference ?? undefined,
            amount,
            transactionDateTime:
              typeof data.transactionDateTime === "string" &&
              /^\d{4}-\d{2}-\d{2} \d{2}:\d{2}:\d{2}$/.test(
                data.transactionDateTime,
              )
                ? new Date(
                    data.transactionDateTime.replace(" ", "T") + "+07:00",
                  ).toISOString()
                : undefined,
          },
        ],
      },
      actor,
      "WEBHOOK",
    );
    return { ok: true, result: "APPLIED" };
  }

  private async flagMismatch(intent: TransferIntent, actor: Actor) {
    await this.repo.transact(
      [BANK_TRANSFER_INTENTS],
      (tables) => {
        const row = (tables[BANK_TRANSFER_INTENTS] as TransferIntent[]).find(
          (item) => item.id === intent.id,
        )!;
        if (row.status === "COLLECTED") return;
        row.manualReconciliationRequired = true;
        row.recoveryStatus = "MANUAL_RECONCILIATION_REQUIRED";
        row.lastRecoveryError = "COLLECTION_WEBHOOK_MISMATCH";
        row.history.push({
          number: row.attempts,
          actorId: actor.id,
          at: new Date().toISOString(),
          outcome: "COLLECTION_WEBHOOK_MISMATCH",
        });
        row.version++;
        row.updatedAt = new Date().toISOString();
      },
      [
        this.base.auditRecord(
          "PAYMENT_COLLECTION_MISMATCH",
          BANK_TRANSFER_INTENTS,
          intent.id,
          actor,
        ),
      ],
    );
  }
}

export type { BankTransferStatus };
