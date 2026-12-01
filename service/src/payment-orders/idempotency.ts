import {
  BadRequestException,
  Inject,
  Injectable,
  type CallHandler,
  type ExecutionContext,
  type NestInterceptor,
} from "@nestjs/common";
import { IdempotencyStore, Repository, type Actor } from "@sc/nest-common";
import type { Request, Response } from "express";
import { from, lastValueFrom, type Observable } from "rxjs";
import type { PaymentOrderView } from "./payment-order";
import { PaymentOrdersService } from "./payment-orders.service";

/**
 * `Idempotency-Key` for the creation of payment orders: the chassis store and its rules, with two
 * additions a stored answer holding money needs. A key belongs to one caller **in one
 * organization** (both from the verified token), so the same person after a change of
 * organization starts afresh. And a replay is a read: it is answered only while the caller may
 * still read the order, with the same `RECORD_NOT_FOUND` as `GET` otherwise.
 */
@Injectable()
export class TenantIdempotencyInterceptor implements NestInterceptor {
  constructor(
    @Inject(Repository) private repo: Repository,
    @Inject(PaymentOrdersService) private orders: PaymentOrdersService,
  ) {}

  intercept(
    context: ExecutionContext,
    next: CallHandler,
  ): Observable<PaymentOrderView> {
    const http = context.switchToHttp();
    const req = http.getRequest<Request & { user: Actor }>();
    const res = http.getResponse<Response>();
    const key = req.headers["idempotency-key"];
    if (typeof key !== "string" || !key)
      throw new BadRequestException("IDEMPOTENCY_KEY_REQUIRED");
    const actor = req.user;
    // JSON keeps the parts apart whatever characters the ids contain.
    const scope = JSON.stringify([
      actor.organizationId,
      actor.id,
      req.method,
      req.route.path,
    ]);
    const answer = async () => {
      const outcome = await new IdempotencyStore(this.repo).run(
        scope,
        key,
        req.body,
        async () => ({
          value: (await lastValueFrom(next.handle())) as PaymentOrderView,
          statusCode: res.statusCode,
        }),
      );
      if (outcome.replayed) {
        // Throws when the order is gone from the caller's sight; nothing stored is sent then.
        await this.orders.get(String(outcome.value.id), actor);
        res.status(outcome.statusCode);
        res.setHeader("Idempotent-Replayed", "true");
      }
      return outcome.value;
    };
    return from(answer());
  }
}
