import { Test, TestingModule } from '@nestjs/testing';
import { getRepositoryToken } from '@nestjs/typeorm';
import { NotFoundException } from '@nestjs/common';
import { PublicTrackingService } from './public-tracking.service';
import {
  CodSettlementStatus,
  FeePayer,
  Order,
  OrderSource,
  OrderStatus,
  PickupMethod,
  ServiceType,
} from '../entities/order.entity';
import { OrderStatusHistory } from '../entities/order-status-history.entity';

describe('PublicTrackingService (Phase 2.3)', () => {
  let service: PublicTrackingService;

  const mockOrderRepo = { findOne: jest.fn() };
  const mockHistoryRepo = { find: jest.fn() };

  beforeEach(async () => {
    jest.clearAllMocks();
    const module: TestingModule = await Test.createTestingModule({
      providers: [
        PublicTrackingService,
        { provide: getRepositoryToken(Order), useValue: mockOrderRepo },
        { provide: getRepositoryToken(OrderStatusHistory), useValue: mockHistoryRepo },
      ],
    }).compile();

    service = module.get<PublicTrackingService>(PublicTrackingService);
  });

  it('masks sensitive PII and excludes all internal/financial fields from public tracking response', async () => {
    mockOrderRepo.findOne.mockResolvedValue({
      id: 'ord-secret-id',
      code: 'ORD-20261204-ABC123',
      customerId: 'cust-secret-id',
      driverId: 'drv-secret-id',
      dispatcherId: 'disp-secret-id',
      source: OrderSource.ONLINE,
      status: OrderStatus.IN_TRANSIT,
      serviceType: ServiceType.EXPRESS,
      pickupMethod: PickupMethod.DOOR_PICKUP,
      senderName: 'Nguyễn Minh Quân',
      senderPhone: '0901112222',
      pickupAddress: '12 Nguyễn Văn Bảo, Phường 4, Gò Vấp, TP.HCM',
      pickupLatitude: 10.8222,
      pickupLongitude: 106.6875,
      receiverName: 'Trần Thị Hoa',
      receiverPhone: '0909876543',
      deliveryAddress: '45 Lê Lợi, Bến Nghé, Quận 1, TP.HCM',
      latitude: 10.7721,
      longitude: 106.6983,
      itemName: 'Tai nghe Bluetooth',
      weightKg: 0.5,
      codAmount: 450000,
      deliveryFee: 32000,
      insuranceFee: 5000,
      driverCollectAmount: 487000,
      feePayer: FeePayer.RECEIVER,
      codSettlementStatus: CodSettlementStatus.PENDING_COLLECTION,
      shortfallAmount: 10000,
      driverDebtAmount: 10000,
      pricingSnapshot: { ruleCode: 'EXP_INTRA_CITY', baseFee: 32000 },
      notes: 'Ghi chú nội bộ: khách VIP 0909876543',
      createdAt: new Date('2026-12-04T08:00:00Z'),
      updatedAt: new Date('2026-12-04T10:00:00Z'),
    });

    mockHistoryRepo.find.mockResolvedValue([
      {
        id: 'h-1',
        orderId: 'ord-secret-id',
        status: OrderStatus.CREATED,
        note: 'Internal dispatcher secret note + phone 0901112222',
        createdAt: new Date('2026-12-04T08:00:00Z'),
      },
      {
        id: 'h-2',
        orderId: 'ord-secret-id',
        status: OrderStatus.IN_TRANSIT,
        note: 'Driver drv-secret-id started delivery',
        createdAt: new Date('2026-12-04T10:00:00Z'),
      },
    ]);

    const result = await service.trackByOrderCode('ORD-20261204-ABC123');
    const serialized = JSON.stringify(result);

    expect(result.code).toBe('ORD-20261204-ABC123');
    expect(result.status).toBe(OrderStatus.IN_TRANSIT);
    expect(result.receiver.phone).toBe('090****543');
    expect(result.receiver.area).toBe('Quận 1, TP.HCM');
    expect(result.sender.area).toBe('Gò Vấp, TP.HCM');
    expect(result.timeline).toHaveLength(2);

    // Strictly verify ZERO internal/sensitive data leakage
    expect(serialized).not.toContain('0909876543');
    expect(serialized).not.toContain('0901112222');
    expect(serialized).not.toContain('45 Lê Lợi');
    expect(serialized).not.toContain('12 Nguyễn Văn Bảo');
    expect(serialized).not.toContain('cust-secret-id');
    expect(serialized).not.toContain('drv-secret-id');
    expect(serialized).not.toContain('disp-secret-id');
    expect(serialized).not.toContain('Internal dispatcher secret');
    expect(serialized).not.toContain('450000');
    expect(serialized).not.toContain('487000');
    expect((result as unknown as Record<string, unknown>).codAmount).toBeUndefined();
    expect((result as unknown as Record<string, unknown>).deliveryFee).toBeUndefined();
    expect((result as unknown as Record<string, unknown>).pricingSnapshot).toBeUndefined();
    expect((result as unknown as Record<string, unknown>).passwordHash).toBeUndefined();
    expect((result as unknown as Record<string, unknown>).latitude).toBeUndefined();
  });

  it('throws NotFoundException for non-existent tracking code', async () => {
    mockOrderRepo.findOne.mockResolvedValue(null);
    await expect(service.trackByOrderCode('ORD-DOES-NOT-EXIST')).rejects.toThrow(NotFoundException);
  });
});
