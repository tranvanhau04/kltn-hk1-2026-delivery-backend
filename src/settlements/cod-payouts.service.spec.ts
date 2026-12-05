import { Test, TestingModule } from '@nestjs/testing';
import { BadRequestException, ConflictException } from '@nestjs/common';
import { DataSource } from 'typeorm';

import { CodPayoutsService } from './cod-payouts.service';
import { ShopDebtLedgerService } from './shop-debt-ledger.service';
import { CodPayout, CodPayoutStatus } from '../entities/cod-payout.entity';
import { CodPayoutItem } from '../entities/cod-payout-item.entity';
import { CodSettlementStatus, FeePayer, Order, OrderStatus } from '../entities/order.entity';
import { User, UserRole } from '../entities/user.entity';
import type { JwtPayload } from '../auth/interfaces/jwt-payload.interface';
import {
  computePayoutItemAmounts,
  computePayoutPeriodSummary,
} from '../common/utils/cod-accounting.util';

describe('CodPayoutsService — Phase 5.4 COD Payout & Settlement Finalization (Unit)', () => {
  let service: CodPayoutsService;

  const adminUser: JwtPayload = {
    sub: 'admin-1',
    role: UserRole.ADMIN,
    email: 'admin@smartexpress.vn',
  };

  const mockManager = {
    query: jest.fn(),
    findOne: jest.fn(),
    find: jest.fn(),
    create: jest.fn((_entity: unknown, data: Record<string, unknown>) => ({ ...data })),
    insert: jest.fn().mockResolvedValue({}),
    save: jest.fn((_entity: unknown, val: unknown) => Promise.resolve(val)),
    update: jest.fn().mockResolvedValue({}),
  };

  const mockDataSource = {
    transaction: jest.fn(async (cb: (manager: typeof mockManager) => Promise<unknown>) =>
      cb(mockManager),
    ),
    query: jest.fn(),
    getRepository: jest.fn(),
  };

  const mockLedgerService = {
    getCurrentBalanceInTx: jest.fn(),
    appendEntryInTx: jest.fn(),
  };

  beforeEach(async () => {
    jest.clearAllMocks();
    const module: TestingModule = await Test.createTestingModule({
      providers: [
        CodPayoutsService,
        { provide: DataSource, useValue: mockDataSource },
        { provide: ShopDebtLedgerService, useValue: mockLedgerService },
      ],
    }).compile();

    service = module.get<CodPayoutsService>(CodPayoutsService);
  });

  describe('Pure payout item & period calculation formulas', () => {
    it('computes SENDER, RECEIVER, SF-05 extreme, and RETURNED item amounts accurately', () => {
      const senderItem = computePayoutItemAmounts({
        id: 'o1',
        status: OrderStatus.DELIVERED,
        codAmount: 300000,
        deliveryFee: 25000,
        insuranceFee: 5000,
        feePayer: FeePayer.SENDER,
        codSettlementStatus: CodSettlementStatus.RECONCILED_AT_HUB,
        settledShopCodAmount: 300000,
        platformFeeCollected: 0,
        pricingSnapshot: null,
      });
      expect(senderItem.settledShopCodAmount).toBe(300000);
      expect(senderItem.shippingFeeDeducted).toBe(30000);
      expect(senderItem.returnFeeDeducted).toBe(0);
      expect(senderItem.netItemAmount).toBe(270000);

      const receiverItem = computePayoutItemAmounts({
        id: 'o2',
        status: OrderStatus.DELIVERED,
        codAmount: 300000,
        deliveryFee: 25000,
        insuranceFee: 5000,
        feePayer: FeePayer.RECEIVER,
        codSettlementStatus: CodSettlementStatus.RECONCILED_AT_HUB,
        settledShopCodAmount: 300000,
        platformFeeCollected: 30000,
        pricingSnapshot: null,
      });
      expect(receiverItem.shippingFeeDeducted).toBe(0);
      expect(receiverItem.netItemAmount).toBe(300000);

      // SF-05 extreme: A=10k < F=30k -> platformFeeCollected=10k, settledShopCod=0, shippingFeeDeducted=20k, net=-20k
      const sf05Item = computePayoutItemAmounts({
        id: 'o3',
        status: OrderStatus.DELIVERED,
        codAmount: 300000,
        deliveryFee: 25000,
        insuranceFee: 5000,
        feePayer: FeePayer.RECEIVER,
        codSettlementStatus: CodSettlementStatus.RECONCILED_AT_HUB,
        settledShopCodAmount: 0,
        platformFeeCollected: 10000,
        pricingSnapshot: null,
      });
      expect(sf05Item.settledShopCodAmount).toBe(0);
      expect(sf05Item.shippingFeeDeducted).toBe(20000);
      expect(sf05Item.netItemAmount).toBe(-20000);

      // RETURNED order: 50% deliveryFee = 20k return fee, shippingFeeDeducted = 0
      const returnedItem = computePayoutItemAmounts({
        id: 'o4',
        status: OrderStatus.RETURNED,
        codAmount: 300000,
        deliveryFee: 40000,
        insuranceFee: 5000,
        feePayer: FeePayer.SENDER,
        codSettlementStatus: CodSettlementStatus.RETURN_FEE_PENDING,
        settledShopCodAmount: null,
        platformFeeCollected: null,
        pricingSnapshot: { returnFeeRate: 0.5 },
      });
      expect(returnedItem.settledShopCodAmount).toBe(0);
      expect(returnedItem.shippingFeeDeducted).toBe(0);
      expect(returnedItem.returnFeeDeducted).toBe(20000);
      expect(returnedItem.netItemAmount).toBe(-20000);
    });

    it('computes PAID, SETTLED_DEBT_OFFSET, and DEBT_CARRIED_FORWARD period summaries accurately', () => {
      const positiveSummary = computePayoutPeriodSummary(
        [
          {
            orderStatusSnapshot: OrderStatus.DELIVERED,
            codAmountSnapshot: 300000,
            settledShopCodAmount: 300000,
            shippingFeeDeducted: 30000,
            returnFeeDeducted: 0,
            netItemAmount: 270000,
          },
        ],
        50000,
      );
      expect(positiveSummary.grossPeriodNet).toBe(270000);
      expect(positiveSummary.debtDeductedAmount).toBe(50000);
      expect(positiveSummary.newDebtCarriedForward).toBe(0);
      expect(positiveSummary.netPayoutAmount).toBe(220000);
      expect(positiveSummary.expectedTerminalStatus).toBe(CodPayoutStatus.PAID);

      const exactOffset = computePayoutPeriodSummary(
        [
          {
            orderStatusSnapshot: OrderStatus.DELIVERED,
            codAmountSnapshot: 50000,
            settledShopCodAmount: 50000,
            shippingFeeDeducted: 0,
            returnFeeDeducted: 0,
            netItemAmount: 50000,
          },
        ],
        50000,
      );
      expect(exactOffset.netPayoutAmount).toBe(0);
      expect(exactOffset.debtDeductedAmount).toBe(50000);
      expect(exactOffset.newDebtCarriedForward).toBe(0);
      expect(exactOffset.expectedTerminalStatus).toBe(CodPayoutStatus.SETTLED_DEBT_OFFSET);

      // Partial debt payoff (grossPeriodNet=+30k, prevDebt=100k -> debtDeducted=30k, newDebt=70k, netPayout=0)
      const partialPayoff = computePayoutPeriodSummary(
        [
          {
            orderStatusSnapshot: OrderStatus.DELIVERED,
            codAmountSnapshot: 30000,
            settledShopCodAmount: 30000,
            shippingFeeDeducted: 0,
            returnFeeDeducted: 0,
            netItemAmount: 30000,
          },
        ],
        100000,
      );
      expect(partialPayoff.netPayoutAmount).toBe(0);
      expect(partialPayoff.debtDeductedAmount).toBe(30000);
      expect(partialPayoff.newDebtCarriedForward).toBe(70000);
      expect(partialPayoff.expectedTerminalStatus).toBe(CodPayoutStatus.DEBT_CARRIED_FORWARD);

      // Negative period (grossPeriodNet=-20k, prevDebt=50k -> debtDeducted=0, newDebt=70k, netPayout=0)
      const accruedMore = computePayoutPeriodSummary(
        [
          {
            orderStatusSnapshot: OrderStatus.RETURNED,
            codAmountSnapshot: 0,
            settledShopCodAmount: 0,
            shippingFeeDeducted: 0,
            returnFeeDeducted: 20000,
            netItemAmount: -20000,
          },
        ],
        50000,
      );
      expect(accruedMore.netPayoutAmount).toBe(0);
      expect(accruedMore.debtDeductedAmount).toBe(0);
      expect(accruedMore.newDebtCarriedForward).toBe(70000);
      expect(accruedMore.expectedTerminalStatus).toBe(CodPayoutStatus.DEBT_CARRIED_FORWARD);
    });
  });

  describe('State transitions, guards & stale-debt protection', () => {
    function setupLockedPayout(payout: Partial<CodPayout>, orders: Order[] = []) {
      mockManager.query.mockResolvedValueOnce([{ customer_id: payout.customerId ?? 'shop-1' }]);
      mockManager.findOne.mockImplementation((entity: unknown) => {
        if (entity === User) {
          return Promise.resolve({ id: payout.customerId ?? 'shop-1', role: UserRole.CUSTOMER });
        }
        if (entity === CodPayout) {
          return Promise.resolve(payout);
        }
        return Promise.resolve(null);
      });
      mockManager.find.mockImplementation((entity: unknown) => {
        if (entity === CodPayoutItem) {
          return Promise.resolve(orders.map((o) => ({ id: `it-${o.id}`, orderId: o.id })));
        }
        if (entity === Order) {
          return Promise.resolve(orders);
        }
        return Promise.resolve([]);
      });
    }

    it('blocks createPayout with 409 Conflict when Shop already has an active DRAFT/CONFIRMED payout', async () => {
      mockManager.findOne.mockImplementation((entity: unknown) => {
        if (entity === User) return Promise.resolve({ id: 'shop-1', role: UserRole.CUSTOMER });
        if (entity === CodPayout) {
          return Promise.resolve({
            id: 'po-existing',
            code: 'PO-1',
            status: CodPayoutStatus.DRAFT,
          });
        }
        return Promise.resolve(null);
      });

      await expect(service.createPayout({ customerId: 'shop-1' }, adminUser)).rejects.toThrow(
        ConflictException,
      );
      expect(mockManager.insert).not.toHaveBeenCalled();
    });

    it('blocks markPayoutPaid when payout is still DRAFT (409) or netPayoutAmount === 0 (400)', async () => {
      setupLockedPayout({
        id: 'po-1',
        code: 'PO-1',
        customerId: 'shop-1',
        status: CodPayoutStatus.DRAFT,
        netPayoutAmount: 200000,
      });

      await expect(
        service.markPayoutPaid('po-1', { paymentReference: 'VCB-001' }, adminUser),
      ).rejects.toThrow(ConflictException);

      setupLockedPayout({
        id: 'po-2',
        code: 'PO-2',
        customerId: 'shop-1',
        status: CodPayoutStatus.CONFIRMED,
        netPayoutAmount: 0,
      });

      await expect(
        service.markPayoutPaid('po-2', { paymentReference: 'VCB-002' }, adminUser),
      ).rejects.toThrow(BadRequestException);
    });

    it('blocks markPayoutPaid with 409 Conflict if Shop debt balance changed after payout creation', async () => {
      const order = {
        id: 'o1',
        code: 'ORD-1',
        codSettlementStatus: CodSettlementStatus.PAYOUT_PROCESSING,
      } as Order;
      setupLockedPayout(
        {
          id: 'po-1',
          code: 'PO-1',
          customerId: 'shop-1',
          status: CodPayoutStatus.CONFIRMED,
          previousDebtBroughtForward: 50000,
          netPayoutAmount: 250000,
        },
        [order],
      );
      // Live debt drifted from 50k to 30k after a manual payment
      mockLedgerService.getCurrentBalanceInTx.mockResolvedValueOnce(30000);

      await expect(
        service.markPayoutPaid('po-1', { paymentReference: 'VCB-DRIFT' }, adminUser),
      ).rejects.toThrow(ConflictException);
      expect(mockLedgerService.appendEntryInTx).not.toHaveBeenCalled();
    });

    it('blocks cancelling a terminal PAID payout with 409 Conflict', async () => {
      setupLockedPayout({
        id: 'po-paid',
        code: 'PO-PAID',
        customerId: 'shop-1',
        status: CodPayoutStatus.PAID,
      });

      await expect(
        service.cancelPayout('po-paid', { reason: 'Thử hủy phiếu đã chuyển khoản' }, adminUser),
      ).rejects.toThrow(ConflictException);
    });
  });
});
