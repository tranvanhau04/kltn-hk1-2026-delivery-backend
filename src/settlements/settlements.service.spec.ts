import { Test, TestingModule } from '@nestjs/testing';
import { BadRequestException, ConflictException, NotFoundException } from '@nestjs/common';
import { DataSource } from 'typeorm';

import { SettlementsService } from './settlements.service';
import { S3Service } from '../s3/s3.service';
import {
  CodSettlementStatus,
  FeePayer,
  Order,
  OrderStatus,
  ShortfallResolution,
} from '../entities/order.entity';
import { Shift, ShiftStatus } from '../entities/shift.entity';
import { UserRole } from '../entities/user.entity';
import type { JwtPayload } from '../auth/interfaces/jwt-payload.interface';
import {
  classifyShortfall,
  computeShortfallResolutionAllocation,
} from '../common/utils/cod-accounting.util';

describe('SettlementsService — Milestone 5.2 Shortfall Review (Unit)', () => {
  let service: SettlementsService;

  const adminUser: JwtPayload = {
    sub: 'admin-uuid-1',
    role: UserRole.ADMIN,
    email: 'admin@smartexpress.vn',
  };

  const mockManager = {
    query: jest.fn(),
    findOne: jest.fn(),
    save: jest.fn((_entity: unknown, val: unknown) => Promise.resolve(val)),
    create: jest.fn((_entity: unknown, val: Record<string, unknown>) => ({ ...val })),
  };

  const mockDataSource = {
    query: jest.fn(),
    transaction: jest.fn(async (cb: (manager: typeof mockManager) => Promise<unknown>) =>
      cb(mockManager),
    ),
  };

  const mockS3Service = {
    getPresignedUrl: jest.fn().mockResolvedValue('https://s3.local/pod-evidence.png'),
  };

  function makeOrder(overrides: Partial<Order> = {}): Order {
    return {
      id: 'order-1',
      code: 'ORD-SF-001',
      status: OrderStatus.DELIVERED,
      feePayer: FeePayer.RECEIVER,
      codAmount: 300000,
      deliveryFee: 25000,
      insuranceFee: 5000,
      driverCollectAmount: 330000,
      codSettlementStatus: CodSettlementStatus.SHORTFALL_PENDING_REVIEW,
      shortfallAmount: 30000,
      shortfallResolution: null,
      shortfallResolvedBy: null,
      shortfallResolvedAt: null,
      shortfallResolutionNote: null,
      driverDebtAmount: 0,
      settledShopCodAmount: null,
      platformFeeCollected: null,
      updatedAt: new Date(),
      ...overrides,
    } as Order;
  }

  function makeShift(overrides: Partial<Shift> = {}): Shift {
    return {
      id: 'shift-1',
      driverId: 'driver-1',
      status: ShiftStatus.CLOSED,
      codCollected: 300000,
      codSubmitted: 300000,
      ...overrides,
    } as Shift;
  }

  beforeEach(async () => {
    jest.clearAllMocks();
    const module: TestingModule = await Test.createTestingModule({
      providers: [
        SettlementsService,
        { provide: DataSource, useValue: mockDataSource },
        { provide: S3Service, useValue: mockS3Service },
      ],
    }).compile();

    service = module.get<SettlementsService>(SettlementsService);
  });

  describe('Pure accounting formulas (SF-03, SF-04, SF-05, SF-06)', () => {
    it('classifies POD_SHORTFALL vs SHIFT_SHORTFALL without relying on order.shortfallAmount', () => {
      const podSf = classifyShortfall({
        expectedCollectAmount: 330000,
        podCodCollected: 300000,
        shiftCodCollected: 300000,
        shiftCodSubmitted: 300000,
      });
      expect(podSf.shortfallType).toBe('POD_SHORTFALL');
      expect(podSf.podShortfallAmount).toBe(30000);
      expect(podSf.shiftDiscrepancy).toBe(0);

      const shiftSf = classifyShortfall({
        expectedCollectAmount: 500000,
        podCodCollected: 500000,
        shiftCodCollected: 500000,
        shiftCodSubmitted: 400000,
      });
      expect(shiftSf.shortfallType).toBe('SHIFT_SHORTFALL');
      expect(shiftSf.podShortfallAmount).toBe(0);
      expect(shiftSf.shiftDiscrepancy).toBe(100000);
    });

    it('SF-03 (DRIVER_DEBT_CONFIRMED on RECEIVER 300k/330k): driverDebt=30k, shopCod=300k, platformFee=30k', () => {
      const alloc = computeShortfallResolutionAllocation({
        order: makeOrder(),
        shortfallType: 'POD_SHORTFALL',
        resolution: ShortfallResolution.DRIVER_DEBT_CONFIRMED,
        podCodCollected: 300000,
      });
      expect(alloc.driverDebtAmount).toBe(30000);
      expect(alloc.settledShopCodAmount).toBe(300000);
      expect(alloc.platformFeeCollected).toBe(30000);
      expect(alloc.expectedShippingFeeDeducted).toBe(0);
      expect(alloc.expectedNetItemAmount).toBe(300000);
      expect(alloc.accountingBalanced).toBe(true);
    });

    it('SF-04 (ADJUST_SHOP_COD standard on RECEIVER 300k/330k): driverDebt=0, platformFee=30k, shopCod=270k', () => {
      const alloc = computeShortfallResolutionAllocation({
        order: makeOrder(),
        shortfallType: 'POD_SHORTFALL',
        resolution: ShortfallResolution.ADJUST_SHOP_COD,
        podCodCollected: 300000,
      });
      expect(alloc.driverDebtAmount).toBe(0);
      expect(alloc.platformFeeCollected).toBe(30000);
      expect(alloc.settledShopCodAmount).toBe(270000);
      expect(alloc.expectedShippingFeeDeducted).toBe(0);
      expect(alloc.expectedNetItemAmount).toBe(270000);
      expect(alloc.accountingBalanced).toBe(true);
    });

    it('SF-05 (ADJUST_SHOP_COD extreme A=10k < F=30k on RECEIVER): platformFee=10k, shopCod=0, shippingFeeDeducted=20k, net=-20k', () => {
      const alloc = computeShortfallResolutionAllocation({
        order: makeOrder({ shortfallAmount: 320000 }),
        shortfallType: 'POD_SHORTFALL',
        resolution: ShortfallResolution.ADJUST_SHOP_COD,
        podCodCollected: 10000,
      });
      expect(alloc.driverDebtAmount).toBe(0);
      expect(alloc.platformFeeCollected).toBe(10000);
      expect(alloc.settledShopCodAmount).toBe(0);
      expect(alloc.expectedShippingFeeDeducted).toBe(20000);
      expect(alloc.expectedNetItemAmount).toBe(-20000);
      expect(alloc.accountingBalanced).toBe(true);
    });

    it('handles SENDER feePayer for both DRIVER_DEBT_CONFIRMED and ADJUST_SHOP_COD', () => {
      const senderOrder = makeOrder({
        feePayer: FeePayer.SENDER,
        codAmount: 300000,
        deliveryFee: 25000,
        insuranceFee: 5000,
        driverCollectAmount: 300000,
      });

      const debtAlloc = computeShortfallResolutionAllocation({
        order: senderOrder,
        shortfallType: 'POD_SHORTFALL',
        resolution: ShortfallResolution.DRIVER_DEBT_CONFIRMED,
        podCodCollected: 250000,
      });
      expect(debtAlloc.driverDebtAmount).toBe(50000);
      expect(debtAlloc.settledShopCodAmount).toBe(300000);
      expect(debtAlloc.platformFeeCollected).toBe(0);
      expect(debtAlloc.expectedShippingFeeDeducted).toBe(30000);
      expect(debtAlloc.expectedNetItemAmount).toBe(270000);
      expect(debtAlloc.accountingBalanced).toBe(true);

      const adjAlloc = computeShortfallResolutionAllocation({
        order: senderOrder,
        shortfallType: 'POD_SHORTFALL',
        resolution: ShortfallResolution.ADJUST_SHOP_COD,
        podCodCollected: 250000,
      });
      expect(adjAlloc.driverDebtAmount).toBe(0);
      expect(adjAlloc.settledShopCodAmount).toBe(250000);
      expect(adjAlloc.platformFeeCollected).toBe(0);
      expect(adjAlloc.expectedShippingFeeDeducted).toBe(30000);
      expect(adjAlloc.expectedNetItemAmount).toBe(220000);
      expect(adjAlloc.accountingBalanced).toBe(true);
    });
  });

  describe('resolveShortfall()', () => {
    function setupTx(shift: Shift | null, order: Order | null, podCollected: number) {
      const lockOrder: string[] = [];
      mockManager.query.mockResolvedValueOnce(
        shift
          ? [
              {
                stop_id: 'stop-1',
                route_id: 'route-1',
                shift_id: shift.id,
                pod_id: 'pod-1',
                pod_cod_collected: podCollected,
              },
            ]
          : [],
      );
      mockManager.findOne.mockImplementation((entity: unknown) => {
        if (entity === Shift) {
          lockOrder.push('Shift');
          return Promise.resolve(shift);
        }
        if (entity === Order) {
          lockOrder.push('Order');
          return Promise.resolve(order);
        }
        return Promise.resolve(null);
      });
      return lockOrder;
    }

    it('acquires locks in canonical order (shifts -> orders) and resolves SF-03 DRIVER_DEBT_CONFIRMED', async () => {
      const order = makeOrder();
      const shift = makeShift({
        status: ShiftStatus.CLOSED,
        codCollected: 300000,
        codSubmitted: 300000,
      });
      const lockOrder = setupTx(shift, order, 300000);

      const res = await service.resolveShortfall(
        order.id,
        {
          resolution: ShortfallResolution.DRIVER_DEBT_CONFIRMED,
          note: 'Tài xế quên thu phí ship 30k của người nhận',
        },
        adminUser,
      );

      expect(lockOrder).toEqual(['Shift', 'Order']);
      expect(res.success).toBe(true);
      expect(res.shortfallType).toBe('POD_SHORTFALL');
      expect(order.codSettlementStatus).toBe(CodSettlementStatus.RECONCILED_AT_HUB);
      expect(order.shortfallResolution).toBe(ShortfallResolution.DRIVER_DEBT_CONFIRMED);
      expect(order.shortfallResolvedBy).toBe(adminUser.sub);
      expect(order.shortfallResolvedAt).toBeInstanceOf(Date);
      expect(order.driverDebtAmount).toBe(30000);
      expect(order.settledShopCodAmount).toBe(300000);
      expect(order.platformFeeCollected).toBe(30000);
      // Original historical fields MUST remain untouched
      expect(order.codAmount).toBe(300000);
      expect(order.deliveryFee).toBe(25000);
      expect(order.insuranceFee).toBe(5000);
      expect(shift.codCollected).toBe(300000);
      expect(shift.codSubmitted).toBe(300000);
    });

    it('SF-06: strictly forbids ADJUST_SHOP_COD on SHIFT_SHORTFALL with 400 BadRequestException', async () => {
      const order = makeOrder({
        feePayer: FeePayer.SENDER,
        codAmount: 500000,
        deliveryFee: 25000,
        insuranceFee: 0,
        driverCollectAmount: 500000,
        shortfallAmount: 0, // Shift shortfall has 0 POD shortfall on order!
      });
      const shift = makeShift({
        status: ShiftStatus.PENDING_SETTLEMENT,
        codCollected: 500000,
        codSubmitted: 400000,
      });
      setupTx(shift, order, 500000);

      await expect(
        service.resolveShortfall(
          order.id,
          {
            resolution: ShortfallResolution.ADJUST_SHOP_COD,
            note: 'Thử trừ tiền hàng Shop khi tài xế nộp ca thiếu',
          },
          adminUser,
        ),
      ).rejects.toThrow(BadRequestException);

      expect(mockManager.save).not.toHaveBeenCalled();
      expect(order.codSettlementStatus).toBe(CodSettlementStatus.SHORTFALL_PENDING_REVIEW);
    });

    it('resolves SHIFT_SHORTFALL with DRIVER_DEBT_CONFIRMED without double-counting across orders', async () => {
      const order = makeOrder({
        feePayer: FeePayer.SENDER,
        codAmount: 500000,
        deliveryFee: 25000,
        insuranceFee: 0,
        driverCollectAmount: 500000,
        shortfallAmount: 0,
      });
      const shift = makeShift({
        status: ShiftStatus.PENDING_SETTLEMENT,
        codCollected: 500000,
        codSubmitted: 400000,
      });
      setupTx(shift, order, 500000);
      // Second query inside tx: SUM(driver_debt_amount) already confirmed on other orders of shift = 0
      mockManager.query.mockResolvedValueOnce([{ total_debt: 0 }]);

      const res = await service.resolveShortfall(
        order.id,
        {
          resolution: ShortfallResolution.DRIVER_DEBT_CONFIRMED,
          note: 'Xác nhận nợ tài xế 100k do nộp thiếu tiền ca tại Hub',
        },
        adminUser,
      );

      expect(res.shortfallType).toBe('SHIFT_SHORTFALL');
      expect(order.codSettlementStatus).toBe(CodSettlementStatus.RECONCILED_AT_HUB);
      expect(order.driverDebtAmount).toBe(100000);
      expect(order.settledShopCodAmount).toBe(500000);
      expect(order.platformFeeCollected).toBe(0);
    });

    it('blocks POD_SHORTFALL resolution when shift is not CLOSED', async () => {
      const order = makeOrder();
      const openShift = makeShift({
        status: ShiftStatus.PENDING_SETTLEMENT,
        codCollected: 300000,
        codSubmitted: 300000,
      });
      setupTx(openShift, order, 300000);

      await expect(
        service.resolveShortfall(
          order.id,
          {
            resolution: ShortfallResolution.ADJUST_SHOP_COD,
            note: 'Biên bản đồng kiểm giảm COD 30k',
          },
          adminUser,
        ),
      ).rejects.toThrow(BadRequestException);

      expect(mockManager.save).not.toHaveBeenCalled();
    });

    it('rejects double resolution with 409 ConflictException', async () => {
      const resolvedOrder = makeOrder({
        codSettlementStatus: CodSettlementStatus.RECONCILED_AT_HUB,
        shortfallResolution: ShortfallResolution.DRIVER_DEBT_CONFIRMED,
        shortfallResolvedAt: new Date(),
        shortfallResolvedBy: adminUser.sub,
      });
      const shift = makeShift();
      setupTx(shift, resolvedOrder, 300000);

      await expect(
        service.resolveShortfall(
          resolvedOrder.id,
          {
            resolution: ShortfallResolution.DRIVER_DEBT_CONFIRMED,
            note: 'Cố gắng xử lý lần 2',
          },
          adminUser,
        ),
      ).rejects.toThrow(ConflictException);

      expect(mockManager.save).not.toHaveBeenCalled();
    });

    it('throws NotFoundException when order does not exist', async () => {
      setupTx(null, null, 0);

      await expect(
        service.resolveShortfall(
          'missing-order',
          {
            resolution: ShortfallResolution.DRIVER_DEBT_CONFIRMED,
            note: 'Đơn không tồn tại',
          },
          adminUser,
        ),
      ).rejects.toThrow(NotFoundException);
    });
  });

  describe('listShortfalls() & getShortfallDetail()', () => {
    it('filters by shortfallType and paginates shortfall rows without mutating data', async () => {
      mockDataSource.query.mockResolvedValueOnce([
        {
          order_id: 'ord-pod',
          order_code: 'ORD-POD-1',
          order_status: OrderStatus.DELIVERED,
          fee_payer: FeePayer.RECEIVER,
          cod_amount: 300000,
          delivery_fee: 25000,
          insurance_fee: 5000,
          driver_collect_amount: 330000,
          cod_settlement_status: CodSettlementStatus.SHORTFALL_PENDING_REVIEW,
          shortfall_amount: 30000,
          shortfall_resolution: null,
          shortfall_resolved_by: null,
          shortfall_resolved_by_name: null,
          shortfall_resolved_at: null,
          shortfall_resolution_note: null,
          driver_debt_amount: 0,
          settled_shop_cod_amount: null,
          platform_fee_collected: null,
          order_updated_at: new Date(),
          stop_id: 'stop-1',
          pod_id: 'pod-1',
          pod_photo_url: 'pod/1.png',
          pod_cod_collected: 300000,
          pod_confirmed_at: new Date(),
          shift_id: 'shift-1',
          shift_status: ShiftStatus.CLOSED,
          shift_start_time: new Date(),
          shift_end_time: new Date(),
          shift_cod_collected: 300000,
          shift_cod_submitted: 300000,
          shift_reconciled_by: 'admin-1',
          shift_reconciled_at: new Date(),
          driver_id: 'drv-1',
          driver_name: 'Tài xế A',
          driver_phone: '0901111111',
          driver_license_plate: '59A-11111',
          driver_vehicle_type: 'MOTORBIKE',
          shop_id: 'shop-1',
          shop_name: 'Shop ABC',
          shop_phone: '0902222222',
          shop_email: 'shop@abc.vn',
        },
        {
          order_id: 'ord-shift',
          order_code: 'ORD-SH-1',
          order_status: OrderStatus.DELIVERED,
          fee_payer: FeePayer.SENDER,
          cod_amount: 500000,
          delivery_fee: 25000,
          insurance_fee: 0,
          driver_collect_amount: 500000,
          cod_settlement_status: CodSettlementStatus.SHORTFALL_PENDING_REVIEW,
          shortfall_amount: 0,
          shortfall_resolution: null,
          shortfall_resolved_by: null,
          shortfall_resolved_by_name: null,
          shortfall_resolved_at: null,
          shortfall_resolution_note: null,
          driver_debt_amount: 0,
          settled_shop_cod_amount: null,
          platform_fee_collected: null,
          order_updated_at: new Date(),
          stop_id: 'stop-2',
          pod_id: 'pod-2',
          pod_photo_url: 'pod/2.png',
          pod_cod_collected: 500000,
          pod_confirmed_at: new Date(),
          shift_id: 'shift-2',
          shift_status: ShiftStatus.PENDING_SETTLEMENT,
          shift_start_time: new Date(),
          shift_end_time: new Date(),
          shift_cod_collected: 500000,
          shift_cod_submitted: 400000,
          shift_reconciled_by: null,
          shift_reconciled_at: null,
          driver_id: 'drv-2',
          driver_name: 'Tài xế B',
          driver_phone: '0903333333',
          driver_license_plate: '59B-22222',
          driver_vehicle_type: 'MOTORBIKE',
          shop_id: 'shop-1',
          shop_name: 'Shop ABC',
          shop_phone: '0902222222',
          shop_email: 'shop@abc.vn',
        },
      ]);

      const res = await service.listShortfalls({
        page: 1,
        limit: 10,
        shortfallType: 'SHIFT_SHORTFALL',
      });

      expect(res.success).toBe(true);
      expect(res.total).toBe(1);
      expect(res.items[0].orderId).toBe('ord-shift');
      expect(res.items[0].shortfallType).toBe('SHIFT_SHORTFALL');
      expect(res.items[0].allowedResolutions).toEqual([ShortfallResolution.DRIVER_DEBT_CONFIRMED]);
    });

    it('getShortfallDetail distinguishes POD vs SHIFT shortfall and returns non-mutating previews', async () => {
      mockDataSource.query.mockResolvedValueOnce([
        {
          order_id: 'ord-pod',
          order_code: 'ORD-POD-1',
          order_status: OrderStatus.DELIVERED,
          fee_payer: FeePayer.RECEIVER,
          cod_amount: 300000,
          delivery_fee: 25000,
          insurance_fee: 5000,
          driver_collect_amount: 330000,
          cod_settlement_status: CodSettlementStatus.SHORTFALL_PENDING_REVIEW,
          shortfall_amount: 30000,
          shortfall_resolution: null,
          shortfall_resolved_by: null,
          shortfall_resolved_by_name: null,
          shortfall_resolved_at: null,
          shortfall_resolution_note: null,
          driver_debt_amount: 0,
          settled_shop_cod_amount: null,
          platform_fee_collected: null,
          order_updated_at: new Date(),
          stop_id: 'stop-1',
          pod_id: 'pod-1',
          pod_photo_url: 'pod/1.png',
          pod_cod_collected: 300000,
          pod_confirmed_at: new Date(),
          shift_id: 'shift-1',
          shift_status: ShiftStatus.CLOSED,
          shift_start_time: new Date(),
          shift_end_time: new Date(),
          shift_cod_collected: 300000,
          shift_cod_submitted: 300000,
          shift_reconciled_by: 'admin-1',
          shift_reconciled_at: new Date(),
          driver_id: 'drv-1',
          driver_name: 'Tài xế A',
          driver_phone: '0901111111',
          driver_license_plate: '59A-11111',
          driver_vehicle_type: 'MOTORBIKE',
          shop_id: 'shop-1',
          shop_name: 'Shop ABC',
          shop_phone: '0902222222',
          shop_email: 'shop@abc.vn',
        },
      ]);

      const detail = await service.getShortfallDetail('ord-pod');
      expect(detail.classification.shortfallType).toBe('POD_SHORTFALL');
      expect(detail.classification.allowedResolutions).toEqual([
        ShortfallResolution.DRIVER_DEBT_CONFIRMED,
        ShortfallResolution.ADJUST_SHOP_COD,
      ]);
      expect(detail.accountingPreview.DRIVER_DEBT_CONFIRMED.driverDebtAmount).toBe(30000);
      expect(detail.accountingPreview.DRIVER_DEBT_CONFIRMED.settledShopCodAmount).toBe(300000);
      expect(detail.accountingPreview.ADJUST_SHOP_COD?.settledShopCodAmount).toBe(270000);
      expect(detail.accountingPreview.ADJUST_SHOP_COD?.platformFeeCollected).toBe(30000);
    });
  });
});
