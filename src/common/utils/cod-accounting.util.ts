import {
  CodSettlementStatus,
  FeePayer,
  Order,
  ShortfallResolution,
} from '../../entities/order.entity';

export type OrderCodLike = Pick<
  Order,
  'codAmount' | 'deliveryFee' | 'insuranceFee' | 'driverCollectAmount' | 'feePayer'
>;

export type ShortfallType = 'POD_SHORTFALL' | 'SHIFT_SHORTFALL';

export interface ShortfallAllocationResult {
  codAmount: number;
  totalFee: number;
  driverCollectAmount: number;
  podCodCollected: number;
  driverDebtAmount: number;
  settledShopCodAmount: number;
  platformFeeCollected: number;
  /**
   * Preview of shipping fee deduction for future Milestone 5.4 cod_payout_items
   * (NOT persisted as payout/ledger in Milestone 5.2).
   */
  expectedShippingFeeDeducted: number;
  expectedNetItemAmount: number;
  accountingBalanced: boolean;
}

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

/**
 * Classifies whether a shortfall order is a POD_SHORTFALL or SHIFT_SHORTFALL.
 * NEVER relies solely on orders.shortfall_amount because Shift Shortfall keeps
 * orders.shortfall_amount = 0 while shifts.cod_submitted < shifts.cod_collected.
 */
export function classifyShortfall(params: {
  expectedCollectAmount: number;
  podCodCollected: number;
  shiftCodCollected: number | null;
  shiftCodSubmitted: number | null;
}): {
  shortfallType: ShortfallType | null;
  podShortfallAmount: number;
  shiftDiscrepancy: number;
} {
  const expected = roundMoney(params.expectedCollectAmount);
  const podCollected = roundMoney(params.podCodCollected);
  const podShortfallAmount = roundMoney(Math.max(0, expected - podCollected));

  const shiftDiscrepancy =
    params.shiftCodCollected !== null && params.shiftCodSubmitted !== null
      ? roundMoney(params.shiftCodCollected - params.shiftCodSubmitted)
      : 0;

  if (podShortfallAmount > 0) {
    return {
      shortfallType: 'POD_SHORTFALL',
      podShortfallAmount,
      shiftDiscrepancy,
    };
  }

  if (shiftDiscrepancy > 0) {
    return {
      shortfallType: 'SHIFT_SHORTFALL',
      podShortfallAmount: 0,
      shiftDiscrepancy,
    };
  }

  return {
    shortfallType: null,
    podShortfallAmount: 0,
    shiftDiscrepancy,
  };
}

/**
 * Computes exact shortfall resolution allocation strictly per MASTER_PLAN_REVIEW.md Section 2.3.
 *
 * For POD_SHORTFALL (actual POD cash A < expectedCollect):
 * - Accounting equation ALWAYS holds:
 *     settledShopCodAmount + platformFeeCollected === A + driverDebtAmount
 * - DRIVER_DEBT_CONFIRMED:
 *     RECEIVER: driverDebt = (C + F) - A, settledShopCod = C, platformFee = F
 *     SENDER:   driverDebt = C - A,       settledShopCod = C, platformFee = 0
 * - ADJUST_SHOP_COD (POD_SHORTFALL ONLY):
 *     RECEIVER: driverDebt = 0, platformFee = min(A, F), settledShopCod = max(0, A - F)
 *     SENDER:   driverDebt = 0, platformFee = 0,         settledShopCod = A
 *
 * For SHIFT_SHORTFALL (A === expectedCollect, shift.codSubmitted < shift.codCollected):
 * - ADJUST_SHOP_COD is FORBIDDEN (caller rejects with 400 BadRequestException).
 * - DRIVER_DEBT_CONFIRMED:
 *     driverDebt = min(expectedCollect, max(0, remainingShiftDiscrepancy))
 *     settledShopCod = C
 *     platformFee = RECEIVER ? F : 0
 */
export function computeShortfallResolutionAllocation(params: {
  order: OrderCodLike;
  shortfallType: ShortfallType;
  resolution: ShortfallResolution;
  podCodCollected: number;
  remainingShiftDiscrepancy?: number;
}): ShortfallAllocationResult {
  const C = roundMoney(Number(params.order.codAmount) || 0);
  const F = roundMoney(
    (Number(params.order.deliveryFee) || 0) + (Number(params.order.insuranceFee) || 0),
  );
  const expectedCollect = getExpectedDriverCollectAmount(params.order);
  const A = roundMoney(params.podCodCollected);
  const isReceiver = params.order.feePayer === FeePayer.RECEIVER;

  let driverDebtAmount = 0;
  let settledShopCodAmount = 0;
  let platformFeeCollected = 0;
  let expectedShippingFeeDeducted = 0;

  if (params.shortfallType === 'SHIFT_SHORTFALL') {
    if (params.resolution !== ShortfallResolution.DRIVER_DEBT_CONFIRMED) {
      throw new Error('ADJUST_SHOP_COD is forbidden for SHIFT_SHORTFALL');
    }
    const remaining = roundMoney(Math.max(0, params.remainingShiftDiscrepancy ?? 0));
    driverDebtAmount = roundMoney(Math.min(expectedCollect, remaining));
    settledShopCodAmount = C;
    platformFeeCollected = isReceiver ? F : 0;
    expectedShippingFeeDeducted = isReceiver ? 0 : F;
  } else if (params.resolution === ShortfallResolution.DRIVER_DEBT_CONFIRMED) {
    driverDebtAmount = roundMoney(Math.max(0, expectedCollect - A));
    settledShopCodAmount = C;
    platformFeeCollected = isReceiver ? F : 0;
    expectedShippingFeeDeducted = isReceiver ? 0 : F;
  } else {
    // POD_SHORTFALL + ADJUST_SHOP_COD
    driverDebtAmount = 0;
    if (isReceiver) {
      platformFeeCollected = roundMoney(Math.min(A, F));
      settledShopCodAmount = roundMoney(Math.max(0, A - F));
      expectedShippingFeeDeducted = roundMoney(Math.max(0, F - platformFeeCollected));
    } else {
      platformFeeCollected = 0;
      settledShopCodAmount = A;
      expectedShippingFeeDeducted = F;
    }
  }

  const expectedNetItemAmount = roundMoney(settledShopCodAmount - expectedShippingFeeDeducted);
  const accountingBalanced =
    params.shortfallType === 'POD_SHORTFALL'
      ? roundMoney(settledShopCodAmount + platformFeeCollected) === roundMoney(A + driverDebtAmount)
      : roundMoney(settledShopCodAmount + platformFeeCollected) === expectedCollect;

  return {
    codAmount: C,
    totalFee: F,
    driverCollectAmount: expectedCollect,
    podCodCollected: A,
    driverDebtAmount,
    settledShopCodAmount,
    platformFeeCollected,
    expectedShippingFeeDeducted,
    expectedNetItemAmount,
    accountingBalanced,
  };
}
