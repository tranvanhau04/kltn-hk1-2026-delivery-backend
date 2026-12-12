import { Test, TestingModule } from '@nestjs/testing';
import { getRepositoryToken } from '@nestjs/typeorm';
import {
  BadRequestException,
  ConflictException,
  NotFoundException,
  UnprocessableEntityException,
} from '@nestjs/common';
import { DataSource } from 'typeorm';
import { CustomerOrdersService } from './customer-orders.service';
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
import { CustomerAddress, CustomerAddressType } from '../entities/customer-address.entity';
import { Stop } from '../entities/stop.entity';
import { ProofOfDelivery } from '../entities/proof-of-delivery.entity';
import { PricingService, PricingEstimateResult } from '../pricing/pricing.service';
import { PricingZoneScope } from '../entities/pricing-rule.entity';
import { GeocodingService } from '../geocoding/geocoding.service';
import { S3Service } from '../s3/s3.service';

describe('CustomerOrdersService (Phase 2.2)', () => {
  let service: CustomerOrdersService;

  const samplePricing: PricingEstimateResult = {
    ruleId: 'rule-1',
    ruleCode: 'STD_INTRA_CITY',
    ruleName: 'Tiêu chuẩn Nội thành',
    serviceType: ServiceType.STANDARD,
    zoneScope: PricingZoneScope.INTRA_CITY,
    routeScope: 'INTRA_HUB',
    requiresTransfer: false,
    feePayer: FeePayer.RECEIVER,
    weightKg: 2,
    declaredValue: 500000,
    codAmount: 300000,
    distanceKm: 4.5,
    straightLineKm: 3.4,
    distanceSource: 'OSRM_DRIVING',
    isFallbackDistance: false,
    fallbackReason: null,
    maxAllowedKm: 50,
    nearestPickupHubId: 'hub-gv',
    nearestDeliveryHubId: 'hub-gv',
    pickupDepot: {
      id: 'hub-gv',
      name: 'Hub Gò Vấp',
      regionId: 'region-south',
      address: 'Gò Vấp, TP.HCM',
    },
    deliveryDepot: {
      id: 'hub-gv',
      name: 'Hub Gò Vấp',
      regionId: 'region-south',
      address: 'Gò Vấp, TP.HCM',
    },
    currentDepot: null,
    pickupHubStraightKm: 1.2,
    deliveryHubStraightKm: 2.1,
    baseFee: 20000,
    extraWeightFee: 0,
    extraDistanceFee: 0,
    deliveryFee: 20000,
    insuranceFee: 0,
    totalFee: 20000,
    returnFeeRate: 0.5,
    estimatedReturnFee: 10000,
    driverCollectAmount: 320000,
    pricingSnapshot: {
      ruleId: 'rule-1',
      ruleCode: 'STD_INTRA_CITY',
      serviceType: ServiceType.STANDARD,
      zoneScope: PricingZoneScope.INTRA_CITY,
      distanceKm: 4.5,
      distanceSource: 'OSRM_DRIVING',
      isFallbackDistance: false,
      fallbackReason: null,
      baseFee: 20000,
      insuranceFee: 0,
      returnFeeRate: 0.5,
      estimatedReturnFee: 10000,
      maxAllowedKm: 50,
    },
  };

  const mockOrderLockQb = {
    setLock: jest.fn().mockReturnThis(),
    where: jest.fn().mockReturnThis(),
    andWhere: jest.fn().mockReturnThis(),
    getOne: jest.fn(),
  };

  const mockTxOrderRepo = {
    createQueryBuilder: jest.fn(() => mockOrderLockQb),
  };

  const mockManager = {
    getRepository: jest.fn(() => mockTxOrderRepo),
    save: jest.fn((_entity: unknown, obj: Record<string, unknown>) =>
      Promise.resolve({
        ...obj,
        createdAt: new Date('2026-12-04T00:00:00Z'),
        updatedAt: new Date('2026-12-04T00:00:00Z'),
      }),
    ),
  };

  const mockOrderRepo = {
    findOne: jest.fn(),
    createQueryBuilder: jest.fn(),
  };
  const mockHistoryRepo = { find: jest.fn() };
  const mockAddressRepo = { findOne: jest.fn() };
  const mockStopRepo = { findOne: jest.fn() };
  const mockPodRepo = { findOne: jest.fn() };
  const mockPricingService = { estimate: jest.fn() };
  const mockGeocodingService = { geocodeAddress: jest.fn() };
  const mockS3Service = { getPresignedUrl: jest.fn() };
  const mockDataSource = {
    transaction: jest.fn(async (cb: (m: typeof mockManager) => Promise<unknown>) =>
      cb(mockManager),
    ),
  };

  beforeEach(async () => {
    jest.clearAllMocks();
    mockPricingService.estimate.mockResolvedValue(samplePricing);

    const module: TestingModule = await Test.createTestingModule({
      providers: [
        CustomerOrdersService,
        { provide: getRepositoryToken(Order), useValue: mockOrderRepo },
        { provide: getRepositoryToken(OrderStatusHistory), useValue: mockHistoryRepo },
        { provide: getRepositoryToken(CustomerAddress), useValue: mockAddressRepo },
        { provide: getRepositoryToken(Stop), useValue: mockStopRepo },
        { provide: getRepositoryToken(ProofOfDelivery), useValue: mockPodRepo },
        { provide: PricingService, useValue: mockPricingService },
        { provide: GeocodingService, useValue: mockGeocodingService },
        { provide: S3Service, useValue: mockS3Service },
        { provide: DataSource, useValue: mockDataSource },
      ],
    }).compile();

    service = module.get<CustomerOrdersService>(CustomerOrdersService);
  });

  it('creates an ONLINE order from Address Book snapshot & server pricing inside transaction', async () => {
    mockAddressRepo.findOne.mockResolvedValueOnce({
      id: 'addr-1',
      customerId: 'cust-1',
      contactName: 'Shop A',
      contactPhone: '0901234567',
      addressLine: '12 Nguyễn Văn Bảo',
      ward: 'Phường 4',
      district: 'Gò Vấp',
      city: 'TP.HCM',
      latitude: 10.8222,
      longitude: 106.6875,
      type: CustomerAddressType.PICKUP,
      isDefault: true,
      deletedAt: null,
    });

    const created = await service.createOrder('cust-1', {
      pickupAddressId: 'addr-1',
      receiverName: 'Trần Thị B',
      receiverPhone: '+84908887776',
      deliveryAddress: '100 Quang Trung, Gò Vấp, TP.HCM',
      deliveryLatitude: 10.835,
      deliveryLongitude: 106.678,
      itemName: 'Áo thun',
      weightKg: 2,
      codAmount: 300000,
      declaredValue: 500000,
      pickupMethod: PickupMethod.DOOR_PICKUP,
      serviceType: ServiceType.STANDARD,
      feePayer: FeePayer.RECEIVER,
    });

    expect(created.source).toBe(OrderSource.ONLINE);
    expect(created.status).toBe(OrderStatus.CREATED);
    expect(created.senderName).toBe('Shop A');
    expect(created.pickupAddress).toBe('12 Nguyễn Văn Bảo, Phường 4, Gò Vấp, TP.HCM');
    expect(created.receiverPhone).toBe('0908887776');
    expect(created.deliveryFee).toBe(20000);
    expect(created.driverCollectAmount).toBe(320000);
    expect(created.codSettlementStatus).toBe(CodSettlementStatus.PENDING_COLLECTION);
    expect(created.pricingSnapshot?.ruleCode).toBe('STD_INTRA_CITY');
    expect(mockManager.save).toHaveBeenCalledTimes(2); // Order + initial OrderStatusHistory
  });

  it('rejects using another customer Address Book ID (IDOR protection)', async () => {
    mockAddressRepo.findOne.mockResolvedValueOnce(null);

    await expect(
      service.createOrder('cust-2', {
        pickupAddressId: 'addr-of-cust-1',
        receiverName: 'B',
        receiverPhone: '0901234567',
        deliveryAddress: '123 Lê Lợi',
        deliveryLatitude: 10.77,
        deliveryLongitude: 106.69,
        itemName: 'Sách',
        weightKg: 1,
      }),
    ).rejects.toThrow(NotFoundException);
  });

  it('rejects missing inline delivery info or geocoding fallback failure', async () => {
    await expect(
      service.createOrder('cust-1', {
        senderName: 'A',
        senderPhone: '0901234567',
        pickupAddress: '12 Nguyễn Văn Bảo',
        pickupLatitude: 10.8222,
        pickupLongitude: 106.6875,
        itemName: 'Sách',
        weightKg: 1,
      }),
    ).rejects.toThrow(BadRequestException);

    mockGeocodingService.geocodeAddress.mockResolvedValueOnce({
      latitude: 10.8468,
      longitude: 106.6752,
      isGeocoded: false,
    });

    await expect(
      service.createOrder('cust-1', {
        senderName: 'A',
        senderPhone: '0901234567',
        pickupAddress: '12 Nguyễn Văn Bảo',
        pickupLatitude: 10.8222,
        pickupLongitude: 106.6875,
        receiverName: 'B',
        receiverPhone: '0908887776',
        deliveryAddress: 'Địa chỉ ảo không geocode được',
        itemName: 'Sách',
        weightKg: 1,
      }),
    ).rejects.toThrow(UnprocessableEntityException);
  });

  describe('Cancellation rules (Q5)', () => {
    it.each([OrderStatus.CREATED, OrderStatus.CONFIRMED])(
      'allows customer to cancel own order in %s status with pessimistic_write lock',
      async (allowedStatus) => {
        mockOrderLockQb.getOne.mockResolvedValueOnce({
          id: 'ord-1',
          code: 'ORD-1',
          customerId: 'cust-1',
          source: OrderSource.ONLINE,
          status: allowedStatus,
          codSettlementStatus: CodSettlementStatus.PENDING_COLLECTION,
          pickupMethod: PickupMethod.DOOR_PICKUP,
          serviceType: ServiceType.STANDARD,
          feePayer: FeePayer.SENDER,
          receiverName: 'B',
          receiverPhone: '0901234567',
          deliveryAddress: 'Q1',
          latitude: 10.77,
          longitude: 106.69,
          weightKg: 1,
          volumeM3: 0.01,
          codAmount: 100000,
          declaredValue: 0,
          deliveryFee: 20000,
          insuranceFee: 0,
          driverCollectAmount: 100000,
          pickupLatitude: 10.82,
          pickupLongitude: 106.68,
        });

        const res = await service.cancelOrder('cust-1', 'ord-1', { reason: 'Đổi ý' });
        expect(mockOrderLockQb.setLock).toHaveBeenCalledWith('pessimistic_write');
        expect(res.status).toBe(OrderStatus.CANCELLED);
        expect(res.codSettlementStatus).toBe(CodSettlementStatus.NONE);
      },
    );

    it.each([
      OrderStatus.PICKUP_ASSIGNED,
      OrderStatus.PICKING_UP,
      OrderStatus.PICKED_UP,
      OrderStatus.AT_HUB,
      OrderStatus.NEW,
      OrderStatus.DELIVERED,
    ])(
      'blocks customer cancellation in %s status with 409 ConflictException',
      async (blockedStatus) => {
        mockOrderLockQb.getOne.mockResolvedValueOnce({
          id: 'ord-1',
          customerId: 'cust-1',
          status: blockedStatus,
        });

        await expect(service.cancelOrder('cust-1', 'ord-1')).rejects.toThrow(ConflictException);
      },
    );

    it('blocks cancelling another customer order with 404 NotFoundException', async () => {
      mockOrderLockQb.getOne.mockResolvedValueOnce(null);
      await expect(service.cancelOrder('cust-2', 'ord-of-cust-1')).rejects.toThrow(
        NotFoundException,
      );
    });
  });

  it('allows redelivery request only when order is FAILED', async () => {
    mockOrderLockQb.getOne.mockResolvedValueOnce({
      id: 'ord-fail',
      code: 'ORD-F',
      customerId: 'cust-1',
      status: OrderStatus.FAILED,
      source: OrderSource.ONLINE,
      pickupMethod: PickupMethod.DOOR_PICKUP,
      serviceType: ServiceType.STANDARD,
      feePayer: FeePayer.SENDER,
      receiverName: 'B',
      receiverPhone: '0901234567',
      deliveryAddress: 'Q1',
      latitude: 10.77,
      longitude: 106.69,
      weightKg: 1,
      volumeM3: 0.01,
      codAmount: 0,
      declaredValue: 0,
      deliveryFee: 20000,
      insuranceFee: 0,
      driverCollectAmount: 0,
      codSettlementStatus: CodSettlementStatus.NONE,
      pickupLatitude: null,
      pickupLongitude: null,
    });

    const res = await service.requestRedelivery('cust-1', 'ord-fail');
    expect(res.status).toBe(OrderStatus.RESCHEDULED);

    mockOrderLockQb.getOne.mockResolvedValueOnce({
      id: 'ord-new',
      customerId: 'cust-1',
      status: OrderStatus.NEW,
    });
    await expect(service.requestRedelivery('cust-1', 'ord-new')).rejects.toThrow(ConflictException);
  });
});
