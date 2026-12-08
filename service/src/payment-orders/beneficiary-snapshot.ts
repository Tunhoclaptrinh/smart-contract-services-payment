import {
  BadGatewayException,
  ConflictException,
  ServiceUnavailableException,
} from "@nestjs/common";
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
  ): Promise<VerifiedBeneficiary | null>;
}

export class UnavailableBeneficiaryDirectory extends BeneficiaryDirectory {
  async resolveForOrder(): Promise<VerifiedBeneficiary | null> {
    return null;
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
