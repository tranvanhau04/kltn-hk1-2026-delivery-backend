import {
  BadRequestException,
  ConflictException,
  Inject,
  Injectable,
  NotFoundException,
  Optional,
  UnprocessableEntityException,
} from '@nestjs/common';
import { CACHE_MANAGER } from '@nestjs/cache-manager';
import type { Cache } from 'cache-manager';
import { InjectRepository } from '@nestjs/typeorm';
import { Brackets, DataSource, IsNull, Repository } from 'typeorm';
import * as crypto from 'crypto';
import {
  CodSettlementStatus,
  FeePayer,
  Order,
  OrderPricingSnapshot,
  OrderSource,
  OrderStatus,
  PickupMethod,
  ServiceType,
} from '../entities/order.entity';
import { OrderStatusHistory } from '../entities/order-status-history.entity';
import { CustomerAddress } from '../entities/customer-address.entity';
import { Stop } from '../entities/stop.entity';
import { ProofOfDelivery } from '../entities/proof-of-delivery.entity';
import { PickupTask } from '../entities/pickup-task.entity';
import { HubTransferItem } from '../entities/hub-transfer-item.entity';
import { GeocodingService } from '../geocoding/geocoding.service';
import { PricingEstimateResult, PricingService } from '../pricing/pricing.service';
import { S3Service } from '../s3/s3.service';
import { CreateCustomerOrderDto } from './dto/create-customer-order.dto';
import { CancelCustomerOrderDto, QueryCustomerOrdersDto } from './dto/query-customer-orders.dto';

export interface CustomerOrderDepotBrief {
  id: string;
  name: string;
  regionId: string;
  address: string;
}

export interface CustomerOrderResponse {
  id: string;
  code: string;
  source: OrderSource;
  status: OrderStatus;
  pickupMethod: PickupMethod;
  serviceType: ServiceType;
  feePayer: FeePayer;
  pickupDepotId: string | null;
  depotId: string | null;
  currentDepotId: string | null;
  pickupDepot: CustomerOrderDepotBrief | null;
  deliveryDepot: CustomerOrderDepotBrief | null;
  currentDepot: CustomerOrderDepotBrief | null;
  routeScope: string | null;
  requiresTransfer: boolean;
  senderName: string | null;
  senderPhone: string | null;
  pickupAddress: string | null;
  pickupLatitude: number | null;
  pickupLongitude: number | null;
  receiverName: string;
  receiverPhone: string;
  deliveryAddress: string;
  deliveryLatitude: number;
  deliveryLongitude: number;
  itemName: string | null;
  weightKg: number;
  volumeM3: number;
  codAmount: number;
  declaredValue: number;
  deliveryFee: number;
  insuranceFee: number;
  driverCollectAmount: number;
  codSettlementStatus: CodSettlementStatus;
  pricingRuleId: string | null;
  pricingSnapshot: OrderPricingSnapshot | null;
  returnReason: string | null;
  notes: string | null;
  createdAt: Date;
  updatedAt: Date;
}

export interface CustomerOrderDetailResponse extends CustomerOrderResponse {
  timeline: Array<{
    id: string;
    status: string;
    note: string | null;
    timestamp: Date;
  }>;
  podPhotoUrl: string | null;
}

interface ResolvedEndpoint {
  contactName: string;
  contactPhone: string;
  address: string;
  latitude: number;
  longitude: number;
}

const CUSTOMER_CANCELLABLE_STATUSES: ReadonlySet<OrderStatus> = new Set([
  OrderStatus.CREATED,
  OrderStatus.CONFIRMED,
]);

@Injectable()
export class CustomerOrdersService {
  constructor(
    @InjectRepository(Order)
    private readonly orderRepo: Repository<Order>,
    @InjectRepository(OrderStatusHistory)
    private readonly historyRepo: Repository<OrderStatusHistory>,
    @InjectRepository(CustomerAddress)
    private readonly addressRepo: Repository<CustomerAddress>,
    @InjectRepository(Stop)
    private readonly stopRepo: Repository<Stop>,
    @InjectRepository(ProofOfDelivery)
    private readonly podRepo: Repository<ProofOfDelivery>,
    private readonly pricingService: PricingService,
    private readonly geocodingService: GeocodingService,
    private readonly s3Service: S3Service,
    private readonly dataSource: DataSource,
    @Optional()
    @Inject(CACHE_MANAGER)
    private readonly cacheManager?: Cache,
  ) {}

  private async invalidateDashboardCache(): Promise<void> {
    if (this.cacheManager) {
      await this.cacheManager.del('dashboard_stats').catch(() => undefined);
    }
  }

  private normalizePhone(raw: string): string {
    const cleaned = raw.replace(/[\s.-]/g, '').trim();
    if (cleaned.startsWith('+84')) {
      return `0${cleaned.slice(3)}`;
    }
    return cleaned;
  }

  private generateOrderCode(): string {
    const now = new Date();
    const yyyy = now.getUTCFullYear();
    const mm = String(now.getUTCMonth() + 1).padStart(2, '0');
    const dd = String(now.getUTCDate()).padStart(2, '0');
    const rand = crypto.randomBytes(3).toString('hex').toUpperCase();
    return `ORD-${yyyy}${mm}${dd}-${rand}`;
  }

  private formatSavedAddress(addr: CustomerAddress): string {
    return [addr.addressLine, addr.ward, addr.district, addr.city]
      .filter((part): part is string => Boolean(part && part.trim()))
      .join(', ');
  }

  private toDepotBrief(depot?: Order['depot']): CustomerOrderDepotBrief | null {
    if (!depot) return null;
    return {
      id: depot.id,
      name: depot.name,
      regionId: depot.regionId,
      address: depot.address,
    };
  }

  private toResponse(order: Order): CustomerOrderResponse {
    const pickupDepotId = order.pickupDepotId ?? null;
    const depotId = order.depotId ?? null;
    const requiresTransfer =
      order.pricingSnapshot?.requiresTransfer !== undefined
        ? Boolean(order.pricingSnapshot.requiresTransfer)
        : Boolean(pickupDepotId && depotId && pickupDepotId !== depotId);

    return {
      id: order.id,
      code: order.code,
      source: order.source,
      status: order.status,
      pickupMethod: order.pickupMethod,
      serviceType: order.serviceType,
      feePayer: order.feePayer,
      pickupDepotId,
      depotId,
      currentDepotId: order.currentDepotId ?? null,
      pickupDepot: this.toDepotBrief(order.pickupDepot),
      deliveryDepot: this.toDepotBrief(order.depot),
      currentDepot: this.toDepotBrief(order.currentDepot),
      routeScope: order.pricingSnapshot?.routeScope ?? null,
      requiresTransfer,
      senderName: order.senderName ?? null,
      senderPhone: order.senderPhone ?? null,
      pickupAddress: order.pickupAddress ?? null,
      pickupLatitude: order.pickupLatitude !== null ? Number(order.pickupLatitude) : null,
      pickupLongitude: order.pickupLongitude !== null ? Number(order.pickupLongitude) : null,
      receiverName: order.receiverName,
      receiverPhone: order.receiverPhone,
      deliveryAddress: order.deliveryAddress,
      deliveryLatitude: Number(order.latitude),
      deliveryLongitude: Number(order.longitude),
      itemName: order.itemName ?? null,
      weightKg: Number(order.weightKg),
      volumeM3: Number(order.volumeM3),
      codAmount: Number(order.codAmount),
      declaredValue: Number(order.declaredValue),
      deliveryFee: Number(order.deliveryFee),
      insuranceFee: Number(order.insuranceFee),
      driverCollectAmount: Number(order.driverCollectAmount),
      codSettlementStatus: order.codSettlementStatus,
      pricingRuleId: order.pricingRuleId ?? null,
      pricingSnapshot: order.pricingSnapshot ?? null,
      returnReason: order.returnReason ?? null,
      notes: order.notes ?? null,
      createdAt: order.createdAt,
      updatedAt: order.updatedAt,
    };
  }

  /**
   * Resolve pickup or delivery address into an immutable snapshot (independent of Address Book afterwards).
   * Enforces ownership when an Address Book ID is supplied, and rejects Geocoding fallback (isGeocoded=false).
   */
  private async resolveEndpoint(
    customerId: string,
    roleLabel: 'lấy hàng' | 'giao hàng',
    opts: {
      addressId?: string;
      contactName?: string;
      contactPhone?: string;
      address?: string;
      latitude?: number;
      longitude?: number;
    },
  ): Promise<ResolvedEndpoint> {
    if (opts.addressId) {
      const savedAddr = await this.addressRepo.findOne({
        where: { id: opts.addressId, customerId, deletedAt: IsNull() },
      });
      if (!savedAddr) {
        throw new NotFoundException(`Không tìm thấy địa chỉ ${roleLabel} trong sổ địa chỉ của bạn`);
      }

      return {
        contactName: opts.contactName?.trim() || savedAddr.contactName,
        contactPhone: this.normalizePhone(opts.contactPhone || savedAddr.contactPhone),
        address: this.formatSavedAddress(savedAddr),
        latitude: Number(savedAddr.latitude),
        longitude: Number(savedAddr.longitude),
      };
    }

    if (!opts.contactName?.trim() || !opts.contactPhone?.trim() || !opts.address?.trim()) {
      throw new BadRequestException(
        `Vui lòng cung cấp đầy đủ tên, số điện thoại và địa chỉ ${roleLabel} (hoặc chọn từ sổ địa chỉ)`,
      );
    }

    const hasLat = opts.latitude !== undefined && opts.latitude !== null;
    const hasLng = opts.longitude !== undefined && opts.longitude !== null;
    if (hasLat !== hasLng) {
      throw new BadRequestException(
        `Vui lòng cung cấp đầy đủ cả vĩ độ và kinh độ cho địa chỉ ${roleLabel}`,
      );
    }

    let latitude: number;
    let longitude: number;

    if (hasLat && hasLng) {
      latitude = Number(opts.latitude);
      longitude = Number(opts.longitude);
      if (
        Number.isNaN(latitude) ||
        Number.isNaN(longitude) ||
        latitude < -90 ||
        latitude > 90 ||
        longitude < -180 ||
        longitude > 180 ||
        (latitude === 0 && longitude === 0)
      ) {
        throw new BadRequestException(`Tọa độ địa chỉ ${roleLabel} không hợp lệ`);
      }
    } else {
      const geo = await this.geocodingService.geocodeAddress(opts.address.trim(), 0, 0);
      if (!geo.isGeocoded) {
        throw new UnprocessableEntityException({
          code: 'GEOCODING_FAILED',
          message: `Không thể xác định tọa độ chính xác cho địa chỉ ${roleLabel}. Vui lòng nhập địa chỉ rõ hơn hoặc ghim vị trí trên bản đồ.`,
        });
      }
      latitude = geo.latitude;
      longitude = geo.longitude;
    }

    return {
      contactName: opts.contactName.trim(),
      contactPhone: this.normalizePhone(opts.contactPhone),
      address: opts.address.trim(),
      latitude,
      longitude,
    };
  }

  /**
   * Estimate shipping fee before creating an order — supports Customer Address Book IDs as well as inline addresses.
   */
  async estimateBeforeOrder(
    customerId: string,
    dto: CreateCustomerOrderDto,
  ): Promise<PricingEstimateResult> {
    const pickup = await this.resolveEndpoint(customerId, 'lấy hàng', {
      addressId: dto.pickupAddressId,
      contactName: dto.senderName,
      contactPhone: dto.senderPhone,
      address: dto.pickupAddress,
      latitude: dto.pickupLatitude,
      longitude: dto.pickupLongitude,
    });

    const delivery = await this.resolveEndpoint(customerId, 'giao hàng', {
      addressId: dto.deliveryAddressId,
      contactName: dto.receiverName,
      contactPhone: dto.receiverPhone,
      address: dto.deliveryAddress,
      latitude: dto.deliveryLatitude,
      longitude: dto.deliveryLongitude,
    });

    return this.pricingService.estimate({
      pickupLatitude: pickup.latitude,
      pickupLongitude: pickup.longitude,
      deliveryLatitude: delivery.latitude,
      deliveryLongitude: delivery.longitude,
      weightKg: dto.weightKg,
      declaredValue: dto.declaredValue ?? 0,
      codAmount: dto.codAmount ?? 0,
      serviceType: dto.serviceType ?? ServiceType.STANDARD,
      feePayer: dto.feePayer ?? FeePayer.SENDER,
    });
  }

  /**
   * Create a new ONLINE shipment order for the authenticated CUSTOMER.
   * Server always computes pricing and snapshots both pricing & addresses inside a transaction.
   */
  async createOrder(
    customerId: string,
    dto: CreateCustomerOrderDto,
  ): Promise<CustomerOrderResponse> {
    const pickup = await this.resolveEndpoint(customerId, 'lấy hàng', {
      addressId: dto.pickupAddressId,
      contactName: dto.senderName,
      contactPhone: dto.senderPhone,
      address: dto.pickupAddress,
      latitude: dto.pickupLatitude,
      longitude: dto.pickupLongitude,
    });

    const delivery = await this.resolveEndpoint(customerId, 'giao hàng', {
      addressId: dto.deliveryAddressId,
      contactName: dto.receiverName,
      contactPhone: dto.receiverPhone,
      address: dto.deliveryAddress,
      latitude: dto.deliveryLatitude,
      longitude: dto.deliveryLongitude,
    });

    const pickupMethod = dto.pickupMethod ?? PickupMethod.DOOR_PICKUP;
    const serviceType = dto.serviceType ?? ServiceType.STANDARD;
    const feePayer = dto.feePayer ?? FeePayer.SENDER;
    const codAmount = Number(dto.codAmount ?? 0);
    const declaredValue = Number(dto.declaredValue ?? 0);
    const weightKg = Number(dto.weightKg);
    const volumeM3 = dto.volumeM3 !== undefined ? Number(dto.volumeM3) : 0.01;
    const trimmedItemName = dto.itemName.trim();

    // Anti-double-click / duplicate-order spam guard (10s sliding window for identical order from same Shop)
    const dupQb =
      typeof this.orderRepo.createQueryBuilder === 'function'
        ? this.orderRepo.createQueryBuilder('o')
        : null;
    if (dupQb && typeof dupQb.where === 'function') {
      const duplicateWindowStart = new Date(Date.now() - 10_000);
      const recentDuplicate = await dupQb
        .where('o.customer_id = :customerId', { customerId })
        .andWhere('o.status != :cancelled', { cancelled: OrderStatus.CANCELLED })
        .andWhere('o.receiver_phone = :receiverPhone', { receiverPhone: delivery.contactPhone })
        .andWhere('o.delivery_address = :deliveryAddress', { deliveryAddress: delivery.address })
        .andWhere('o.item_name = :itemName', { itemName: trimmedItemName })
        .andWhere('o.cod_amount = :codAmount', { codAmount })
        .andWhere('o.created_at >= :since', { since: duplicateWindowStart })
        .orderBy('o.created_at', 'DESC')
        .getOne();

      if (recentDuplicate) {
        throw new ConflictException({
          code: 'DUPLICATE_ORDER_DETECTED',
          existingOrderId: recentDuplicate.id,
          existingOrderCode: recentDuplicate.code,
          message: `Bạn vừa tạo vận đơn giống hệt (${recentDuplicate.code}) trong vài giây trước. Vui lòng kiểm tra danh sách đơn để tránh tạo trùng do bấm đúp.`,
        });
      }
    }

    // Server-side Pricing Engine calculation (same exact logic as POST /api/pricing/estimate)
    const pricing = await this.pricingService.estimate({
      pickupLatitude: pickup.latitude,
      pickupLongitude: pickup.longitude,
      deliveryLatitude: delivery.latitude,
      deliveryLongitude: delivery.longitude,
      weightKg,
      declaredValue,
      codAmount,
      serviceType,
      feePayer,
    });

    const savedOrder = await this.dataSource.transaction(async (manager) => {
      const order = new Order();
      order.id = crypto.randomUUID();
      order.code = this.generateOrderCode();
      order.customerId = customerId;
      order.source = OrderSource.ONLINE;
      order.status = OrderStatus.CREATED;

      // Auto-assign origin Pickup Hub and destination Delivery Hub from nearest Hubs;
      // currentDepotId remains null until physical Hub scan-inbound.
      order.pickupDepotId = pricing.nearestPickupHubId;
      order.depotId = pricing.nearestDeliveryHubId;
      order.currentDepotId = null;
      order.driverId = null;
      order.pickupDriverId = null;
      order.dispatcherId = null;
      order.zoneId = null;

      // Immutable address & coordinate snapshots (decoupled from customer_addresses)
      order.senderName = pickup.contactName;
      order.senderPhone = pickup.contactPhone;
      order.pickupMethod = pickupMethod;
      order.pickupAddress = pickup.address;
      order.pickupLatitude = pickup.latitude;
      order.pickupLongitude = pickup.longitude;

      order.receiverName = delivery.contactName;
      order.receiverPhone = delivery.contactPhone;
      order.deliveryAddress = delivery.address;
      order.latitude = delivery.latitude;
      order.longitude = delivery.longitude;

      // Package & Pricing snapshots
      order.itemName = dto.itemName.trim();
      order.weightKg = weightKg;
      order.volumeM3 = volumeM3;
      order.codAmount = codAmount;
      order.declaredValue = declaredValue;
      order.serviceType = serviceType;
      order.feePayer = feePayer;
      order.deliveryFee = pricing.deliveryFee;
      order.insuranceFee = pricing.insuranceFee;
      order.driverCollectAmount = pricing.driverCollectAmount;
      order.pricingRuleId = pricing.ruleId;
      order.pricingSnapshot = pricing.pricingSnapshot;
      order.codSettlementStatus =
        pricing.driverCollectAmount > 0
          ? CodSettlementStatus.PENDING_COLLECTION
          : CodSettlementStatus.NONE;
      order.shortfallAmount = 0;
      order.driverDebtAmount = 0;
      order.notes = dto.notes?.trim() || null;

      const history = new OrderStatusHistory();
      history.id = crypto.randomUUID();
      history.orderId = order.id;
      history.status = OrderStatus.CREATED;
      history.note = 'Khách hàng tạo vận đơn trực tuyến';

      const persisted = await manager.save(Order, order);
      await manager.save(OrderStatusHistory, history);
      return persisted;
    });

    await this.invalidateDashboardCache();
    return this.toResponse(savedOrder);
  }

  /**
   * List orders strictly belonging to the logged-in CUSTOMER.
   */
  async findAll(customerId: string, query: QueryCustomerOrdersDto) {
    const page = query.page ?? 1;
    const limit = query.limit ?? 20;

    const qb = this.orderRepo
      .createQueryBuilder('order')
      .leftJoinAndSelect('order.pickupDepot', 'pickupDepot')
      .leftJoinAndSelect('order.depot', 'depot')
      .leftJoinAndSelect('order.currentDepot', 'currentDepot')
      .where('order.customer_id = :customerId', { customerId });

    if (query.status) {
      qb.andWhere('order.status = :status', { status: query.status });
    }

    if (query.search) {
      qb.andWhere(
        new Brackets((sqb) => {
          sqb
            .where('order.code LIKE :search', { search: `%${query.search}%` })
            .orWhere('order.receiver_name LIKE :search', { search: `%${query.search}%` })
            .orWhere('order.receiver_phone LIKE :search', { search: `%${query.search}%` })
            .orWhere('order.item_name LIKE :search', { search: `%${query.search}%` });
        }),
      );
    }

    qb.orderBy('order.updatedAt', 'DESC')
      .addOrderBy('order.createdAt', 'DESC')
      .addOrderBy('order.id', 'DESC')
      .skip((page - 1) * limit)
      .take(limit);

    const [orders, total] = await qb.getManyAndCount();

    return {
      data: orders.map((order) => this.toResponse(order)),
      meta: {
        total,
        page,
        limit,
        totalPages: Math.ceil(total / limit),
      },
    };
  }

  /**
   * View single order detail strictly owned by the logged-in CUSTOMER (IDOR-safe).
   */
  async findOne(customerId: string, id: string): Promise<CustomerOrderDetailResponse> {
    const order = await this.orderRepo.findOne({
      where: { id, customerId },
      relations: ['pickupDepot', 'depot', 'currentDepot'],
    });
    if (!order) {
      throw new NotFoundException('Không tìm thấy vận đơn');
    }

    const histories = await this.historyRepo.find({
      where: { orderId: order.id },
      order: { createdAt: 'ASC' },
    });

    const getRank = (h: OrderStatusHistory): number => {
      if (h.status === (OrderStatus.AT_HUB as string) && h.note?.includes('Đã đến')) {
        return 9;
      }
      const statusRank: Record<string, number> = {
        [OrderStatus.CREATED]: 1,
        [OrderStatus.CONFIRMED]: 2,
        [OrderStatus.PICKUP_ASSIGNED]: 3,
        [OrderStatus.PICKING_UP]: 4,
        [OrderStatus.PICKED_UP]: 5,
        [OrderStatus.AT_HUB]: 6,
        [OrderStatus.READY_FOR_TRANSFER]: 7,
        [OrderStatus.IN_TRANSFER]: 8,
        [OrderStatus.NEW]: 10,
        [OrderStatus.ASSIGNED]: 11,
        [OrderStatus.IN_TRANSIT]: 12,
        [OrderStatus.RESCHEDULED]: 13,
        [OrderStatus.DELIVERED]: 14,
        [OrderStatus.FAILED]: 14,
        [OrderStatus.RETURNING]: 15,
        [OrderStatus.RETURNED]: 16,
        [OrderStatus.CANCELLED]: 17,
      };
      return statusRank[h.status] ?? 99;
    };
    histories.sort((a, b) => {
      const secA = Math.floor(new Date(a.createdAt).getTime() / 1000);
      const secB = Math.floor(new Date(b.createdAt).getTime() / 1000);
      if (secA !== secB) return secA - secB;
      const rankDiff = getRank(a) - getRank(b);
      if (rankDiff !== 0) return rankDiff;
      const msDiff = new Date(a.createdAt).getTime() - new Date(b.createdAt).getTime();
      if (msDiff !== 0) return msDiff;
      return a.id.localeCompare(b.id);
    });

    let podPhotoUrl: string | null = null;
    if (order.status === OrderStatus.DELIVERED) {
      const stop = await this.stopRepo.findOne({ where: { orderId: order.id } });
      if (stop) {
        const pod = await this.podRepo.findOne({ where: { stopId: stop.id } });
        if (pod?.photoUrl) {
          podPhotoUrl = await this.s3Service.getPresignedUrl(pod.photoUrl);
        }
      }
    }

    return {
      ...this.toResponse(order),
      timeline: histories.map((h) => ({
        id: h.id,
        status: h.status,
        note: h.note ?? null,
        timestamp: h.createdAt,
      })),
      podPhotoUrl,
    };
  }

  /**
   * Cancel own order (Q5 rule: ONLY allowed in CREATED or CONFIRMED status).
   * Locked with pessimistic_write inside transaction to prevent race with pickup assignment.
   */
  async cancelOrder(
    customerId: string,
    id: string,
    dto: CancelCustomerOrderDto = {},
  ): Promise<CustomerOrderResponse> {
    const saved = await this.dataSource.transaction(async (manager) => {
      const order = await manager
        .getRepository(Order)
        .createQueryBuilder('order')
        .setLock('pessimistic_write')
        .where('order.id = :id', { id })
        .andWhere('order.customer_id = :customerId', { customerId })
        .getOne();

      if (!order) {
        throw new NotFoundException('Không tìm thấy vận đơn');
      }

      if (!CUSTOMER_CANCELLABLE_STATUSES.has(order.status)) {
        throw new ConflictException({
          code: 'ORDER_NOT_CANCELLABLE',
          message: `Không thể hủy đơn hàng ở trạng thái ${order.status}. Khách hàng chỉ có thể tự hủy khi đơn ở trạng thái CREATED hoặc CONFIRMED.`,
        });
      }

      if (typeof manager.findOne === 'function') {
        const [activePickup, activeTransfer] = await Promise.all([
          manager.findOne(PickupTask, { where: { activeOrderId: order.id } }),
          manager.findOne(HubTransferItem, { where: { activeOrderId: order.id } }),
        ]);
        if (activePickup || activeTransfer) {
          throw new ConflictException({
            code: 'ORDER_NOT_CANCELLABLE',
            message: 'Đơn hàng đang được vận hành lấy hàng hoặc trung chuyển, không thể tự hủy.',
          });
        }
      }

      order.status = OrderStatus.CANCELLED;
      order.codSettlementStatus = CodSettlementStatus.NONE;
      order.updatedAt = new Date();

      const history = new OrderStatusHistory();
      history.id = crypto.randomUUID();
      history.orderId = order.id;
      history.status = OrderStatus.CANCELLED;
      history.note = dto.reason?.trim()
        ? `Khách hàng hủy đơn: ${dto.reason.trim()}`
        : 'Khách hàng hủy đơn';

      const persisted = await manager.save(Order, order);
      await manager.save(OrderStatusHistory, history);
      return persisted;
    });

    await this.invalidateDashboardCache();
    return this.toResponse(saved);
  }

  /**
   * Request redelivery for own FAILED order (transitions FAILED -> RESCHEDULED).
   */
  async requestRedelivery(customerId: string, id: string): Promise<CustomerOrderResponse> {
    const saved = await this.dataSource.transaction(async (manager) => {
      const order = await manager
        .getRepository(Order)
        .createQueryBuilder('order')
        .setLock('pessimistic_write')
        .where('order.id = :id', { id })
        .andWhere('order.customer_id = :customerId', { customerId })
        .getOne();

      if (!order) {
        throw new NotFoundException('Không tìm thấy vận đơn');
      }

      if (order.status !== OrderStatus.FAILED) {
        throw new ConflictException({
          code: 'ORDER_NOT_REDELIVERABLE',
          message: `Chỉ có thể yêu cầu giao lại khi đơn ở trạng thái FAILED (hiện tại: ${order.status}).`,
        });
      }

      order.status = OrderStatus.RESCHEDULED;
      order.updatedAt = new Date();

      const history = new OrderStatusHistory();
      history.id = crypto.randomUUID();
      history.orderId = order.id;
      history.status = OrderStatus.RESCHEDULED;
      history.note = 'Khách hàng yêu cầu giao lại';

      const persisted = await manager.save(Order, order);
      await manager.save(OrderStatusHistory, history);
      return persisted;
    });

    await this.invalidateDashboardCache();
    return this.toResponse(saved);
  }
}
