import {
  BadGatewayException,
  ConflictException,
  ForbiddenException,
  HttpException,
  Inject,
  Injectable,
  NotFoundException,
  ServiceUnavailableException,
} from "@nestjs/common";
import {
  BaseService,
  enqueue,
  isRecordVisible,
  newEvent,
  Repository,
  type Actor,
  type PaginatedResult,
} from "@sc/nest-common";
import { createHash, randomUUID } from "node:crypto";
import {
  ExecutionReservationClient,
  type ReservationReference,
} from "./execution-reservation-client";
import {
  PAYMENT_RESERVATION_INTENTS,
  recoverySystemActor,
  type ReservationIntent,
  type ReservationState,
} from "./reservation-intent";
import {
  PayableMilestoneSource,
  type PayableMilestone,
  type PayableMilestoneReadSnapshot,
} from "./payable-milestone-source";
import {
  isMemberList,
  isPayableDecision,
  isStorableAmount,
  isText,
  PAYMENT_OPERATION,
  PAYMENT_ORDERS,
  toView,
  type PayableDecision,
  type PaymentOrder,
  type PaymentOrderView,
  type PaymentStatus,
} from "./payment-order";

export interface ListFilter {
  page: number;
  limit: number;
  status?: PaymentStatus;
  milestoneId?: string;
}

@Injectable()
export class PaymentOrdersService {
  private readonly reservations = new ExecutionReservationClient();
  constructor(
    @Inject(Repository) private repo: Repository,
    @Inject(BaseService) private base: BaseService,
    @Inject(PayableMilestoneSource) private source: PayableMilestoneSource,
  ) {}

  async create(
    milestoneId: string,
    actor: Actor,
    token: string,
    idempotencyKey: string,
  ): Promise<PaymentOrderView> {
    if (this.source.prepare && this.source.verifyPinned)
      return this.createSaga(milestoneId, actor, token, idempotencyKey);
    return this.createLegacy(milestoneId, actor, token, idempotencyKey);
  }

  private async createLegacy(
    milestoneId: string,
    actor: Actor,
    token: string,
    idempotencyKey: string,
  ): Promise<PaymentOrderView> {
    // Checked before the saga touches execution, and only within what the caller may see.
    if ((await this.visible(actor)).some((o) => o.milestoneId === milestoneId))
      throw new ConflictException("ORDER_EXISTS");

    const payable = await this.source.confirm({ milestoneId, actor, token });
    const decision = this.checked(payable, milestoneId, actor);

    const now = new Date().toISOString();
    const order: PaymentOrder = {
      id: randomUUID(),
      version: 1,
      createdAt: now,
      updatedAt: now,
      organizationId: payable.organizationId,
      createdBy: actor.id,
      members: payable.members.map(({ userId, side, duty }) => ({
        userId,
        side,
        duty,
      })),
      contractId: payable.contractId,
      milestoneId,
      amountVnd: payable.decision.payableVnd,
      decision: {
        evaluationId: payable.decision.evaluationId,
        decision,
        decisionSha256: payable.decision.decisionSha256,
      },
      status: "APPROVED",
      idempotency: {
        keySha256: createHash("sha256").update(idempotencyKey).digest("hex"),
      },
    };

    try {
      // One transaction: the order, its audit entry and its event are written together or not at all.
      await this.repo.transact(
        [PAYMENT_ORDERS, "outbox"],
        (tables) => {
          if (tables[PAYMENT_ORDERS].some((o) => o.milestoneId === milestoneId))
            throw new ConflictException("ORDER_EXISTS");
          tables[PAYMENT_ORDERS].push(order);
          enqueue(
            tables,
            newEvent({
              type: "payment.order_created",
              source: "payment",
              subject: { resource: PAYMENT_ORDERS, id: order.id },
              organizationId: order.organizationId,
              actor,
              data: {
                orderId: order.id,
                milestoneId,
                amountVnd: order.amountVnd,
              },
            }),
          );
        },
        [
          this.base.auditRecord(
            "PAYMENT_ORDER_CREATE",
            PAYMENT_ORDERS,
            order.id,
            actor,
          ),
        ],
      );
    } catch (error) {
      // The unique index on the milestone is the last guard; it speaks the same business code.
      if (
        error instanceof ConflictException &&
        error.message === "DUPLICATE_RECORD"
      )
        throw new ConflictException("ORDER_EXISTS");
      throw error;
    }
    return toView(order);
  }

  private async intents(): Promise<ReservationIntent[]> {
    return (await this.repo.list(
      PAYMENT_RESERVATION_INTENTS,
    )) as ReservationIntent[];
  }

  private async state(id: string, state: ReservationState, orderId?: string) {
    await this.repo.transact([PAYMENT_RESERVATION_INTENTS], (tables) => {
      const row = (
        tables[PAYMENT_RESERVATION_INTENTS] as ReservationIntent[]
      ).find((item) => item.id === id);
      if (!row)
        throw new ServiceUnavailableException("RESERVATION_INTENT_MISSING");
      row.state = state;
      if (orderId) row.orderId = orderId;
      if (state === "CONFIRMED" || state === "CANCELLED") {
        row.recoveryStatus = "RECOVERED";
        row.manualReconciliationRequired = false;
        row.nextRetryAt = null;
        row.lastRecoveryError = null;
        row.recoveryLeaseOwner = null;
        row.recoveryLeaseUntil = null;
      }
      row.version++;
      row.updatedAt = new Date().toISOString();
    });
  }

  private expected(intent: ReservationIntent) {
    return {
      reservationId: intent.reservationId,
      milestoneId: intent.milestoneId,
      contractId: intent.contractId,
      reference: intent.decisionReference,
    };
  }

  private async cancelUncommitted(intent: ReservationIntent) {
    const wasPending = intent.state === "CANCELLATION_PENDING";
    await this.state(intent.id, "CANCELLATION_PENDING");
    try {
      if (wasPending) {
        const remote = await this.reservations.get(this.expected(intent));
        if (remote.state === "CANCELLED") {
          await this.state(intent.id, "CANCELLED");
          return;
        }
        if (remote.state !== "RESERVED") return;
      }
      await this.reservations.cancel(this.expected(intent));
      await this.state(intent.id, "CANCELLED");
    } catch {
      // The pending state is durable; a later request reconciles the exact reservation ID.
    }
  }

  private async reconcileCommitted(
    intent: ReservationIntent,
    order: PaymentOrder,
  ) {
    const expected = this.expected(intent);
    const remote = await this.reservations.get(expected);
    if (remote.state === "CANCELLED")
      throw new ConflictException("RESERVATION_STATE_CONFLICT");
    if (remote.state === "CONFIRMED") {
      if (remote.orderId !== order.id)
        throw new BadGatewayException("RESERVATION_MISMATCH");
    } else {
      await this.reservations.confirm(expected, order.id);
    }
    await this.state(intent.id, "CONFIRMED", order.id);
    return toView(order);
  }

  /** S4: an intent is committed before any external PUT, and an order before confirmation. */
  private async createSaga(
    milestoneId: string,
    actor: Actor,
    token: string,
    idempotencyKey: string,
  ): Promise<PaymentOrderView> {
    const keyHash = createHash("sha256").update(idempotencyKey).digest("hex");
    const currentOrder = (await this.visible(actor)).find(
      (row) => row.milestoneId === milestoneId,
    );
    if (currentOrder) {
      const intent = (await this.intents()).find(
        (row) => row.orderId === currentOrder.id,
      );
      if (
        !intent ||
        intent.idempotencyKeyHash !== keyHash ||
        intent.createdBy !== actor.id
      )
        throw new ConflictException("ORDER_EXISTS");
      if (intent.state === "CONFIRMED") return toView(currentOrder);
      return this.reconcileCommitted(intent, currentOrder);
    }

    let intent = (await this.intents()).find(
      (row) =>
        row.milestoneId === milestoneId &&
        row.organizationId === actor.organizationId &&
        row.state !== "CANCELLED",
    );
    const prior = !!intent;
    if (intent) {
      if (
        intent.idempotencyKeyHash !== keyHash ||
        intent.createdBy !== actor.id
      )
        throw new ConflictException("RESERVATION_IN_PROGRESS");
      if (intent.state === "CANCELLATION_PENDING") {
        await this.cancelUncommitted(intent);
        throw new ConflictException("RESERVATION_CANCELLED");
      }
    } else {
      const snapshot = await this.source.prepare!({
        milestoneId,
        actor,
        token,
      });
      const reference = this.checkedSnapshot(snapshot, milestoneId, actor);
      const now = new Date().toISOString();
      const fresh: ReservationIntent = {
        id: randomUUID(),
        reservationId: "",
        version: 1,
        createdAt: now,
        updatedAt: now,
        milestoneId,
        contractId: snapshot.contractId,
        organizationId: snapshot.organizationId,
        createdBy: actor.id,
        decisionReference: reference,
        decision: snapshot.decision.decision as PayableDecision,
        factsSha256: snapshot.decision.factsSha256!,
        members: snapshot.members.map(({ userId, side, duty }) => ({
          userId,
          ...(side && { side }),
          ...(typeof duty === "string" && { duty }),
        })),
        idempotencyKeyHash: keyHash,
        state: "RESERVING",
      };
      fresh.reservationId = fresh.id;
      try {
        intent = await this.repo.transact(
          [PAYMENT_RESERVATION_INTENTS],
          (tables) => {
            if (
              (tables[PAYMENT_RESERVATION_INTENTS] as ReservationIntent[]).some(
                (row) =>
                  row.milestoneId === milestoneId && row.state !== "CANCELLED",
              )
            )
              throw new ConflictException("RESERVATION_IN_PROGRESS");
            tables[PAYMENT_RESERVATION_INTENTS].push(fresh);
            return fresh;
          },
        );
      } catch (error) {
        if (
          error instanceof ConflictException &&
          error.message === "DUPLICATE_RECORD"
        )
          throw new ConflictException("RESERVATION_IN_PROGRESS");
        throw error;
      }
    }

    const expected = this.expected(intent);
    if (intent.state === "RESERVING") {
      let found = false;
      if (prior) {
        try {
          const remote = await this.reservations.get(expected);
          if (remote.state !== "RESERVED")
            throw new ConflictException("RESERVATION_STATE_CONFLICT");
          found = true;
        } catch (error) {
          if (!(error instanceof HttpException) || error.getStatus() !== 404)
            throw error;
        }
      }
      if (!found) {
        try {
          await this.reservations.reserve(expected, token);
        } catch (error) {
          if (error instanceof HttpException && error.getStatus() < 500)
            await this.state(intent.id, "CANCELLED");
          throw error;
        }
      }
      await this.state(intent.id, "RESERVED");
    }

    try {
      await this.source.verifyPinned!(this.snapshotFromIntent(intent), token);
    } catch (error) {
      await this.cancelUncommitted(intent);
      throw error;
    }

    const now = new Date().toISOString();
    const order: PaymentOrder = {
      id: randomUUID(),
      version: 1,
      createdAt: now,
      updatedAt: now,
      organizationId: intent.organizationId,
      createdBy: actor.id,
      members: intent.members,
      contractId: intent.contractId,
      milestoneId,
      amountVnd: intent.decisionReference.payableVnd,
      decision: {
        evaluationId: intent.decisionReference.evaluationId,
        decision: intent.decision,
        decisionSha256: intent.decisionReference.decisionSha256,
      },
      status: "APPROVED",
      idempotency: { keySha256: keyHash },
    };
    try {
      await this.repo.transact(
        [PAYMENT_ORDERS, PAYMENT_RESERVATION_INTENTS, "outbox"],
        (tables) => {
          if (
            tables[PAYMENT_ORDERS].some(
              (row) => row.milestoneId === milestoneId,
            )
          )
            throw new ConflictException("ORDER_EXISTS");
          const row = (
            tables[PAYMENT_RESERVATION_INTENTS] as ReservationIntent[]
          ).find((item) => item.id === intent.id);
          if (!row || row.state !== "RESERVED")
            throw new ConflictException("RESERVATION_STATE_CONFLICT");
          tables[PAYMENT_ORDERS].push(order);
          row.state = "ORDER_COMMITTED";
          row.orderId = order.id;
          row.updatedAt = now;
          row.version++;
          enqueue(
            tables,
            newEvent({
              type: "payment.order_created",
              source: "payment",
              subject: { resource: PAYMENT_ORDERS, id: order.id },
              organizationId: order.organizationId,
              actor,
              data: {
                orderId: order.id,
                milestoneId,
                amountVnd: order.amountVnd,
              },
            }),
          );
        },
        [
          this.base.auditRecord(
            "PAYMENT_ORDER_CREATE",
            PAYMENT_ORDERS,
            order.id,
            actor,
          ),
        ],
      );
    } catch (error) {
      await this.cancelUncommitted(intent);
      if (
        error instanceof ConflictException &&
        error.message === "DUPLICATE_RECORD"
      )
        throw new ConflictException("ORDER_EXISTS");
      throw error;
    }

    await this.state(intent.id, "CONFIRMATION_PENDING", order.id);
    await this.reservations.confirm(expected, order.id);
    await this.state(intent.id, "CONFIRMED", order.id);
    return toView(order);
  }

  private checkedSnapshot(
    snapshot: PayableMilestoneReadSnapshot,
    id: string,
    actor: Actor,
  ): ReservationReference {
    const members = snapshot.members.map(({ userId, side, duty }) => ({
      userId,
      ...(side && { side }),
      ...(typeof duty === "string" && { duty }),
    }));
    if (
      snapshot.milestoneId !== id ||
      !isText(snapshot.contractId) ||
      snapshot.organizationId !== actor.organizationId ||
      !isMemberList(members) ||
      !isPayableDecision(snapshot.decision.decision) ||
      !/^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/i.test(
        snapshot.decision.evaluationId,
      ) ||
      !/^[a-f0-9]{64}$/.test(snapshot.decision.decisionSha256) ||
      !/^[a-f0-9]{64}$/.test(snapshot.decision.factsSha256 ?? "") ||
      !isStorableAmount(snapshot.decision.payableVnd) ||
      BigInt(snapshot.decision.payableVnd) <= 0n
    )
      throw new BadGatewayException("UPSTREAM_ERROR");
    return {
      evaluationId: snapshot.decision.evaluationId,
      decisionSha256: snapshot.decision.decisionSha256,
      payableVnd: snapshot.decision.payableVnd,
    };
  }

  private snapshotFromIntent(
    intent: ReservationIntent,
  ): Pick<
    PayableMilestoneReadSnapshot,
    "milestoneId" | "contractId" | "decision"
  > {
    return {
      milestoneId: intent.milestoneId,
      contractId: intent.contractId,
      decision: {
        ...intent.decisionReference,
        decision: intent.decision,
        factsSha256: intent.factsSha256,
      },
    };
  }

  async list(
    actor: Actor,
    filter: ListFilter,
  ): Promise<PaginatedResult<PaymentOrderView>> {
    const matching = (await this.visible(actor))
      .filter((o) => !filter.status || o.status === filter.status)
      .filter(
        (o) => !filter.milestoneId || o.milestoneId === filter.milestoneId,
      )
      .reverse();
    const { page, limit } = filter;
    return {
      items: matching.slice((page - 1) * limit, page * limit).map(toView),
      total: matching.length,
      page,
      limit,
      totalPages: Math.ceil(matching.length / limit),
    };
  }

  async get(id: string, actor: Actor): Promise<PaymentOrderView> {
    const order = (await this.visible(actor)).find((o) => o.id === id);
    // Another organization's order answers like one that does not exist.
    if (!order) throw new NotFoundException("RECORD_NOT_FOUND");
    return toView(order);
  }

  /** Safe after a crash or timeout: only the committed order's own reservation is confirmed. */
  async reconcile(id: string, actor: Actor): Promise<PaymentOrderView> {
    const order = (await this.visible(actor)).find((row) => row.id === id);
    if (!order) throw new NotFoundException("RECORD_NOT_FOUND");
    const intent = (await this.intents()).find((row) => row.orderId === id);
    if (!intent || intent.organizationId !== actor.organizationId)
      throw new NotFoundException("RECORD_NOT_FOUND");
    if (intent.state === "CONFIRMED") return toView(order);
    return this.reconcileCommitted(intent, order);
  }

  /**
   * Automatic recovery entry point for background reconciliation.
   * Uses only the internal X-Payment-Key (never stores or replays expired user JWTs).
   */
  async reconcilePendingIntent(
    intent: ReservationIntent,
  ): Promise<ReservationState> {
    if (intent.state === "CONFIRMED" || intent.state === "CANCELLED") {
      return intent.state;
    }

    if (intent.state === "CANCELLATION_PENDING") {
      const expected = this.expected(intent);
      const remote = await this.reservations.get(expected);
      if (remote.state === "CANCELLED") {
        await this.state(intent.id, "CANCELLED");
        return "CANCELLED";
      }
      if (remote.state === "RESERVED") {
        await this.reservations.cancel(expected);
        await this.state(intent.id, "CANCELLED");
        return "CANCELLED";
      }
      throw new ConflictException("RESERVATION_STATE_CONFLICT");
    }

    if (
      intent.state === "ORDER_COMMITTED" ||
      intent.state === "CONFIRMATION_PENDING"
    ) {
      const order = (
        (await this.repo.list(PAYMENT_ORDERS)) as PaymentOrder[]
      ).find(
        (row) =>
          row.id === intent.orderId &&
          row.organizationId === intent.organizationId,
      );
      if (!order) throw new NotFoundException("RECORD_NOT_FOUND");
      await this.reconcileCommitted(intent, order);
      return "CONFIRMED";
    }

    // RESERVING: look up reservation status first using internal key (never re-send reserve without JWT).
    const expected = this.expected(intent);
    const remote = await this.reservations.get(expected);
    if (remote.state === "CANCELLED") {
      await this.state(intent.id, "CANCELLED");
      return "CANCELLED";
    }
    if (remote.state === "CONFIRMED") {
      if (!remote.orderId)
        throw new BadGatewayException("RESERVATION_MISMATCH");
      await this.state(intent.id, "CONFIRMED", remote.orderId);
      return "CONFIRMED";
    }
    if (!this.source.verifyPinned) {
      throw new ServiceUnavailableException("PINNED_VERIFICATION_UNAVAILABLE");
    }
    // Without a stored user JWT, only proceed if the configured source allows non-user verification
    // (e.g. mocked test dependency); otherwise auth failure keeps it for manual reconciliation.
    await this.source.verifyPinned(this.snapshotFromIntent(intent), "");

    const now = new Date().toISOString();
    const systemActor = recoverySystemActor(
      intent.organizationId,
      intent.createdBy,
    );
    const order: PaymentOrder = {
      id: randomUUID(),
      version: 1,
      createdAt: now,
      updatedAt: now,
      organizationId: intent.organizationId,
      createdBy: intent.createdBy,
      members: intent.members,
      contractId: intent.contractId,
      milestoneId: intent.milestoneId,
      amountVnd: intent.decisionReference.payableVnd,
      decision: {
        evaluationId: intent.decisionReference.evaluationId,
        decision: intent.decision,
        decisionSha256: intent.decisionReference.decisionSha256,
      },
      status: "APPROVED",
      idempotency: { keySha256: intent.idempotencyKeyHash },
    };
    await this.repo.transact(
      [PAYMENT_ORDERS, PAYMENT_RESERVATION_INTENTS, "outbox"],
      (tables) => {
        if (
          tables[PAYMENT_ORDERS].some(
            (row) => row.milestoneId === intent.milestoneId,
          )
        )
          throw new ConflictException("ORDER_EXISTS");
        const row = (
          tables[PAYMENT_RESERVATION_INTENTS] as ReservationIntent[]
        ).find((item) => item.id === intent.id);
        if (!row || row.state !== "RESERVING")
          throw new ConflictException("RESERVATION_STATE_CONFLICT");
        tables[PAYMENT_ORDERS].push(order);
        row.state = "ORDER_COMMITTED";
        row.orderId = order.id;
        row.updatedAt = now;
        row.version++;
        enqueue(
          tables,
          newEvent({
            type: "payment.order_created",
            source: "payment",
            subject: { resource: PAYMENT_ORDERS, id: order.id },
            organizationId: order.organizationId,
            actor: systemActor,
            data: {
              orderId: order.id,
              milestoneId: intent.milestoneId,
              amountVnd: order.amountVnd,
            },
          }),
        );
      },
      [
        this.base.auditRecord(
          "PAYMENT_ORDER_CREATE",
          PAYMENT_ORDERS,
          order.id,
          systemActor,
        ),
      ],
    );
    await this.state(intent.id, "CONFIRMATION_PENDING", order.id);
    await this.reservations.confirm(expected, order.id);
    await this.state(intent.id, "CONFIRMED", order.id);
    return "CONFIRMED";
  }

  /** Orders the caller may see, oldest first (record-level permissions of the chassis). */
  private async visible(actor: Actor): Promise<PaymentOrder[]> {
    return ((await this.repo.list(PAYMENT_ORDERS)) as PaymentOrder[]).filter(
      (order) =>
        isRecordVisible(PAYMENT_ORDERS, PAYMENT_OPERATION, order, actor),
    );
  }

  /** Refuses an answer that must not become an order; returns the paying decision. */
  private checked(
    payable: PayableMilestone,
    milestoneId: string,
    actor: Actor,
  ): PayableDecision {
    if (
      payable?.milestoneId !== milestoneId ||
      !isText(payable.contractId) ||
      !isText(payable.organizationId) ||
      !isMemberList(payable.members) ||
      !isText(payable.decision?.evaluationId)
    )
      throw new BadGatewayException("UPSTREAM_ERROR");
    // The organization is judged first: an outsider learns nothing about the decision.
    if (payable.organizationId !== actor.organizationId)
      throw new ForbiddenException("PERMISSION_DENIED");
    const { decision, decisionSha256, payableVnd } = payable.decision;
    if (!isPayableDecision(decision))
      throw new ConflictException("DECISION_NOT_PAYABLE");
    if (
      !/^[a-f0-9]{64}$/.test(String(decisionSha256)) ||
      !isStorableAmount(payableVnd)
    )
      throw new BadGatewayException("UPSTREAM_ERROR");
    return decision;
  }
}
