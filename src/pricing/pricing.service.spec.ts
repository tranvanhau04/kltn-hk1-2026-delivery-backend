import { Test, TestingModule } from '@nestjs/testing';
import { getRepositoryToken } from '@nestjs/typeorm';
import { BadRequestException, UnprocessableEntityException } from '@nestjs/common';
import { PricingService } from './pricing.service';
import { PricingRule, PricingZoneScope, ServiceType } from '../entities/pricing-rule.entity';
import { Depot } from '../entities/depot.entity';
import { FeePayer } from '../entities/order.entity';
import { GeocodingService } from '../geocoding/geocoding.service';
import { OsrmDistanceStrategy } from '../vrp/strategies/osrm-distance.strategy';

describe('PricingService (Phase 2.1)', () => {
  let service: PricingService;

  const hubs: Depot[] = [
    {
      id: 'hub-gv',
      regionId: 'region-hcm',
      name: 'Hub Gò Vấp',
      address: 'Gò Vấp, TP.HCM',
      latitude: 10.822205,
      longitude: 106.687498,
      capacity: 1000,
      contactPhone: '02838000999',
    } as Depot,
    {
      id: 'hub-q1',
      regionId: 'region-hcm',
      name: 'Hub Quận 1',
      address: 'Quận 1, TP.HCM',
      latitude: 10.77212,
      longitude: 106.69834,
      capacity: 1000,
      contactPhone: '02838000999',
    } as Depot,
    {
      id: 'hub-hn',
      regionId: 'region-north',
      name: 'Hub Hà Nội - Cầu Giấy',
      address: 'Cầu Giấy, Hà Nội',
      latitude: 21.0368,
      longitude: 105.7826,
      capacity: 2000,
      contactPhone: '02438000106',
    } as Depot,
  ];

  const intraCityStandardRule: PricingRule = {
    id: 'rule-std-intra',
    code: 'STD_INTRA_CITY',
    name: 'Tiêu chuẩn Nội thành',
    serviceType: ServiceType.STANDARD,
    zoneScope: PricingZoneScope.INTRA_CITY,
    baseWeightKg: 2,
    baseDistanceKm: 5,
    baseFee: 20000,
    extraPerKgFee: 5000,
    extraPerKmFee: 2000,
    insuranceRate: 0.005,
    insuranceThreshold: 1000000,
    returnFeeRate: 0.5,
    maxDistanceKm: 50,
    isActive: true,
    effectiveFrom: new Date('2026-01-01T00:00:00Z'),
    effectiveTo: null,
    createdAt: new Date('2026-01-01T00:00:00Z'),
    updatedAt: new Date('2026-01-01T00:00:00Z'),
  };

  const interZoneExpressRule: PricingRule = {
    ...intraCityStandardRule,
    id: 'rule-exp-inter',
    code: 'EXP_INTER_ZONE',
    name: 'Hỏa tốc Liên Hub nội vùng',
    serviceType: ServiceType.EXPRESS,
    zoneScope: PricingZoneScope.INTER_ZONE,
    baseDistanceKm: 10,
    baseFee: 42000,
    extraPerKgFee: 8000,
    extraPerKmFee: 3500,
  };

  const mockRuleQb = {
    where: jest.fn().mockReturnThis(),
    andWhere: jest.fn().mockReturnThis(),
    orderBy: jest.fn().mockReturnThis(),
    addOrderBy: jest.fn().mockReturnThis(),
    getOne: jest.fn(),
    getMany: jest.fn(),
  };

  const mockPricingRuleRepo = {
    createQueryBuilder: jest.fn(() => mockRuleQb),
  };

  const mockDepotRepo = {
    find: jest.fn(),
  };

  const mockGeocodingService = {
    geocodeAddress: jest.fn(),
  };

  const mockOsrmStrategy = {
    fetchRouteDistanceWithStatus: jest.fn(),
  };

  beforeEach(async () => {
    jest.clearAllMocks();
    mockDepotRepo.find.mockResolvedValue(hubs);

    const module: TestingModule = await Test.createTestingModule({
      providers: [
        PricingService,
        { provide: getRepositoryToken(PricingRule), useValue: mockPricingRuleRepo },
        { provide: getRepositoryToken(Depot), useValue: mockDepotRepo },
        { provide: GeocodingService, useValue: mockGeocodingService },
        { provide: OsrmDistanceStrategy, useValue: mockOsrmStrategy },
      ],
    }).compile();

    service = module.get<PricingService>(PricingService);
  });

  it('computes INTRA_CITY STANDARD fees, insurance, 50% return fee, and SENDER driverCollectAmount', async () => {
    mockOsrmStrategy.fetchRouteDistanceWithStatus.mockResolvedValue({
      status: 'OK',
      distanceKm: 6.4,
      durationMin: 18,
    });
    mockRuleQb.getOne.mockResolvedValue(intraCityStandardRule);

    const res = await service.estimate({
      pickupLatitude: 10.823,
      pickupLongitude: 106.688,
      deliveryLatitude: 10.835,
      deliveryLongitude: 106.678,
      weightKg: 3.2, // ceil(3.2 - 2) = 2 extra kg -> 10,000
      declaredValue: 2000000, // > 1,000,000 -> 2,000,000 * 0.005 = 10,000
      codAmount: 300000,
      serviceType: ServiceType.STANDARD,
      feePayer: FeePayer.SENDER,
    });

    // baseFee 20,000 + extraWeight (2 * 5,000 = 10,000) + extraDist (ceil(6.4 - 5) = 2 * 2,000 = 4,000) = 34,000
    expect(res.zoneScope).toBe(PricingZoneScope.INTRA_CITY);
    expect(res.distanceSource).toBe('OSRM_DRIVING');
    expect(res.isFallbackDistance).toBe(false);
    expect(res.baseFee).toBe(20000);
    expect(res.extraWeightFee).toBe(10000);
    expect(res.extraDistanceFee).toBe(4000);
    expect(res.deliveryFee).toBe(34000);
    expect(res.insuranceFee).toBe(10000);
    expect(res.totalFee).toBe(44000);
    expect(res.estimatedReturnFee).toBe(17000); // 50% of 34,000
    expect(res.driverCollectAmount).toBe(300000); // SENDER pays shipping
    expect(res.pricingSnapshot.ruleCode).toBe('STD_INTRA_CITY');
    expect(res.pricingSnapshot.returnFeeRate).toBe(0.5);
  });

  it('computes INTER_ZONE EXPRESS fees and includes totalFee in driverCollectAmount for RECEIVER', async () => {
    mockOsrmStrategy.fetchRouteDistanceWithStatus.mockResolvedValue({
      status: 'OK',
      distanceKm: 12.2,
      durationMin: 30,
    });
    mockRuleQb.getOne.mockResolvedValue(interZoneExpressRule);

    const res = await service.estimate({
      pickupLatitude: 10.8222, // near Hub GV
      pickupLongitude: 106.6875,
      deliveryLatitude: 10.7721, // near Hub Q1 (different hub -> INTER_ZONE)
      deliveryLongitude: 106.6983,
      weightKg: 1.5, // <= 2 kg -> 0 extra
      declaredValue: 500000, // <= 1,000,000 -> 0 insurance
      codAmount: 250000,
      serviceType: ServiceType.EXPRESS,
      feePayer: FeePayer.RECEIVER,
    });

    // base 42,000 + extraWeight 0 + extraDist ceil(12.2 - 10) = 3 * 3,500 = 10,500 -> rounded 11,000 => 53,000
    expect(res.zoneScope).toBe(PricingZoneScope.INTER_ZONE);
    expect(res.deliveryFee).toBe(53000);
    expect(res.insuranceFee).toBe(0);
    expect(res.driverCollectAmount).toBe(303000); // 250,000 + 53,000
    expect(res.estimatedReturnFee).toBe(27000); // roundToThousand(53,000 * 0.5 = 26,500) = 27,000
  });

  it('throws PRICING_RULE_NOT_FOUND when no active effective rule exists (zero hardcoded pricing)', async () => {
    mockOsrmStrategy.fetchRouteDistanceWithStatus.mockResolvedValue({
      status: 'OK',
      distanceKm: 4.0,
      durationMin: 12,
    });
    mockRuleQb.getOne.mockResolvedValue(null);

    await expect(
      service.estimate({
        pickupLatitude: 10.8222,
        pickupLongitude: 106.6875,
        deliveryLatitude: 10.83,
        deliveryLongitude: 106.69,
        weightKg: 1,
      }),
    ).rejects.toThrow(BadRequestException);
  });

  it('computes nationwide INTER_REGION HCMC -> Hanoi pricing via Haversine without calling OSRM', async () => {
    const interRegionStandardRule: PricingRule = {
      ...intraCityStandardRule,
      id: 'rule-std-inter-region',
      code: 'STD_INTER_REGION',
      name: 'Tiêu chuẩn Liên miền (Bắc - Trung - Nam)',
      serviceType: ServiceType.STANDARD,
      zoneScope: PricingZoneScope.INTER_REGION,
      baseWeightKg: 2,
      baseDistanceKm: 500,
      baseFee: 42000,
      extraPerKgFee: 8000,
      extraPerKmFee: 30,
      maxDistanceKm: 5000,
    };
    mockRuleQb.getOne.mockResolvedValue(interRegionStandardRule);

    const res = await service.estimate({
      pickupLatitude: 10.8222,
      pickupLongitude: 106.6875,
      deliveryLatitude: 21.0285, // Hanoi (~1,140 km straight line)
      deliveryLongitude: 105.8542,
      weightKg: 3, // 1 extra kg * 8,000 = 8,000
      serviceType: ServiceType.STANDARD,
    });

    expect(mockOsrmStrategy.fetchRouteDistanceWithStatus).not.toHaveBeenCalled();
    expect(res.zoneScope).toBe(PricingZoneScope.INTER_REGION);
    expect(res.routeScope).toBe('INTER_REGION');
    expect(res.requiresTransfer).toBe(true);
    expect(res.distanceSource).toBe('HAVERSINE_NATIONWIDE');
    expect(res.isFallbackDistance).toBe(false);
    expect(res.nearestPickupHubId).toBe('hub-gv');
    expect(res.nearestDeliveryHubId).toBe('hub-hn');
    expect(res.pickupDepot?.id).toBe('hub-gv');
    expect(res.deliveryDepot?.id).toBe('hub-hn');
    expect(res.deliveryFee).toBeGreaterThan(50000);
  });

  it('rejects OSRM NoRoute with 422 UNROUTABLE_COORDINATES without silent fallback', async () => {
    mockOsrmStrategy.fetchRouteDistanceWithStatus.mockResolvedValue({
      status: 'NO_ROUTE',
      osrmCode: 'NoRoute',
    });

    await expect(
      service.estimate({
        pickupLatitude: 10.8222,
        pickupLongitude: 106.6875,
        deliveryLatitude: 10.7721,
        deliveryLongitude: 106.6983,
        weightKg: 1,
      }),
    ).rejects.toThrow(UnprocessableEntityException);
  });

  it('falls back to Haversine x 1.35 ONLY when OSRM is unavailable and records metadata in pricingSnapshot', async () => {
    mockOsrmStrategy.fetchRouteDistanceWithStatus.mockResolvedValue({
      status: 'UNAVAILABLE',
      reason: 'OSRM_TIMEOUT',
    });
    mockRuleQb.getOne.mockResolvedValue(interZoneExpressRule);

    const res = await service.estimate({
      pickupLatitude: 10.8222,
      pickupLongitude: 106.6875,
      deliveryLatitude: 10.7721,
      deliveryLongitude: 106.6983,
      weightKg: 1,
      serviceType: ServiceType.EXPRESS,
    });

    expect(res.distanceSource).toBe('HAVERSINE_FALLBACK_1_35X');
    expect(res.isFallbackDistance).toBe(true);
    expect(res.fallbackReason).toBe('OSRM_TIMEOUT');
    expect(res.pricingSnapshot.distanceSource).toBe('HAVERSINE_FALLBACK_1_35X');
    expect(res.pricingSnapshot.isFallbackDistance).toBe(true);
    expect(res.pricingSnapshot.fallbackReason).toBe('OSRM_TIMEOUT');
  });

  it('switches to INTRA_REGION pricing when road distance within same region exceeds 50 km', async () => {
    const intraRegionExpressRule: PricingRule = {
      ...interZoneExpressRule,
      id: 'rule-exp-intra-region',
      code: 'EXP_INTRA_REGION',
      name: 'Hỏa tốc Nội miền',
      zoneScope: PricingZoneScope.INTRA_REGION,
      baseDistanceKm: 100,
      baseFee: 45000,
      extraPerKgFee: 9000,
      extraPerKmFee: 80,
      maxDistanceKm: 5000,
    };
    mockOsrmStrategy.fetchRouteDistanceWithStatus.mockResolvedValue({
      status: 'OK',
      distanceKm: 54.5,
      durationMin: 90,
    });
    mockRuleQb.getOne.mockResolvedValue(intraRegionExpressRule);

    const res = await service.estimate({
      pickupLatitude: 10.8222,
      pickupLongitude: 106.6875,
      deliveryLatitude: 10.7721,
      deliveryLongitude: 106.6983,
      weightKg: 1,
      serviceType: ServiceType.EXPRESS,
    });

    expect(res.zoneScope).toBe(PricingZoneScope.INTRA_REGION);
    expect(res.ruleCode).toBe('EXP_INTRA_REGION');
    expect(res.deliveryFee).toBe(45000);
  });

  it('rejects geocoding fallback (isGeocoded: false) with 422 GEOCODING_FAILED', async () => {
    mockGeocodingService.geocodeAddress.mockResolvedValue({
      latitude: 10.8468,
      longitude: 106.6752,
      isGeocoded: false,
    });

    await expect(
      service.estimate({
        pickupAddress: 'Địa chỉ không hợp lệ XYZ',
        deliveryLatitude: 10.7721,
        deliveryLongitude: 106.6983,
        weightKg: 1,
      }),
    ).rejects.toThrow(UnprocessableEntityException);
  });
});
