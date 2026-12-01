import {
  BadGatewayException,
  ConflictException,
  ForbiddenException,
  Inject,
  Injectable,
  NotFoundException,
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
  PayableMilestoneSource,
  type PayableMilestone,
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
