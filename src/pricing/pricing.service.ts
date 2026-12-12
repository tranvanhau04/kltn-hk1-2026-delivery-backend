import { BadRequestException, Injectable, UnprocessableEntityException } from '@nestjs/common';
import { InjectRepository } from '@nestjs/typeorm';
import { Repository } from 'typeorm';
import { Depot } from '../entities/depot.entity';
import { PricingRule, PricingZoneScope, ServiceType } from '../entities/pricing-rule.entity';
import { FeePayer, OrderPricingSnapshot } from '../entities/order.entity';
import { GeocodingService } from '../geocoding/geocoding.service';
import { OsrmDistanceStrategy } from '../vrp/strategies/osrm-distance.strategy';
import { haversineKm } from '../vrp/strategies/haversine-fallback.strategy';
import { EstimatePricingDto } from './dto/estimate-pricing.dto';

const LOCAL_OSRM_THRESHOLD_KM = 50;
const INTRA_CITY_DISTANCE_THRESHOLD_KM = 15;
const HAVERSINE_TORTUOSITY_FACTOR = 1.35;
const NATIONWIDE_HAVERSINE_FACTOR = 1.25;

export type DistanceSource = 'OSRM_DRIVING' | 'HAVERSINE_FALLBACK_1_35X' | 'HAVERSINE_NATIONWIDE';

export type RouteScope = 'INTRA_HUB' | 'INTRA_REGION' | 'INTER_REGION';

export interface PricingDepotBrief {
  id: string;
  name: string;
  regionId: string;
  address: string;
}

export interface PricingEstimateResult {
  ruleId: string;
  ruleCode: string;
  ruleName: string;
  serviceType: ServiceType;
  zoneScope: PricingZoneScope;
  routeScope: RouteScope;
  requiresTransfer: boolean;
  feePayer: FeePayer;
  weightKg: number;
  declaredValue: number;
  codAmount: number;
  distanceKm: number;
  straightLineKm: number;
  distanceSource: DistanceSource;
  isFallbackDistance: boolean;
  fallbackReason: string | null;
  maxAllowedKm: number;
  nearestPickupHubId: string;
  nearestDeliveryHubId: string;
  pickupDepot: PricingDepotBrief;
  deliveryDepot: PricingDepotBrief;
  currentDepot: PricingDepotBrief | null;
  pickupHubStraightKm: number;
  deliveryHubStraightKm: number;
  baseFee: number;
  extraWeightFee: number;
  extraDistanceFee: number;
  deliveryFee: number;
  insuranceFee: number;
  totalFee: number;
  returnFeeRate: number;
  estimatedReturnFee: number;
  driverCollectAmount: number;
  pricingSnapshot: OrderPricingSnapshot;
}

@Injectable()
export class PricingService {
  constructor(
    @InjectRepository(PricingRule)
    private readonly pricingRuleRepo: Repository<PricingRule>,
    @InjectRepository(Depot)
    private readonly depotRepo: Repository<Depot>,
    private readonly geocodingService: GeocodingService,
    private readonly osrmDistanceStrategy: OsrmDistanceStrategy,
  ) {}

  private round2(value: number): number {
    return Math.round(value * 100) / 100;
  }

  private roundToThousand(value: number): number {
    if (value <= 0) return 0;
    return Math.round(value / 1000) * 1000;
  }

  /**
   * Resolve coordinates strictly — NEVER silently accept GeocodingService fallback depot coords.
   */
  private async resolvePoint(
    label: string,
    address?: string,
    lat?: number,
    lng?: number,
  ): Promise<{ lat: number; lng: number }> {
    const hasLat = lat !== undefined && lat !== null;
    const hasLng = lng !== undefined && lng !== null;

    if (hasLat !== hasLng) {
      throw new BadRequestException(`Vui lòng cung cấp đầy đủ cả vĩ độ và kinh độ cho ${label}`);
    }

    if (hasLat && hasLng) {
      const nLat = Number(lat);
      const nLng = Number(lng);
      if (
        Number.isNaN(nLat) ||
        Number.isNaN(nLng) ||
        nLat < -90 ||
        nLat > 90 ||
        nLng < -180 ||
        nLng > 180 ||
        (nLat === 0 && nLng === 0)
      ) {
        throw new BadRequestException(`Tọa độ ${label} không hợp lệ`);
      }
      return { lat: nLat, lng: nLng };
    }

    if (!address || !address.trim()) {
      throw new BadRequestException(`Vui lòng cung cấp tọa độ hoặc địa chỉ cho ${label}`);
    }

    const geo = await this.geocodingService.geocodeAddress(address.trim(), 0, 0);
    if (!geo.isGeocoded) {
      throw new UnprocessableEntityException({
        code: 'GEOCODING_FAILED',
        message: `Không thể xác định tọa độ cho ${label}. Vui lòng nhập địa chỉ rõ hơn hoặc ghim vị trí trên bản đồ.`,
      });
    }

    return { lat: geo.latitude, lng: geo.longitude };
  }

  private findNearestHub(
    point: { lat: number; lng: number },
    depots: Depot[],
  ): { hub: Depot; straightKm: number } {
    let bestHub = depots[0];
    let bestDist = haversineKm(
      point.lat,
      point.lng,
      Number(bestHub.latitude),
      Number(bestHub.longitude),
    );

    for (let i = 1; i < depots.length; i++) {
      const candidate = depots[i];
      const dist = haversineKm(
        point.lat,
        point.lng,
        Number(candidate.latitude),
        Number(candidate.longitude),
      );
      if (dist < bestDist) {
        bestDist = dist;
        bestHub = candidate;
      }
    }

    return { hub: bestHub, straightKm: this.round2(bestDist) };
  }

  /**
   * Select the currently effective, active PricingRule from database (zero hardcoded fees).
   */
  async findEffectiveRule(
    serviceType: ServiceType,
    zoneScope: PricingZoneScope,
    atTime: Date = new Date(),
  ): Promise<PricingRule> {
    const rule = await this.pricingRuleRepo
      .createQueryBuilder('rule')
      .where('rule.service_type = :serviceType', { serviceType })
      .andWhere('rule.zone_scope = :zoneScope', { zoneScope })
      .andWhere('rule.is_active = :isActive', { isActive: true })
      .andWhere('rule.effective_from <= :atTime', { atTime })
      .andWhere('(rule.effective_to IS NULL OR rule.effective_to >= :atTime)', { atTime })
      .orderBy('rule.effective_from', 'DESC')
      .getOne();

    if (!rule) {
      throw new BadRequestException({
        code: 'PRICING_RULE_NOT_FOUND',
        message: `Không tìm thấy bảng giá hiệu lực cho gói ${serviceType} - phạm vi ${zoneScope}`,
      });
    }

    return rule;
  }

  /**
   * Public active rate table for the /pricing web page (all active local & nationwide rules).
   */
  async listActivePublicRules(atTime: Date = new Date()) {
    const rules = await this.pricingRuleRepo
      .createQueryBuilder('rule')
      .where('rule.is_active = :isActive', { isActive: true })
      .andWhere('rule.zone_scope IN (:...scopes)', {
        scopes: [
          PricingZoneScope.INTRA_CITY,
          PricingZoneScope.INTER_ZONE,
          PricingZoneScope.INTRA_REGION,
          PricingZoneScope.INTER_REGION,
        ],
      })
      .andWhere('rule.effective_from <= :atTime', { atTime })
      .andWhere('(rule.effective_to IS NULL OR rule.effective_to >= :atTime)', { atTime })
      .orderBy('rule.zone_scope', 'ASC')
      .addOrderBy('rule.service_type', 'ASC')
      .getMany();

    return rules.map((r) => ({
      id: r.id,
      code: r.code,
      name: r.name,
      serviceType: r.serviceType,
      zoneScope: r.zoneScope,
      baseWeightKg: Number(r.baseWeightKg),
      baseDistanceKm: Number(r.baseDistanceKm),
      baseFee: Number(r.baseFee),
      extraPerKgFee: Number(r.extraPerKgFee),
      extraPerKmFee: Number(r.extraPerKmFee),
      insuranceRate: Number(r.insuranceRate),
      insuranceThreshold: Number(r.insuranceThreshold),
      returnFeeRate: Number(r.returnFeeRate),
      maxDistanceKm: Number(r.maxDistanceKm),
      effectiveFrom: r.effectiveFrom,
      effectiveTo: r.effectiveTo,
    }));
  }

  /**
   * Core Pricing Engine shared identically between POST /api/pricing/estimate
   * and POST /api/customer/orders.
   */
  async estimate(
    dto: EstimatePricingDto,
    atTime: Date = new Date(),
  ): Promise<PricingEstimateResult> {
    const serviceType = dto.serviceType ?? ServiceType.STANDARD;
    const feePayer = dto.feePayer ?? FeePayer.SENDER;
    const weightKg = Number(dto.weightKg);
    const declaredValue = Number(dto.declaredValue ?? 0);
    const codAmount = Number(dto.codAmount ?? 0);

    if (Number.isNaN(weightKg) || weightKg <= 0) {
      throw new BadRequestException('Khối lượng hàng hóa phải lớn hơn 0');
    }
    if (declaredValue < 0 || codAmount < 0) {
      throw new BadRequestException('Giá trị hàng hóa và tiền thu hộ COD không được âm');
    }

    const pickup = await this.resolvePoint(
      'điểm lấy hàng',
      dto.pickupAddress,
      dto.pickupLatitude,
      dto.pickupLongitude,
    );
    const delivery = await this.resolvePoint(
      'điểm giao hàng',
      dto.deliveryAddress,
      dto.deliveryLatitude,
      dto.deliveryLongitude,
    );

    const depots = await this.depotRepo.find();
    if (depots.length === 0) {
      throw new BadRequestException({
        code: 'NO_ACTIVE_HUBS',
        message: 'Hệ thống chưa có bưu cục (Hub) hoạt động',
      });
    }

    // Step 1: Nationwide Hub-and-Spoke auto-routing (NO 50 km coverage block)
    const nearestPickup = this.findNearestHub(pickup, depots);
    const nearestDelivery = this.findNearestHub(delivery, depots);
    const sameHub = nearestPickup.hub.id === nearestDelivery.hub.id;
    const sameRegion = nearestPickup.hub.regionId === nearestDelivery.hub.regionId;
    const requiresTransfer = !sameHub;
    const routeScope: RouteScope = !sameRegion
      ? 'INTER_REGION'
      : sameHub
        ? 'INTRA_HUB'
        : 'INTRA_REGION';

    // Step 2: Distance calculation
    // - NEVER invoke road OSRM for cross-region or long-distance (> 50 km) nationwide routes (avoids OSRM timeout).
    // - Keep OSRM road distance (+ documented 1.35x fallback) for local intra-region routes <= 50 km.
    const straightLineKm = this.round2(
      haversineKm(pickup.lat, pickup.lng, delivery.lat, delivery.lng),
    );
    const isLongDistanceOrInterRegion =
      !sameRegion ||
      straightLineKm > LOCAL_OSRM_THRESHOLD_KM ||
      nearestPickup.straightKm > LOCAL_OSRM_THRESHOLD_KM ||
      nearestDelivery.straightKm > LOCAL_OSRM_THRESHOLD_KM;

    let distanceKm: number;
    let distanceSource: DistanceSource;
    let isFallbackDistance = false;
    let fallbackReason: string | null = null;

    if (straightLineKm === 0) {
      distanceKm = 0;
      distanceSource = isLongDistanceOrInterRegion ? 'HAVERSINE_NATIONWIDE' : 'OSRM_DRIVING';
    } else if (isLongDistanceOrInterRegion) {
      distanceKm = this.round2(straightLineKm * NATIONWIDE_HAVERSINE_FACTOR);
      distanceSource = 'HAVERSINE_NATIONWIDE';
      isFallbackDistance = false;
      fallbackReason = null;
    } else {
      const osrmResult = await this.osrmDistanceStrategy.fetchRouteDistanceWithStatus(
        pickup,
        delivery,
      );

      if (osrmResult.status === 'OK') {
        distanceKm = osrmResult.distanceKm;
        distanceSource = 'OSRM_DRIVING';
      } else if (osrmResult.status === 'NO_ROUTE') {
        throw new UnprocessableEntityException({
          code: 'UNROUTABLE_COORDINATES',
          message:
            'Không tìm thấy tuyến đường bộ hợp lệ giữa điểm lấy hàng và điểm giao hàng. Vui lòng kiểm tra lại tọa độ.',
          osrmCode: osrmResult.osrmCode,
        });
      } else {
        distanceKm = this.round2(straightLineKm * HAVERSINE_TORTUOSITY_FACTOR);
        distanceSource = 'HAVERSINE_FALLBACK_1_35X';
        isFallbackDistance = true;
        fallbackReason = osrmResult.reason;
      }
    }

    // Step 3: Classify nationwide zone scope & query effective PricingRule from DB
    let zoneScope: PricingZoneScope;
    if (!sameRegion) {
      zoneScope = PricingZoneScope.INTER_REGION;
    } else if (isLongDistanceOrInterRegion || distanceKm > LOCAL_OSRM_THRESHOLD_KM) {
      zoneScope = PricingZoneScope.INTRA_REGION;
    } else if (sameHub && distanceKm <= INTRA_CITY_DISTANCE_THRESHOLD_KM) {
      zoneScope = PricingZoneScope.INTRA_CITY;
    } else {
      zoneScope = PricingZoneScope.INTER_ZONE;
    }

    const rule = await this.findEffectiveRule(serviceType, zoneScope, atTime);
    const maxAllowedKm = Number(rule.maxDistanceKm);

    // Step 5: Compute fees strictly from PricingRule (rounded to 1,000 VND)
    const baseWeightKg = Number(rule.baseWeightKg);
    const baseDistanceKm = Number(rule.baseDistanceKm);
    const baseFee = this.roundToThousand(Number(rule.baseFee));

    const extraWeightUnits = weightKg > baseWeightKg ? Math.ceil(weightKg - baseWeightKg) : 0;
    const extraWeightFee = this.roundToThousand(extraWeightUnits * Number(rule.extraPerKgFee));

    const extraDistanceUnits =
      distanceKm > baseDistanceKm ? Math.ceil(distanceKm - baseDistanceKm) : 0;
    const extraDistanceFee = this.roundToThousand(extraDistanceUnits * Number(rule.extraPerKmFee));

    const deliveryFee = this.roundToThousand(baseFee + extraWeightFee + extraDistanceFee);

    const insuranceThreshold = Number(rule.insuranceThreshold);
    const insuranceRate = Number(rule.insuranceRate);
    const insuranceFee =
      declaredValue > insuranceThreshold ? this.roundToThousand(declaredValue * insuranceRate) : 0;

    const totalFee = deliveryFee + insuranceFee;
    const returnFeeRate = Number(rule.returnFeeRate);
    const estimatedReturnFee = this.roundToThousand(deliveryFee * returnFeeRate);
    const driverCollectAmount = feePayer === FeePayer.RECEIVER ? codAmount + totalFee : codAmount;

    const pickupDepotBrief: PricingDepotBrief = {
      id: nearestPickup.hub.id,
      name: nearestPickup.hub.name,
      regionId: nearestPickup.hub.regionId,
      address: nearestPickup.hub.address,
    };
    const deliveryDepotBrief: PricingDepotBrief = {
      id: nearestDelivery.hub.id,
      name: nearestDelivery.hub.name,
      regionId: nearestDelivery.hub.regionId,
      address: nearestDelivery.hub.address,
    };

    // Step 6: Build immutable pricing snapshot stored on orders
    const pricingSnapshot: OrderPricingSnapshot = {
      ruleId: rule.id,
      ruleCode: rule.code,
      serviceType,
      zoneScope,
      routeScope,
      requiresTransfer,
      distanceKm,
      straightLineKm,
      distanceSource,
      isFallbackDistance,
      fallbackReason,
      baseFee,
      extraWeightFee,
      extraDistanceFee,
      insuranceFee,
      returnFeeRate,
      estimatedReturnFee,
      maxAllowedKm,
      nearestPickupHubId: nearestPickup.hub.id,
      nearestDeliveryHubId: nearestDelivery.hub.id,
      pickupHubStraightKm: nearestPickup.straightKm,
      deliveryHubStraightKm: nearestDelivery.straightKm,
    };

    return {
      ruleId: rule.id,
      ruleCode: rule.code,
      ruleName: rule.name,
      serviceType,
      zoneScope,
      routeScope,
      requiresTransfer,
      feePayer,
      weightKg,
      declaredValue,
      codAmount,
      distanceKm,
      straightLineKm,
      distanceSource,
      isFallbackDistance,
      fallbackReason,
      maxAllowedKm,
      nearestPickupHubId: nearestPickup.hub.id,
      nearestDeliveryHubId: nearestDelivery.hub.id,
      pickupDepot: pickupDepotBrief,
      deliveryDepot: deliveryDepotBrief,
      currentDepot: null,
      pickupHubStraightKm: nearestPickup.straightKm,
      deliveryHubStraightKm: nearestDelivery.straightKm,
      baseFee,
      extraWeightFee,
      extraDistanceFee,
      deliveryFee,
      insuranceFee,
      totalFee,
      returnFeeRate,
      estimatedReturnFee,
      driverCollectAmount,
      pricingSnapshot,
    };
  }
}
