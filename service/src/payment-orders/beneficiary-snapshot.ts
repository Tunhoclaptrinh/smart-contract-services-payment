import {
  BadGatewayException,
  ConflictException,
  ServiceUnavailableException,
} from "@nestjs/common";
import { readFileSync, statSync } from "node:fs";
import type { PaymentOrder } from "./payment-order";

export interface VerifiedBeneficiary {
  beneficiaryOrganizationId: string;
  bankBin: string;
  bankAccountNumber: string;
  verifiedAccountHolderName: string;
  verificationStatus: "VERIFIED";
  verificationSource: string;
  verifiedAt: string;
  isDemo?: boolean;
}

export interface BeneficiarySnapshot {
  paymentOrderId: string;
  contractId: string;
  milestoneId: string;
  decisionEvaluationId: string;
  approvedAmountVnd: string;
  beneficiaryOrganizationId: string;
  bankBin: string;
  bankAccountNumber: string;
  maskedAccountNumber: string;
  verifiedAccountHolderName: string;
  verificationStatus: "VERIFIED";
  verificationSource: string;
  verifiedAt: string;
  isDemo?: boolean;
}

/**
 * Authoritative upstream adapter for supplier bank account verification.
 * Production fails closed until an authoritative verified source is integrated.
 */
export abstract class BeneficiaryDirectory {
  abstract resolveForOrder(
    order: PaymentOrder,
    token?: string,
  ): Promise<VerifiedBeneficiary | null>;
}

export class UnavailableBeneficiaryDirectory extends BeneficiaryDirectory {
  async resolveForOrder(): Promise<VerifiedBeneficiary | null> {
    return null;
  }
}

/**
 * Operator-configured verified beneficiary registry (local JSON file outside Git).
 * Resolves the contract's actual supplier organization via order.supplierId or Execution,
 * failing closed whenever the file, supplier mapping, or VERIFIED status is missing.
 */
export class ConfiguredBeneficiaryDirectory extends BeneficiaryDirectory {
  constructor(
    private readonly registryPath: string,
    private readonly executionUrl: string = process.env.EXECUTION_URL?.trim() ??
      "",
    private readonly executionKey: string = process.env.EXECUTION_PAYMENT_KEY?.trim() ??
      "",
  ) {
    super();
  }

  private async resolveSupplierId(
    order: PaymentOrder,
    token?: string,
  ): Promise<string | null> {
    if (typeof order.supplierId === "string" && order.supplierId.trim()) {
      return order.supplierId.trim();
    }
    const bearer = token?.trim();
    if (!this.executionUrl || (!bearer && !this.executionKey)) return null;
    try {
      const headers: Record<string, string> = bearer
        ? { authorization: `Bearer ${bearer}` }
        : { "x-payment-key": this.executionKey };
      const res = await fetch(
        `${this.executionUrl.replace(/\/$/, "")}/api/v1/executions/${encodeURIComponent(order.contractId)}`,
        { headers },
      );
      if (!res.ok) return null;
      const body = (await res.json()) as {
        data?: { contract?: { supplier?: { id?: unknown } } };
      };
      const id = body?.data?.contract?.supplier?.id;
      return typeof id === "string" && id.trim() ? id.trim() : null;
    } catch {
      return null;
    }
  }

  async resolveForOrder(
    order: PaymentOrder,
    token?: string,
  ): Promise<VerifiedBeneficiary | null> {
    const supplierId = await this.resolveSupplierId(order, token);
    if (!supplierId) return null;
    try {
      if ((statSync(this.registryPath).mode & 0o022) !== 0) return null;
      const raw = JSON.parse(
        readFileSync(this.registryPath, "utf8"),
      ) as unknown;
      const list = Array.isArray(raw) ? raw : [];
      const match = list.find(
        (item): item is VerifiedBeneficiary =>
          Boolean(item) &&
          typeof item === "object" &&
          (item as VerifiedBeneficiary).beneficiaryOrganizationId ===
            supplierId &&
          (item as VerifiedBeneficiary).verificationStatus === "VERIFIED",
      );
      return match ?? null;
    } catch {
      return null;
    }
  }
}

export function maskAccountNumber(accountNumber: string): string {
  const trimmed = accountNumber.trim();
  if (trimmed.length <= 4) return "****";
  return `${"*".repeat(trimmed.length - 4)}${trimmed.slice(-4)}`;
}

export function buildBeneficiarySnapshot(
  order: PaymentOrder,
  verified: VerifiedBeneficiary | null,
): BeneficiarySnapshot {
  if (!verified) {
    throw new ServiceUnavailableException("BENEFICIARY_VERIFICATION_MISSING");
  }
  if (
    verified.verificationStatus !== "VERIFIED" ||
    !verified.beneficiaryOrganizationId.trim() ||
    !/^\d{6}$/.test(verified.bankBin) ||
    !/^[A-Za-z0-9]{4,30}$/.test(verified.bankAccountNumber) ||
    !verified.verifiedAccountHolderName.trim() ||
    !verified.verificationSource.trim() ||
    !verified.verifiedAt.trim()
  ) {
    throw new BadGatewayException("INVALID_BENEFICIARY_SNAPSHOT");
  }
  if (verified.beneficiaryOrganizationId === order.organizationId) {
    throw new ConflictException("BENEFICIARY_ORG_MISMATCH");
  }
  return {
    paymentOrderId: order.id,
    contractId: order.contractId,
    milestoneId: order.milestoneId,
    decisionEvaluationId: order.decision.evaluationId,
    approvedAmountVnd: order.amountVnd,
    beneficiaryOrganizationId: verified.beneficiaryOrganizationId,
    bankBin: verified.bankBin,
    bankAccountNumber: verified.bankAccountNumber,
    maskedAccountNumber: maskAccountNumber(verified.bankAccountNumber),
    verifiedAccountHolderName: verified.verifiedAccountHolderName,
    verificationStatus: "VERIFIED",
    verificationSource: verified.verificationSource,
    verifiedAt: verified.verifiedAt,
    ...(verified.isDemo !== undefined ? { isDemo: verified.isDemo } : {}),
  };
}
