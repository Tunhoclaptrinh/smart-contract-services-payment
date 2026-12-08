import {
  BadGatewayException,
  ServiceUnavailableException,
} from "@nestjs/common";
import { ServiceClient } from "@sc/nest-common";
import { isStorableAmount, isText } from "./payment-order";

export interface ReservationReference {
  evaluationId: string;
  decisionSha256: string;
  payableVnd: string;
}

export interface ExecutionReservation extends ReservationReference {
  reservationId: string;
  milestoneId: string;
  contractId: string;
  state: "RESERVED" | "CONFIRMED" | "CANCELLED";
  milestoneStatus: string;
  orderId?: string;
}

const uuid = /^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/i;
const hash = /^[a-f0-9]{64}$/;

function configured() {
  const raw = process.env.EXECUTION_URL;
  const secret = process.env.EXECUTION_PAYMENT_KEY;
  if (!raw || !secret || Buffer.byteLength(secret) < 32)
    throw new ServiceUnavailableException("UPSTREAM_NOT_CONFIGURED");
  let url: URL;
  try {
    url = new URL(raw);
  } catch {
    throw new ServiceUnavailableException("UPSTREAM_NOT_CONFIGURED");
  }
  if (
    !["http:", "https:"].includes(url.protocol) ||
    !url.hostname ||
    url.username ||
    url.password ||
    url.search ||
    url.hash ||
    url.pathname !== "/"
  )
    throw new ServiceUnavailableException("UPSTREAM_NOT_CONFIGURED");
  const timeoutMs =
    process.env.EXECUTION_RESERVATION_TIMEOUT_MS === undefined
      ? 3000
      : Number(process.env.EXECUTION_RESERVATION_TIMEOUT_MS);
  if (!Number.isSafeInteger(timeoutMs) || timeoutMs < 50 || timeoutMs > 30000)
    throw new ServiceUnavailableException("UPSTREAM_NOT_CONFIGURED");
  return {
    client: new ServiceClient("execution", url.origin, {
      timeoutMs,
      retries: 0,
    }),
    secret,
  };
}

function checked(
  value: unknown,
  expected: {
    reservationId: string;
    milestoneId: string;
    contractId: string;
    reference: ReservationReference;
  },
): ExecutionReservation {
  if (!value || typeof value !== "object" || Array.isArray(value))
    throw new BadGatewayException("UPSTREAM_ERROR");
  const row = value as Record<string, unknown>;
  if (
    row.reservationId !== expected.reservationId ||
    row.milestoneId !== expected.milestoneId ||
    row.contractId !== expected.contractId ||
    row.evaluationId !== expected.reference.evaluationId ||
    row.decisionSha256 !== expected.reference.decisionSha256 ||
    row.payableVnd !== expected.reference.payableVnd ||
    !uuid.test(String(row.reservationId)) ||
    !uuid.test(String(row.evaluationId)) ||
    !hash.test(String(row.decisionSha256)) ||
    !isStorableAmount(row.payableVnd) ||
    !["RESERVED", "CONFIRMED", "CANCELLED"].includes(String(row.state)) ||
    !isText(row.milestoneStatus) ||
    (row.orderId !== undefined && !isText(row.orderId))
  )
    throw new BadGatewayException("RESERVATION_MISMATCH");
  return row as unknown as ExecutionReservation;
}

/** The S4 HTTP boundary. Every PUT uses the persisted reservation ID and never retries blindly. */
export class ExecutionReservationClient {
  private path(milestoneId: string, reservationId: string) {
    if (!isText(milestoneId) || !uuid.test(reservationId))
      throw new BadGatewayException("UPSTREAM_ERROR");
    return `/milestones/${encodeURIComponent(milestoneId)}/payment-reservations/${reservationId}`;
  }

  async reserve(
    expected: {
      reservationId: string;
      milestoneId: string;
      contractId: string;
      reference: ReservationReference;
    },
    token: string,
  ) {
    const { client, secret } = configured();
    const result = await client.call<unknown>(
      "PUT",
      this.path(expected.milestoneId, expected.reservationId),
      {
        token,
        body: expected.reference,
        headers: { "x-payment-key": secret },
        retries: 0,
      },
    );
    const row = checked(result, expected);
    if (row.state !== "RESERVED")
      throw new BadGatewayException("RESERVATION_MISMATCH");
    return row;
  }

  async get(expected: {
    reservationId: string;
    milestoneId: string;
    contractId: string;
    reference: ReservationReference;
  }) {
    const { client, secret } = configured();
    return checked(
      await client.get<unknown>(
        this.path(expected.milestoneId, expected.reservationId),
        {
          headers: { "x-payment-key": secret },
          retries: 0,
        },
      ),
      expected,
    );
  }

  async confirm(
    expected: {
      reservationId: string;
      milestoneId: string;
      contractId: string;
      reference: ReservationReference;
    },
    orderId: string,
  ) {
    const { client, secret } = configured();
    const result = checked(
      await client.call<unknown>(
        "PUT",
        `${this.path(expected.milestoneId, expected.reservationId)}/confirmation`,
        {
          body: { orderId },
          headers: { "x-payment-key": secret },
          retries: 0,
        },
      ),
      expected,
    );
    if (result.state !== "CONFIRMED" || result.orderId !== orderId)
      throw new BadGatewayException("RESERVATION_MISMATCH");
    return result;
  }

  async cancel(expected: {
    reservationId: string;
    milestoneId: string;
    contractId: string;
    reference: ReservationReference;
  }) {
    const { client, secret } = configured();
    const result = checked(
      await client.call<unknown>(
        "PUT",
        `${this.path(expected.milestoneId, expected.reservationId)}/cancellation`,
        {
          body: { reason: "PAYMENT_ORDER_CREATE_FAILED" },
          headers: { "x-payment-key": secret },
          retries: 0,
        },
      ),
      expected,
    );
    if (result.state !== "CANCELLED")
      throw new BadGatewayException("RESERVATION_MISMATCH");
    return result;
  }
}
