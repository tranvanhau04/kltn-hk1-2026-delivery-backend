import { CodSettlementStatus, FeePayer, Order } from '../../entities/order.entity';

export type OrderCodLike = Pick<
  Order,
  'codAmount' | 'deliveryFee' | 'insuranceFee' | 'driverCollectAmount' | 'feePayer'
>;

export function roundMoney(amount: number): number {
  return Math.round((Number(amount) || 0) * 100) / 100;
}

/**
 * Total cash the driver MUST collect from the receiver at POD:
 * - SENDER pays shipping   -> codAmount
 * - RECEIVER pays shipping -> codAmount + deliveryFee + insuranceFee
 * Uses persisted order.driverCollectAmount when present (authoritative snapshot).
 */
export function getExpectedDriverCollectAmount(order: OrderCodLike): number {
  if (order.driverCollectAmount !== undefined && order.driverCollectAmount !== null) {
    return roundMoney(Number(order.driverCollectAmount));
  }
  const cod = Number(order.codAmount) || 0;
  if (order.feePayer === FeePayer.RECEIVER) {
    return roundMoney(cod + (Number(order.deliveryFee) || 0) + (Number(order.insuranceFee) || 0));
  }
  return roundMoney(cod);
}

/**
 * Evaluates POD COD collection outcome for a delivered order.
 * When actualCodCollected < expectedCollectAmount (POD shortfall):
 * - Freezes order to SHORTFALL_PENDING_REVIEW
 * - Records shortfallAmount = expected - actual
 * - NEVER auto-allocates settledShopCodAmount or platformFeeCollected (kept NULL for Milestone 5.2 review).
 */
export function evaluatePodCodCollection(
  expectedCollectAmount: number,
  actualCodCollected: number,
): {
  codSettlementStatus: CodSettlementStatus;
  shortfallAmount: number;
  settledShopCodAmount: null;
  platformFeeCollected: null;
} {
  const expected = roundMoney(expectedCollectAmount);
  const actual = roundMoney(actualCodCollected);

  if (expected <= 0) {
    return {
      codSettlementStatus: CodSettlementStatus.NONE,
      shortfallAmount: 0,
      settledShopCodAmount: null,
      platformFeeCollected: null,
    };
  }

  const shortfall = roundMoney(Math.max(0, expected - actual));
  if (shortfall > 0) {
    return {
      codSettlementStatus: CodSettlementStatus.SHORTFALL_PENDING_REVIEW,
      shortfallAmount: shortfall,
      settledShopCodAmount: null,
      platformFeeCollected: null,
    };
  }

  return {
    codSettlementStatus: CodSettlementStatus.COLLECTED_BY_DRIVER,
    shortfallAmount: 0,
    settledShopCodAmount: null,
    platformFeeCollected: null,
  };
}

/**
 * Computes settled allocation for a full-collection order upon matched hub shift reconciliation.
 * Accounting invariant: settledShopCodAmount + platformFeeCollected === driverCollectAmount.
 */
export function computeFullReconciledAllocation(order: OrderCodLike): {
  settledShopCodAmount: number;
  platformFeeCollected: number;
} {
  const cod = roundMoney(Number(order.codAmount) || 0);
  const platformFee =
    order.feePayer === FeePayer.RECEIVER
      ? roundMoney((Number(order.deliveryFee) || 0) + (Number(order.insuranceFee) || 0))
      : 0;
  return {
    settledShopCodAmount: cod,
    platformFeeCollected: platformFee,
  };
}
