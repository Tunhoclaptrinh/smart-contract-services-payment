import {
  BadGatewayException,
  Injectable,
  NotFoundException,
} from "@nestjs/common";
import type { BankTransferRequest, BankTransferResponse } from "./bank-client";
import type { BankProvider, BankProviderName } from "./bank-provider";
import type { BankTransfer } from "./bank-simulator";
import {
  PayOSClient,
  payosConfigFromEnv,
  type PayOSPayoutRecord,
} from "./payos-client";

export interface PayOSStatusMapping {
  status: "PROCESSING" | "SETTLED" | "FAILED";
  providerPayoutId: string;
  providerTransactionId: string | null;
  approvalState: string;
  transactionState: string | null;
  providerReference: string | null;
}

export function mapPayOSPayoutToInternal(
  payout: PayOSPayoutRecord,
  expected: {
    referenceId: string;
    amountVnd: string;
    toBin?: string;
    toAccountNumber?: string;
  },
): PayOSStatusMapping {
  if (payout.referenceId !== expected.referenceId) {
    throw new BadGatewayException("PAYOS_REFERENCE_MISMATCH");
  }
  const approvalState = payout.approvalState;
  const matchingTxs = payout.transactions.filter(
    (tx) => tx.referenceId === expected.referenceId,
  );
  if (matchingTxs.length > 1) {
    throw new BadGatewayException("PAYOS_DUPLICATE_MATCHING_TRANSACTIONS");
  }
  const matchingTx = matchingTxs[0];
  if (!matchingTx) {
    if (
      approvalState === "FAILED" ||
      approvalState === "CANCELLED" ||
      approvalState === "REJECTED"
    ) {
      return {
        status: "FAILED",
        providerPayoutId: payout.id,
        providerTransactionId: null,
        approvalState,
        transactionState: null,
        providerReference: null,
      };
    }
    return {
      status: "PROCESSING",
      providerPayoutId: payout.id,
      providerTransactionId: null,
      approvalState,
      transactionState: null,
      providerReference: null,
    };
  }

  if (
    typeof matchingTx.id !== "string" ||
    !matchingTx.id ||
    String(matchingTx.amount) !== expected.amountVnd ||
    (expected.toBin && matchingTx.toBin !== expected.toBin) ||
    (expected.toAccountNumber &&
      matchingTx.toAccountNumber !== expected.toAccountNumber)
  ) {
    throw new BadGatewayException("PAYOS_TRANSFER_MISMATCH");
  }

  const txState = matchingTx.state;
  const base = {
    providerPayoutId: payout.id,
    providerTransactionId: matchingTx.id,
    approvalState,
    transactionState: txState,
    providerReference: matchingTx.reference ?? matchingTx.id,
  };

  const approvalTerminalFailure =
    approvalState === "FAILED" ||
    approvalState === "CANCELLED" ||
    approvalState === "REJECTED";

  // Contradictory states: transaction SUCCEEDED while approval is not COMPLETED.
  if (txState === "SUCCEEDED" && approvalState !== "COMPLETED") {
    return { ...base, status: "PROCESSING" };
  }
  if (txState === "SUCCEEDED" && approvalState === "COMPLETED") {
    return { ...base, status: "SETTLED" };
  }
  if (
    txState === "FAILED" ||
    txState === "CANCELLED" ||
    txState === "REVERSED" ||
    approvalTerminalFailure
  ) {
    return { ...base, status: "FAILED" };
  }
  // RECEIVED, PROCESSING, ON_HOLD, or unknown states remain non-terminal.
  return { ...base, status: "PROCESSING" };
}

const UUID_V4_RE =
  /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;

export function isValidPayOSIdempotencyKey(value: unknown): value is string {
  return typeof value === "string" && UUID_V4_RE.test(value.trim());
}

@Injectable()
export class PayOSBankProvider implements BankProvider {
  readonly name: BankProviderName = "PAYOS";

  constructor(
    private readonly client: PayOSClient = new PayOSClient(
      payosConfigFromEnv(),
    ),
  ) {}

  async transfer(request: BankTransferRequest): Promise<BankTransferResponse> {
    if (
      !request.toBin ||
      !request.toAccountNumber ||
      !request.referenceId ||
      !request.description
    ) {
      throw new BadGatewayException("PAYOS_BENEFICIARY_REQUIRED");
    }
    const amount = Number(request.amountVnd);
    if (!Number.isSafeInteger(amount) || amount <= 0) {
      throw new BadGatewayException("INVALID_PAYOUT_AMOUNT");
    }
    const providerKey = request.providerIdempotencyKey?.trim();
    if (!isValidPayOSIdempotencyKey(providerKey)) {
      throw new BadGatewayException("PAYOS_INVALID_IDEMPOTENCY_KEY");
    }
    const payout = await this.client.createPayout(
      {
        referenceId: request.referenceId,
        amount,
        description: request.description,
        toBin: request.toBin,
        toAccountNumber: request.toAccountNumber,
      },
      providerKey,
    );
    const mapped = mapPayOSPayoutToInternal(payout, {
      referenceId: request.referenceId,
      amountVnd: request.amountVnd,
      toBin: request.toBin,
      toAccountNumber: request.toAccountNumber,
    });
    return {
      transferId: mapped.providerPayoutId,
      orderId: request.orderId,
      amountVnd: request.amountVnd,
      status: mapped.status === "PROCESSING" ? "PENDING" : mapped.status,
      providerPayoutId: mapped.providerPayoutId,
      providerTransactionId: mapped.providerTransactionId,
      approvalState: mapped.approvalState,
      transactionState: mapped.transactionState,
      providerReference: mapped.providerReference,
    };
  }

  async byIdempotencyKey(
    referenceIdOrKey: string,
    context?: {
      providerPayoutId?: string | null;
      referenceId?: string;
      orderId?: string;
      amountVnd?: string;
      toBin?: string;
      toAccountNumber?: string;
    },
  ): Promise<BankTransfer> {
    let payout: PayOSPayoutRecord | null = null;
    if (context?.providerPayoutId) {
      try {
        payout = await this.client.getPayoutById(context.providerPayoutId);
      } catch (error) {
        if (!isNotFound(error)) throw error;
      }
    }
    if (!payout) {
      const refId = context?.referenceId ?? referenceIdOrKey;
      payout = await this.client.findPayoutByReferenceId(refId);
    }
    if (!payout) {
      throw new NotFoundException("TRANSFER_NOT_FOUND");
    }
    const mapped = mapPayOSPayoutToInternal(payout, {
      referenceId: context?.referenceId ?? payout.referenceId,
      amountVnd:
        context?.amountVnd ?? String(payout.transactions[0]?.amount ?? "0"),
      toBin: context?.toBin,
      toAccountNumber: context?.toAccountNumber,
    });
    return {
      transferId: mapped.providerPayoutId,
      orderId: context?.orderId ?? "",
      amountVnd:
        context?.amountVnd ?? String(payout.transactions[0]?.amount ?? "0"),
      status: mapped.status,
      bankReference: mapped.providerReference ?? mapped.providerPayoutId,
      createdAt: payout.createdAt ?? new Date().toISOString(),
      completedAt:
        mapped.status === "SETTLED" || mapped.status === "FAILED"
          ? new Date().toISOString()
          : null,
      providerPayoutId: mapped.providerPayoutId,
      providerTransactionId: mapped.providerTransactionId,
      approvalState: mapped.approvalState,
      transactionState: mapped.transactionState,
      providerReference: mapped.providerReference,
    };
  }
}

function isNotFound(error: unknown): boolean {
  return (
    error instanceof Error && /PAYOS_HTTP_404|NOT_FOUND/.test(error.message)
  );
}
