import {
  Injectable,
  NotFoundException,
  BadRequestException,
  ConflictException,
  ForbiddenException,
  UnprocessableEntityException,
  Inject,
  Optional,
} from '@nestjs/common';
import { CACHE_MANAGER } from '@nestjs/cache-manager';
import type { Cache } from 'cache-manager';
import { InjectRepository } from '@nestjs/typeorm';
import { Repository, DataSource, Brackets } from 'typeorm';
import * as xlsx from 'xlsx';
import * as crypto from 'crypto';
import { CodSettlementStatus, Order, OrderSource, OrderStatus } from '../entities/order.entity';
import { Depot } from '../entities/depot.entity';
import { OrderStatusHistory } from '../entities/order-status-history.entity';
import { Stop } from '../entities/stop.entity';
import { Route } from '../entities/route.entity';
import { ProofOfDelivery } from '../entities/proof-of-delivery.entity';
import { PickupTask } from '../entities/pickup-task.entity';
import { CodPayoutItem } from '../entities/cod-payout-item.entity';
import { HubTransferItem } from '../entities/hub-transfer-item.entity';
import { GeocodingService } from '../geocoding/geocoding.service';
import { TrackingGateway } from '../tracking/tracking.gateway';
import { haversineKm } from '../vrp/strategies/haversine-fallback.strategy';
import { UpdateCoordinatesDto } from './dto/update-coordinates.dto';
import { MAX_ORDER_PAGE_LIMIT, QueryOrderDto } from './dto/query-order.dto';
import { CreateOrderDto } from './dto/create-order.dto';
import { UpdateOrderDto } from './dto/update-order.dto';
import { StartReturnDto } from './dto/start-return.dto';
import { CompleteReturnDto } from './dto/complete-return.dto';
import { UserRole } from '../entities/user.entity';
import type { JwtPayload } from '../auth/interfaces/jwt-payload.interface';
import { S3Service } from '../s3/s3.service';
import {
  computeDriverCollectAmount,
  deriveInitialCodSettlementStatus,
} from '../common/utils/cod-accounting.util';

const LOCKED_COD_SETTLEMENT_STATUSES = new Set<CodSettlementStatus>([
  CodSettlementStatus.COLLECTED_BY_DRIVER,
  CodSettlementStatus.SHORTFALL_PENDING_REVIEW,
  CodSettlementStatus.RECONCILED_AT_HUB,
  CodSettlementStatus.RETURN_FEE_PENDING,
  CodSettlementStatus.PAYOUT_PROCESSING,
  CodSettlementStatus.PAID_TO_SENDER,
  CodSettlementStatus.SETTLED_BY_OFFSET,
]);

/** Default Hub coordinates (IUH campus, Gò Vấp) used as geocoding fallback */
const DEFAULT_DEPOT_LAT = 10.8468;
const DEFAULT_DEPOT_LNG = 106.6752;

interface RawOrderWithDriver {
  driverName?: string | null;
  driver_user_full_name?: string | null;
  driverId?: string | null;
  route_driver_id?: string | null;
}

export interface OrderTimelineItem {
  id: string;
  status: string;
  note: string | null;
  createdAt: Date;
}

export interface OrderPickupTaskBrief {
  id: string;
  status: string;
  driverId: string;
  driverName: string | null;
  driverPhone: string | null;
  driverLicensePlate: string | null;
  targetHubId: string;
  targetHubName: string | null;
  pickupPhotoUrl: string | null;
  failureReason: string | null;
  assignedAt: Date | null;
  startedAt: Date | null;
  pickedUpAt: Date | null;
  handedOverAt: Date | null;
  completedAt: Date | null;
}

export type OrderWithDriver = Order & {
  driverName: string | null;
  driverId: string | null;
  driverPhone?: string | null;
  driverLicensePlate?: string | null;
  pickupDriverName?: string | null;
  pickupDriverPhone?: string | null;
  pickupDriverLicensePlate?: string | null;
  zoneName?: string | null;
  timeline?: OrderTimelineItem[];
  pickupTasks?: OrderPickupTaskBrief[];
};

@Injectable()
export class OrdersService {
  constructor(
    @InjectRepository(Order)
    private readonly orderRepo: Repository<Order>,
    @InjectRepository(Depot)
    private readonly depotRepo: Repository<Depot>,
    @InjectRepository(OrderStatusHistory)
    private readonly historyRepo: Repository<OrderStatusHistory>,
    @InjectRepository(Stop)
    private readonly stopRepo: Repository<Stop>,
    @InjectRepository(ProofOfDelivery)
    private readonly podRepo: Repository<ProofOfDelivery>,
    private readonly geocodingService: GeocodingService,
    private readonly dataSource: DataSource,
    private readonly s3Service: S3Service,
    @Optional()
    private readonly trackingGateway?: TrackingGateway,
    @Optional()
    @InjectRepository(PickupTask)
    private readonly pickupTaskRepo?: Repository<PickupTask>,
    @Optional()
    @InjectRepository(CodPayoutItem)
    private readonly payoutItemRepo?: Repository<CodPayoutItem>,
    @Optional()
    @Inject(CACHE_MANAGER)
    private readonly cacheManager?: Cache,
    @Optional()
    @InjectRepository(HubTransferItem)
    private readonly transferItemRepo?: Repository<HubTransferItem>,
  ) {}

  private async invalidateDashboardCache(): Promise<void> {
    if (this.cacheManager) {
      await this.cacheManager.del('dashboard_stats').catch(() => undefined);
    }
  }

  private async assertNoActiveOperationalLocks(
    order: Order,
    options?: { checkLockedCodSettlement?: boolean },
  ): Promise<void> {
    if (
      order.status === OrderStatus.READY_FOR_TRANSFER ||
      order.status === OrderStatus.IN_TRANSFER
    ) {
      throw new ConflictException(
        `Đơn hàng ${order.code} đang ở trạng thái trung chuyển liên kho (${order.status}). Không thể chỉnh sửa, hủy hoặc gán tài xế trực tiếp.`,
      );
    }

    if (this.transferItemRepo && typeof this.transferItemRepo.findOne === 'function') {
      const activeTransfer = await this.transferItemRepo.findOne({
        where: { activeOrderId: order.id },
      });
      if (activeTransfer) {
        throw new ConflictException(
          `Đơn hàng ${order.code} đang nằm trong chuyến trung chuyển liên kho hoạt động. Vui lòng thao tác qua luồng Trung chuyển Hub.`,
        );
      }
    }

    if (this.pickupTaskRepo && typeof this.pickupTaskRepo.findOne === 'function') {
      const activePickup = await this.pickupTaskRepo.findOne({
        where: { activeOrderId: order.id },
      });
      if (activePickup) {
        throw new ConflictException(
          `Đơn hàng ${order.code} đang có nhiệm vụ lấy hàng hoạt động (${activePickup.status}). Vui lòng thao tác qua luồng Lấy hàng / Hub thay vì sửa trực tiếp.`,
        );
      }
    }

    if (this.payoutItemRepo && typeof this.payoutItemRepo.findOne === 'function') {
      const activePayoutItem = await this.payoutItemRepo.findOne({
        where: { activeOrderId: order.id },
      });
      if (activePayoutItem) {
        throw new ConflictException(
          `Đơn hàng ${order.code} đã nằm trong phiên đối soát chi trả COD đang hoạt động. Không thể sửa hoặc đổi trạng thái.`,
        );
      }
    }

    if (
      options?.checkLockedCodSettlement &&
      order.codSettlementStatus &&
      LOCKED_COD_SETTLEMENT_STATUSES.has(order.codSettlementStatus)
    ) {
      throw new ConflictException(
        `Không thể chỉnh sửa tiền COD/phí của đơn hàng ${order.code} vì đã ở trạng thái đối soát ${order.codSettlementStatus}.`,
      );
    }
  }

  /** Returns all orders based on query filters */
  async findAll(
    query: QueryOrderDto,
  ): Promise<{ data: OrderWithDriver[]; total: number; page: number; limit: number }> {
    const { status, zoneId, hubId, regionId, search } = query;
    const page = Math.max(1, Number(query.page) || 1);
    const limit = Math.min(MAX_ORDER_PAGE_LIMIT, Math.max(1, Number(query.limit) || 50));
    const qb = this.orderRepo
      .createQueryBuilder('order')
      .leftJoinAndSelect('order.depot', 'depot')
      .leftJoinAndSelect('order.pickupDepot', 'pickupDepot')
      .leftJoinAndSelect('order.currentDepot', 'currentDepot')
      .leftJoin('stops', 'stop', 'stop.order_id = order.id')
      .leftJoin('routes', 'route', 'route.id = stop.route_id')
      .leftJoin('users', 'driver_user', 'driver_user.id = route.driver_id')
      .addSelect('driver_user.full_name', 'driverName')
      .addSelect('route.driver_id', 'driverId');

    if (status) {
      if (Array.isArray(status)) {
        qb.andWhere('order.status IN (:...status)', { status });
      } else {
        qb.andWhere('order.status = :status', { status });
      }
    }

    if (hubId) {
      qb.andWhere('order.depot_id = :hubId', { hubId });
    }

    if (regionId) {
      qb.andWhere('depot.region_id = :regionId', { regionId });
    }

    if (zoneId) {
      qb.andWhere('order.zone_id = :zoneId', { zoneId });
    }

    if (search) {
      qb.andWhere(
        new Brackets((sqb) => {
          sqb
            .where('order.code LIKE :search', { search: `%${search}%` })
            .orWhere('order.receiver_name LIKE :search', { search: `%${search}%` })
            .orWhere('order.receiver_phone LIKE :search', { search: `%${search}%` });
        }),
      );
    }

    qb.orderBy('order.updatedAt', 'DESC')
      .addOrderBy('order.createdAt', 'DESC')
      .addOrderBy('order.id', 'DESC');
    qb.skip((page - 1) * limit);
    qb.take(limit);

    const [rawAndEntities, total] = await Promise.all([qb.getRawAndEntities(), qb.getCount()]);

    const { entities, raw } = rawAndEntities;
    const rawTyped = raw as RawOrderWithDriver[];
    const data: OrderWithDriver[] = entities.map((entity, index) => {
      const rawItem = rawTyped[index];
      const driverName: string | null =
        rawItem?.driverName ?? rawItem?.driver_user_full_name ?? null;
      const driverId: string | null = rawItem?.driverId ?? rawItem?.route_driver_id ?? null;
      return Object.assign(new Order(), entity, {
        driverName,
        driverId,
      });
    });
    return { data, total, page, limit };
  }

  /** Returns orders with status NEW or RESCHEDULED physically located at hubId (or regionId) */
  async findPool(hubId?: string, regionId?: string): Promise<Order[]> {
    const qb = this.orderRepo
      .createQueryBuilder('order')
      .leftJoinAndSelect('order.depot', 'depot')
      .leftJoinAndSelect('order.currentDepot', 'currentDepot')
      .where('order.status IN (:...poolStatuses)', {
        poolStatuses: [OrderStatus.NEW, OrderStatus.RESCHEDULED],
      });

    if (hubId) {
      qb.andWhere('COALESCE(order.current_depot_id, order.depot_id) = :hubId', { hubId });
    } else if (regionId) {
      qb.andWhere('COALESCE(currentDepot.region_id, depot.region_id) = :regionId', { regionId });
    }

    qb.orderBy('order.updatedAt', 'DESC')
      .addOrderBy('order.createdAt', 'DESC')
      .addOrderBy('order.id', 'DESC');
    return qb.getMany();
  }

  /** Returns order counts grouped by status */
  async getStatusCounts(hubId?: string, regionId?: string): Promise<Record<string, number>> {
    const qb = this.orderRepo
      .createQueryBuilder('order')
      .leftJoin('order.depot', 'depot')
      .select('order.status', 'status')
      .addSelect('COUNT(order.id)', 'count');

    if (hubId) {
      qb.andWhere('order.depot_id = :hubId', { hubId });
    } else if (regionId) {
      qb.andWhere('depot.region_id = :regionId', { regionId });
    }

    qb.groupBy('order.status');
    const raw = await qb.getRawMany<{ status: string; count: string | number }>();
    const counts: Record<string, number> = {};
    let total = 0;
    for (const item of raw) {
      const cnt = Number(item.count) || 0;
      counts[item.status] = cnt;
      total += cnt;
    }
    counts['ALL'] = total;
    return counts;
  }

  /** Returns a single order by ID with full 3PL details, timeline, pickup tasks, and driver/zone info */
  async findById(id: string): Promise<OrderWithDriver> {
    const qb = this.orderRepo
      .createQueryBuilder('order')
      .leftJoinAndSelect('order.depot', 'depot')
      .leftJoinAndSelect('order.pickupDepot', 'pickupDepot')
      .leftJoinAndSelect('order.currentDepot', 'currentDepot')
      .leftJoinAndSelect('order.customer', 'customer')
      .leftJoin('stops', 'stop', 'stop.order_id = order.id')
      .leftJoin('routes', 'route', 'route.id = stop.route_id')
      .leftJoin(
        'users',
        'driver_user',
        'driver_user.id = COALESCE(route.driver_id, order.driver_id)',
      )
      .leftJoin('drivers', 'delivery_driver', 'delivery_driver.user_id = driver_user.id')
      .leftJoin('users', 'pickup_driver_user', 'pickup_driver_user.id = order.pickup_driver_id')
      .leftJoin(
        'drivers',
        'pickup_driver_tbl',
        'pickup_driver_tbl.user_id = order.pickup_driver_id',
      )
      .leftJoin('zones', 'zone_tbl', 'zone_tbl.id = order.zone_id')
      .addSelect('driver_user.full_name', 'driverName')
      .addSelect('driver_user.phone', 'driverPhone')
      .addSelect('delivery_driver.license_plate', 'driverLicensePlate')
      .addSelect('COALESCE(route.driver_id, order.driver_id)', 'driverId')
      .addSelect('pickup_driver_user.full_name', 'pickupDriverName')
      .addSelect('pickup_driver_user.phone', 'pickupDriverPhone')
      .addSelect('pickup_driver_tbl.license_plate', 'pickupDriverLicensePlate')
      .addSelect('zone_tbl.name', 'zoneName')
      .where('order.id = :id', { id });

    const { entities, raw } = await qb.getRawAndEntities();
    if (!entities.length) {
      throw new NotFoundException(`Không tìm thấy đơn hàng với ID: ${id}`);
    }
    const order = entities[0];
    const rawItem = (
      raw as Array<
        RawOrderWithDriver & {
          driverPhone?: string | null;
          driverLicensePlate?: string | null;
          pickupDriverName?: string | null;
          pickupDriverPhone?: string | null;
          pickupDriverLicensePlate?: string | null;
          zoneName?: string | null;
        }
      >
    )[0];

    const driverName: string | null = rawItem?.driverName ?? rawItem?.driver_user_full_name ?? null;
    const driverId: string | null =
      rawItem?.driverId ?? rawItem?.route_driver_id ?? order.driverId ?? null;

    // Fetch chronological status timeline
    const historyRows = await this.historyRepo.find({
      where: { orderId: id },
      order: { createdAt: 'ASC' },
    });
    const timeline: OrderTimelineItem[] = historyRows.map((h) => ({
      id: h.id,
      status: h.status,
      note: h.note,
      createdAt: h.createdAt,
    }));

    // Fetch pickup task history (with resolved photo URL if present)
    let pickupTasks: OrderPickupTaskBrief[] = [];
    if (this.pickupTaskRepo) {
      const taskRows = await this.pickupTaskRepo
        .createQueryBuilder('task')
        .leftJoinAndSelect('task.targetHub', 'targetHub')
        .leftJoin('users', 'du', 'du.id = task.driver_id')
        .leftJoin('drivers', 'd', 'd.user_id = task.driver_id')
        .addSelect('du.full_name', 'taskDriverName')
        .addSelect('du.phone', 'taskDriverPhone')
        .addSelect('d.license_plate', 'taskDriverPlate')
        .where('task.order_id = :orderId', { orderId: id })
        .orderBy('task.created_at', 'DESC')
        .getRawAndEntities();

      pickupTasks = await Promise.all(
        taskRows.entities.map(async (t, idx) => {
          const r = taskRows.raw[idx] as {
            taskDriverName?: string | null;
            taskDriverPhone?: string | null;
            taskDriverPlate?: string | null;
          };
          let photoUrl: string | null = t.pickupPhotoUrl ?? null;
          if (photoUrl && !/^https?:\/\//i.test(photoUrl)) {
            try {
              photoUrl = await this.s3Service.getPresignedUrl(photoUrl);
            } catch {
              // Keep stored key if presign fails
            }
          }
          return {
            id: t.id,
            status: t.status,
            driverId: t.driverId,
            driverName: r?.taskDriverName ?? null,
            driverPhone: r?.taskDriverPhone ?? null,
            driverLicensePlate: r?.taskDriverPlate ?? null,
            targetHubId: t.targetHubId,
            targetHubName: t.targetHub?.name ?? null,
            pickupPhotoUrl: photoUrl,
            failureReason: t.failureReason ?? null,
            assignedAt: t.assignedAt ?? null,
            startedAt: t.startedAt ?? null,
            pickedUpAt: t.pickedUpAt ?? null,
            handedOverAt: t.handedOverAt ?? null,
            completedAt: t.completedAt ?? null,
          };
        }),
      );
    }

    return Object.assign(new Order(), order, {
      driverName,
      driverId,
      driverPhone: rawItem?.driverPhone ?? null,
      driverLicensePlate: rawItem?.driverLicensePlate ?? null,
      pickupDriverName: rawItem?.pickupDriverName ?? pickupTasks[0]?.driverName ?? null,
      pickupDriverPhone: rawItem?.pickupDriverPhone ?? pickupTasks[0]?.driverPhone ?? null,
      pickupDriverLicensePlate:
        rawItem?.pickupDriverLicensePlate ?? pickupTasks[0]?.driverLicensePlate ?? null,
      zoneName: rawItem?.zoneName ?? null,
      timeline,
      pickupTasks,
    });
  }

  /** Returns active orders assigned to a driver through today's routes and stops */
  async findOrdersByDriver(driverId: string): Promise<Order[]> {
    return this.orderRepo
      .createQueryBuilder('order')
      .innerJoin('stops', 'stop', 'stop.order_id = order.id')
      .innerJoin('routes', 'route', 'route.id = stop.route_id')
      .where('route.driver_id = :driverId', { driverId })
      .andWhere('route.status IN (:...routeStatuses)', {
        routeStatuses: ['ASSIGNED', 'PLANNED', 'IN_PROGRESS', 'CONFIRMED'],
      })
      .orderBy('stop.sequence_no', 'ASC')
      .getMany();
  }

  /** Creates a single new order */
  async create(dto: CreateOrderDto): Promise<Order> {
    const order = new Order();
    order.id = crypto.randomUUID();
    order.code = this.generateOrderCode();
    order.receiverName = dto.receiverName;
    order.receiverPhone = dto.receiverPhone;
    order.deliveryAddress = dto.deliveryAddress;
    order.weightKg = dto.weightKg && Number(dto.weightKg) > 0 ? Number(dto.weightKg) : 1.0;
    order.volumeM3 = dto.volumeM3 && Number(dto.volumeM3) > 0 ? Number(dto.volumeM3) : 0.01;
    order.codAmount = dto.codAmount ?? 0;
    order.driverCollectAmount = order.codAmount;
    order.codSettlementStatus =
      order.codAmount > 0 ? CodSettlementStatus.PENDING_COLLECTION : CodSettlementStatus.NONE;
    order.senderName = dto.senderName ?? null;
    order.senderPhone = dto.senderPhone ?? null;
    order.deliveryFee = dto.deliveryFee ?? 25000;
    order.notes = dto.notes ?? null;
    order.zoneId = dto.zoneId ?? null;
    order.depotId = dto.depotId ?? null;
    order.source = OrderSource.ADMIN;
    order.status = OrderStatus.NEW;

    let lat = dto.latitude;
    let lng = dto.longitude;

    if (!lat || !lng || lat === 0 || lng === 0) {
      const geo = await this.geocodingService.geocodeAddress(order.deliveryAddress, 0, 0);
      if (!geo.isGeocoded) {
        throw new UnprocessableEntityException({
          code: 'GEOCODING_FAILED',
          message:
            'Không thể xác định tọa độ chính xác cho địa chỉ giao hàng. Vui lòng nhập địa chỉ rõ hơn (kèm Quận/Huyện, Tỉnh/Thành phố) hoặc ghim trực tiếp vị trí trên bản đồ.',
        });
      }
      lat = geo.latitude;
      lng = geo.longitude;
    }

    order.latitude = lat;
    order.longitude = lng;

    // Auto-resolve nearest delivery Hub if depotId was not provided
    if (!order.depotId) {
      const allDepots =
        typeof this.depotRepo.find === 'function' ? await this.depotRepo.find() : [];
      if (allDepots.length > 0) {
        let bestDepot = allDepots[0];
        let bestDist = haversineKm(
          lat,
          lng,
          Number(bestDepot.latitude),
          Number(bestDepot.longitude),
        );
        for (let i = 1; i < allDepots.length; i++) {
          const d = allDepots[i];
          const dist = haversineKm(lat, lng, Number(d.latitude), Number(d.longitude));
          if (dist < bestDist) {
            bestDist = dist;
            bestDepot = d;
          }
        }
        order.depotId = bestDepot.id;
      }
    }
    order.pickupDepotId = order.pickupDepotId ?? order.depotId;
    order.currentDepotId = order.depotId;

    const history = new OrderStatusHistory();
    history.id = crypto.randomUUID();
    history.orderId = order.id;
    history.status = order.status;
    history.note = 'Tạo đơn hàng thủ công';

    await this.dataSource.transaction(async (manager) => {
      await manager.save(Order, order);
      await manager.save(OrderStatusHistory, history);
    });

    await this.invalidateDashboardCache();

    return order;
  }

  /**
   * PATCH /orders/:id/coordinates
   * Updates the delivery coordinates.
   * Forbidden if the order is already DELIVERED.
   */
  async updateCoordinates(id: string, dto: UpdateCoordinatesDto): Promise<Order> {
    const order = await this.findById(id);

    if (
      order.status === OrderStatus.DELIVERED ||
      order.status === OrderStatus.CANCELLED ||
      order.status === OrderStatus.RETURNED
    ) {
      throw new BadRequestException(
        `Không thể thay đổi tọa độ của đơn hàng ở trạng thái ${order.status}.`,
      );
    }

    await this.assertNoActiveOperationalLocks(order);

    order.latitude = dto.latitude;
    order.longitude = dto.longitude;
    order.updatedAt = new Date();

    return this.orderRepo.save(order);
  }

  /**
   * Updates general order details (receiver, address, COD, weight, notes).
   * Forbidden if the order is already DELIVERED, CANCELLED, RETURNING, RETURNED,
   * or locked by an active pickup task / COD payout.
   */
  async update(id: string, dto: UpdateOrderDto): Promise<Order> {
    const order = await this.findById(id);

    if (
      order.status === OrderStatus.DELIVERED ||
      order.status === OrderStatus.CANCELLED ||
      order.status === OrderStatus.RETURNING ||
      order.status === OrderStatus.RETURNED
    ) {
      throw new BadRequestException(`Không thể chỉnh sửa đơn hàng ở trạng thái ${order.status}.`);
    }

    const isCodOrFeeChange = dto.codAmount !== undefined || dto.deliveryFee !== undefined;
    await this.assertNoActiveOperationalLocks(order, {
      checkLockedCodSettlement: isCodOrFeeChange,
    });

    if (dto.receiverName !== undefined) order.receiverName = dto.receiverName;
    if (dto.receiverPhone !== undefined) order.receiverPhone = dto.receiverPhone;
    if (dto.deliveryAddress !== undefined) order.deliveryAddress = dto.deliveryAddress;
    if (dto.latitude !== undefined) order.latitude = dto.latitude;
    if (dto.longitude !== undefined) order.longitude = dto.longitude;
    if (dto.weightKg !== undefined) order.weightKg = dto.weightKg;
    if (dto.volumeM3 !== undefined) order.volumeM3 = dto.volumeM3;
    if (dto.codAmount !== undefined) order.codAmount = dto.codAmount;
    if (dto.deliveryFee !== undefined) order.deliveryFee = dto.deliveryFee;
    if (isCodOrFeeChange) {
      order.driverCollectAmount = computeDriverCollectAmount(order);
      order.codSettlementStatus = deriveInitialCodSettlementStatus(order.driverCollectAmount);
    }
    if (dto.senderName !== undefined) order.senderName = dto.senderName;
    if (dto.senderPhone !== undefined) order.senderPhone = dto.senderPhone;
    if (dto.notes !== undefined) order.notes = dto.notes;
    if (dto.zoneId !== undefined) order.zoneId = dto.zoneId;
    if (dto.depotId !== undefined) order.depotId = dto.depotId;

    order.updatedAt = new Date();
    const saved = await this.orderRepo.save(order);
    await this.invalidateDashboardCache();
    return saved;
  }

  /**
   * PATCH /orders/:id/status
   * Updates an order's status and records status transition in history.
   * If transitioning to ASSIGNED, emits real-time WebSocket notification to the driver.
   */
  async updateStatus(
    id: string,
    status: OrderStatus,
    note?: string,
    driverId?: string,
  ): Promise<Order> {
    const order = await this.findById(id);

    if (order.status === status) {
      return order;
    }

    // Guard invalid order state transitions
    if (
      order.status === OrderStatus.DELIVERED ||
      order.status === OrderStatus.CANCELLED ||
      order.status === OrderStatus.RETURNED
    ) {
      throw new BadRequestException(
        `Không thể thay đổi trạng thái của đơn hàng đã ở trạng thái kết thúc (${order.status}).`,
      );
    }

    await this.assertNoActiveOperationalLocks(order, { checkLockedCodSettlement: true });

    if (status === OrderStatus.RETURNING || status === OrderStatus.RETURNED) {
      throw new BadRequestException(
        'Vui lòng sử dụng luồng hoàn hàng chuyên biệt (/orders/:id/return/start và /orders/:id/return/complete) để ghi nhận lý do hoàn và hạch toán phí hoàn hàng.',
      );
    }

    if (status === OrderStatus.READY_FOR_TRANSFER || status === OrderStatus.IN_TRANSFER) {
      throw new ConflictException(
        'Vui lòng thao tác chuyển trạng thái trung chuyển liên kho thông qua luồng Hub / Trung chuyển (/hub/sort-ready và /transfers).',
      );
    }

    if (order.status === OrderStatus.NEW && status === OrderStatus.DELIVERED) {
      throw new BadRequestException(
        'Không thể chuyển trực tiếp đơn hàng từ NEW sang DELIVERED khi chưa phân công và giao hàng.',
      );
    }

    order.status = status;
    order.updatedAt = new Date();

    const history = new OrderStatusHistory();
    history.id = crypto.randomUUID();
    history.orderId = order.id;
    history.status = status;
    history.note = note || `Cập nhật trạng thái sang ${status}`;

    await this.dataSource.transaction(async (manager) => {
      await manager.save(Order, order);
      await manager.save(OrderStatusHistory, history);
    });

    await this.invalidateDashboardCache();

    if (status === OrderStatus.ASSIGNED && this.trackingGateway) {
      let targetDriverId = driverId;
      if (!targetDriverId) {
        try {
          const stop = await this.stopRepo.findOne({ where: { orderId: order.id } });
          if (stop?.routeId) {
            const route = await this.dataSource.getRepository(Route).findOne({
              where: { id: stop.routeId },
            });
            if (route?.driverId) {
              targetDriverId = route.driverId;
            }
          }
        } catch {
          // ignore query error in test/mock environment
        }
      }

      if (targetDriverId) {
        this.trackingGateway.notifyDriverNewAssignment(targetDriverId, {
          message: 'Bạn có đơn hàng mới!',
          orderId: order.id,
          orderCode: order.code,
          status: OrderStatus.ASSIGNED,
          assignedAt: new Date().toISOString(),
        });
      }
    }

    return order;
  }

  /**
   * POST /orders/:id/return/start
   * Dedicated return-flow transition: FAILED -> RETURNING (records returnReason + history).
   */
  async startReturn(id: string, dto: StartReturnDto, user?: JwtPayload): Promise<Order> {
    const cleanReason = dto.returnReason?.trim();
    if (!cleanReason) {
      throw new BadRequestException('Vui lòng nhập lý do hoàn hàng (returnReason).');
    }

    const savedOrder = await this.dataSource.transaction(async (manager) => {
      const order = await manager.findOne(Order, {
        where: { id },
        lock: { mode: 'pessimistic_write' },
      });
      if (!order) {
        throw new NotFoundException(`Order with ID "${id}" not found`);
      }

      if (order.status !== OrderStatus.FAILED && order.status !== OrderStatus.RESCHEDULED) {
        throw new ConflictException(
          `Chỉ có thể bắt đầu hoàn hàng khi đơn đang ở trạng thái FAILED hoặc RESCHEDULED (hiện tại: ${order.status}).`,
        );
      }

      const activePickup = await manager.findOne(PickupTask, {
        where: { activeOrderId: order.id },
      });
      if (activePickup) {
        throw new ConflictException(
          `Đơn hàng ${order.code} đang có nhiệm vụ lấy hàng hoạt động (${activePickup.status}).`,
        );
      }

      const activeTransfer = await manager.findOne(HubTransferItem, {
        where: { activeOrderId: order.id },
      });
      if (activeTransfer) {
        throw new ConflictException(
          `Đơn hàng ${order.code} đang nằm trong chuyến trung chuyển liên kho hoạt động.`,
        );
      }

      const activePayout = await manager.findOne(CodPayoutItem, {
        where: { activeOrderId: order.id },
      });
      if (activePayout) {
        throw new ConflictException(
          `Đơn hàng ${order.code} đang gắn với phiên chi trả COD hoạt động.`,
        );
      }

      const now = new Date();
      order.status = OrderStatus.RETURNING;
      order.returnReason = cleanReason;
      order.codSettlementStatus = CodSettlementStatus.NONE;
      if (user?.sub) {
        order.dispatcherId = user.sub;
      }
      order.updatedAt = now;

      await manager.save(Order, order);

      const history = new OrderStatusHistory();
      history.id = crypto.randomUUID();
      history.orderId = order.id;
      history.status = OrderStatus.RETURNING;
      history.note = `Bắt đầu hoàn hàng về Shop. Lý do: ${cleanReason}`;
      history.createdAt = now;
      await manager.save(OrderStatusHistory, history);

      return order;
    });

    await this.invalidateDashboardCache();
    return savedOrder;
  }

  /**
   * POST /orders/:id/return/complete
   * Dedicated return-flow transition: RETURNING -> RETURNED.
   * Atomically sets codSettlementStatus = RETURN_FEE_PENDING (for Shop orders) so CodPayoutsService
   * includes the return-fee deduction in the next settlement batch.
   */
  async completeReturn(id: string, dto: CompleteReturnDto, user?: JwtPayload): Promise<Order> {
    const savedOrder = await this.dataSource.transaction(async (manager) => {
      const order = await manager.findOne(Order, {
        where: { id },
        lock: { mode: 'pessimistic_write' },
      });
      if (!order) {
        throw new NotFoundException(`Order with ID "${id}" not found`);
      }

      if (order.status !== OrderStatus.RETURNING) {
        throw new ConflictException(
          `Chỉ có thể xác nhận hoàn hàng khi đơn đang ở trạng thái RETURNING (hiện tại: ${order.status}).`,
        );
      }

      const activeTransfer = await manager.findOne(HubTransferItem, {
        where: { activeOrderId: order.id },
      });
      if (activeTransfer) {
        throw new ConflictException(
          `Đơn hàng ${order.code} đang trong chuyến trung chuyển hoàn về kho nguồn, không thể xác nhận đã hoàn về Shop.`,
        );
      }

      // Inter-province / cross-hub return guard: physical currentDepotId MUST equal pickupDepotId
      const physicalDepotId = order.currentDepotId ?? order.depotId;
      if (order.pickupDepotId && physicalDepotId && physicalDepotId !== order.pickupDepotId) {
        const originDepot = await manager.findOne(Depot, {
          where: { id: order.pickupDepotId },
        });
        const originHubLabel = originDepot?.name ?? order.pickupDepotId;
        throw new ConflictException(
          `Đơn hàng chưa trung chuyển về kho nguồn ${originHubLabel}, không thể xác nhận đã hoàn về Shop`,
        );
      }

      const activePayout = await manager.findOne(CodPayoutItem, {
        where: { activeOrderId: order.id },
      });
      if (activePayout) {
        throw new ConflictException(
          `Đơn hàng ${order.code} đang gắn với phiên chi trả COD hoạt động.`,
        );
      }

      const now = new Date();
      order.status = OrderStatus.RETURNED;
      order.codSettlementStatus = order.customerId
        ? CodSettlementStatus.RETURN_FEE_PENDING
        : CodSettlementStatus.NONE;
      order.settledShopCodAmount = 0;
      order.platformFeeCollected = 0;
      if (user?.sub) {
        order.dispatcherId = user.sub;
      }
      order.updatedAt = now;

      await manager.save(Order, order);

      const extraNote = dto.note?.trim();
      const reasonPart = order.returnReason ? ` (Lý do: ${order.returnReason})` : '';
      const history = new OrderStatusHistory();
      history.id = crypto.randomUUID();
      history.orderId = order.id;
      history.status = OrderStatus.RETURNED;
      history.note = extraNote
        ? `Đã hoàn hàng thành công về Shop${reasonPart}. Ghi chú: ${extraNote}`
        : `Đã hoàn hàng thành công về Shop${reasonPart}`;
      history.createdAt = now;
      await manager.save(OrderStatusHistory, history);

      return order;
    });

    await this.invalidateDashboardCache();
    return savedOrder;
  }

  /**
   * Assigns an order directly to a driver, updates status to ASSIGNED,
   * and notifies the driver in real-time via WebSocket.
   */
  async assignDriver(orderId: string, driverId: string, note?: string): Promise<Order> {
    const order = await this.findById(orderId);

    if (
      order.status === OrderStatus.DELIVERED ||
      order.status === OrderStatus.CANCELLED ||
      order.status === OrderStatus.RETURNING ||
      order.status === OrderStatus.RETURNED ||
      order.status === OrderStatus.READY_FOR_TRANSFER ||
      order.status === OrderStatus.IN_TRANSFER ||
      order.status === OrderStatus.CREATED ||
      order.status === OrderStatus.CONFIRMED ||
      order.status === OrderStatus.PICKUP_ASSIGNED ||
      order.status === OrderStatus.PICKING_UP ||
      order.status === OrderStatus.PICKED_UP ||
      order.status === OrderStatus.AT_HUB
    ) {
      throw new ConflictException(
        `Không thể phân công tài xế giao hàng cho đơn ở trạng thái ${order.status}.`,
      );
    }

    await this.assertNoActiveOperationalLocks(order, { checkLockedCodSettlement: true });

    order.status = OrderStatus.ASSIGNED;
    order.updatedAt = new Date();

    const history = new OrderStatusHistory();
    history.id = crypto.randomUUID();
    history.orderId = order.id;
    history.status = OrderStatus.ASSIGNED;
    history.note = note || `Đơn hàng được phân công cho tài xế ${driverId}`;

    await this.dataSource.transaction(async (manager) => {
      await manager.save(Order, order);
      await manager.save(OrderStatusHistory, history);
    });

    await this.invalidateDashboardCache();

    if (this.trackingGateway) {
      this.trackingGateway.notifyDriverNewAssignment(driverId, {
        message: 'Bạn có đơn hàng mới!',
        orderId: order.id,
        orderCode: order.code,
        status: OrderStatus.ASSIGNED,
        assignedAt: new Date().toISOString(),
      });
    }

    return order;
  }

  /**
   * Geocode an order's address if lat/lng is missing or zero.
   * Uses the first depot's coordinates as fallback.
   */
  async geocodeOrderIfNeeded(order: Order): Promise<Order> {
    const needsGeocoding =
      !order.latitude ||
      !order.longitude ||
      Number(order.latitude) === 0 ||
      Number(order.longitude) === 0;

    if (!needsGeocoding) return order;

    // Fetch depot fallback
    const depot = await this.depotRepo.findOne({
      where: order.depotId ? { id: order.depotId } : {},
    });
    const fallbackLat = depot ? Number(depot.latitude) : DEFAULT_DEPOT_LAT;
    const fallbackLng = depot ? Number(depot.longitude) : DEFAULT_DEPOT_LNG;

    const result = await this.geocodingService.geocodeAddress(
      order.deliveryAddress,
      fallbackLat,
      fallbackLng,
    );

    order.latitude = result.latitude;
    order.longitude = result.longitude;
    order.updatedAt = new Date();

    return this.orderRepo.save(order);
  }

  /**
   * Helper to generate unique order code: ORD-YYYYMMDD-XXXX
   */
  private generateOrderCode(): string {
    const dateStr = new Date().toISOString().split('T')[0].replace(/-/g, '');
    const randomSuffix = crypto.randomBytes(3).toString('hex').toUpperCase();
    return `ORD-${dateStr}-${randomSuffix}`;
  }

  /**
   * Bulk import orders via Excel
   */
  async importExcel(file: Express.Multer.File) {
    if (!file) {
      throw new BadRequestException('Vui lòng chọn file Excel.');
    }

    const workbook = xlsx.read(file.buffer, { type: 'buffer' });
    const sheetName = workbook.SheetNames[0];
    const worksheet = workbook.Sheets[sheetName];
    interface ImportRow {
      receiver_name?: string;
      receiver_phone?: string | number;
      delivery_address?: string;
      weight_kg?: string | number;
      volume_m3?: string | number;
      cod_amount?: string | number;
      zone_id?: string;
      latitude?: string | number;
      longitude?: string | number;
    }
    const rows = xlsx.utils.sheet_to_json<ImportRow>(worksheet);

    const allDepots = typeof this.depotRepo.find === 'function' ? await this.depotRepo.find() : [];

    const validRows: { order: Order; history: OrderStatusHistory }[] = [];
    let failedCount = 0;
    const errors: string[] = [];

    for (let i = 0; i < rows.length; i++) {
      const row = rows[i];
      const rowIndex = i + 2; // Assuming header is row 1

      try {
        if (
          !row.receiver_name ||
          !row.receiver_phone ||
          !row.delivery_address ||
          !row.weight_kg ||
          !row.volume_m3
        ) {
          throw new Error(
            `Dòng ${rowIndex}: Thiếu thông tin bắt buộc (tên, sđt, địa chỉ, khối lượng, thể tích)`,
          );
        }

        const phoneStr = String(row.receiver_phone);
        if (!/^[0-9]{10,11}$/.test(phoneStr)) {
          throw new Error(`Dòng ${rowIndex}: Số điện thoại không hợp lệ (${phoneStr})`);
        }

        const order = new Order();
        order.id = crypto.randomUUID();
        order.code = this.generateOrderCode();
        order.receiverName = String(row.receiver_name);
        order.receiverPhone = phoneStr;
        order.deliveryAddress = String(row.delivery_address);
        order.weightKg = Number(row.weight_kg);
        order.volumeM3 = Number(row.volume_m3);
        order.codAmount = row.cod_amount ? Number(row.cod_amount) : 0;
        order.driverCollectAmount = order.codAmount;
        order.codSettlementStatus =
          order.codAmount > 0 ? CodSettlementStatus.PENDING_COLLECTION : CodSettlementStatus.NONE;
        order.zoneId = row.zone_id ? String(row.zone_id) : null;
        order.source = OrderSource.EXCEL;
        order.status = OrderStatus.NEW;

        let lat = Number(row.latitude);
        let lng = Number(row.longitude);

        if (!lat || !lng || lat === 0 || lng === 0) {
          const geo = await this.geocodingService.geocodeAddress(order.deliveryAddress, 0, 0);
          if (!geo.isGeocoded) {
            throw new Error(
              `Dòng ${rowIndex}: Không thể xác định tọa độ cho địa chỉ "${order.deliveryAddress}"`,
            );
          }
          lat = geo.latitude;
          lng = geo.longitude;
        }

        order.latitude = lat;
        order.longitude = lng;

        // Auto-assign nearest Hub across all nationwide depots so Excel orders enter VRP immediately
        if (allDepots.length > 0) {
          let bestDepot = allDepots[0];
          let bestDist = haversineKm(
            lat,
            lng,
            Number(bestDepot.latitude),
            Number(bestDepot.longitude),
          );
          for (let dIdx = 1; dIdx < allDepots.length; dIdx++) {
            const candidate = allDepots[dIdx];
            const dist = haversineKm(
              lat,
              lng,
              Number(candidate.latitude),
              Number(candidate.longitude),
            );
            if (dist < bestDist) {
              bestDist = dist;
              bestDepot = candidate;
            }
          }
          order.depotId = bestDepot.id;
          order.pickupDepotId = bestDepot.id;
          order.currentDepotId = bestDepot.id;
        }

        const history = new OrderStatusHistory();
        history.id = crypto.randomUUID();
        history.orderId = order.id;
        history.status = OrderStatus.NEW;
        history.note = 'Import từ file Excel';

        validRows.push({ order, history });
      } catch (err: unknown) {
        failedCount++;
        errors.push((err as Error).message);
      }
    }

    if (validRows.length > 0) {
      await this.dataSource.transaction(async (manager) => {
        const orders = validRows.map((r) => r.order);
        const histories = validRows.map((r) => r.history);
        await manager.insert(Order, orders);
        await manager.insert(OrderStatusHistory, histories);
      });
      await this.invalidateDashboardCache();
    }

    return {
      totalRows: rows.length,
      importedCount: validRows.length,
      failedCount,
      errors,
    };
  }

  /**
   * 2.2: Fetch proof of delivery (POD) for an order với kiểm tra phân quyền (RBAC)
   * - Admin / Dispatcher: Toàn quyền xem
   * - Driver: Chỉ xem được đơn thuộc lộ trình được phân công cho mình
   * - Trả về Presigned URL có thời hạn
   */
  async getOrderPod(orderId: string, user: JwtPayload) {
    const stop = await this.stopRepo.findOne({
      where: { orderId },
    });

    if (!stop) {
      return { hasPod: false };
    }

    // Role check: Driver chỉ được xem ảnh thuộc lộ trình của chính mình
    if (user.role === UserRole.DRIVER) {
      const route = await this.dataSource
        .getRepository(Route)
        .findOne({ where: { id: stop.routeId } });
      if (!route || route.driverId !== user.sub) {
        throw new ForbiddenException('Bạn không có quyền xem minh chứng giao hàng của đơn này.');
      }
    }

    const pod = await this.podRepo.findOne({
      where: { stopId: stop.id },
      order: { confirmedAt: 'DESC' },
    });

    if (!pod) {
      return { hasPod: false };
    }

    // Sinh Presigned URL từ S3 Object Key
    const presignedUrl = await this.s3Service.getPresignedUrl(pod.photoUrl);

    return {
      hasPod: true,
      photoUrl: presignedUrl,
      codCollected: pod.codCollected ? Number(pod.codCollected) : 0,
      failureReason: pod.failureReason,
      confirmedAt: pod.confirmedAt,
    };
  }
}
