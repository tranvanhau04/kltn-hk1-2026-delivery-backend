import {
  BadRequestException,
  ConflictException,
  ForbiddenException,
  Inject,
  Injectable,
  Logger,
  NotFoundException,
  Optional,
} from '@nestjs/common';
import { CACHE_MANAGER } from '@nestjs/cache-manager';
import type { Cache } from 'cache-manager';
import { InjectRepository } from '@nestjs/typeorm';
import { Brackets, DataSource, EntityManager, In, Repository } from 'typeorm';
import { v4 as uuidv4 } from 'uuid';
import { Order, OrderStatus, PickupMethod } from '../entities/order.entity';
import { OrderStatusHistory } from '../entities/order-status-history.entity';
import { PickupTask, PickupTaskStatus } from '../entities/pickup-task.entity';
import { HubTransferItem } from '../entities/hub-transfer-item.entity';
import { Driver, DriverShiftStatus } from '../entities/driver.entity';
import { Depot } from '../entities/depot.entity';
import { User, UserStatus } from '../entities/user.entity';
import { Zone } from '../entities/zone.entity';
import { ZoneDriver } from '../entities/zone-driver.entity';
import type { JwtPayload } from '../auth/interfaces/jwt-payload.interface';
import { S3Service } from '../s3/s3.service';
import { validateImageDetailed } from '../stops/utils/validate-image-magic';
import { findZoneForPoint } from '../common/utils/geojson-zone.util';
import { haversineKm } from '../vrp/strategies/haversine-fallback.strategy';
import {
  PureCvrpDepot,
  PureCvrpSolver,
  PureCvrpStop,
  PureCvrpVehicle,
} from '../vrp/pure-cvrp.solver';
import { ConfirmOrderDto } from './dto/confirm-order.dto';
import { AssignPickupDto } from './dto/assign-pickup.dto';
import { CancelPickupDto } from './dto/cancel-pickup.dto';
import {
  QueryDriverPickupsDto,
  QueryPendingOrdersDto,
  QueryPickupsDto,
} from './dto/query-pickups.dto';
import { QueryAvailableDriversDto } from './dto/query-available-drivers.dto';
import { AutoAssignPreviewDto } from './dto/auto-assign-preview.dto';
import { AutoAssignCommitDto } from './dto/auto-assign-commit.dto';
import { FailPickupDto, HandoverHubDto, PickedUpDto } from './dto/driver-pickup-actions.dto';

const ACTIVE_PICKUP_STATUSES: PickupTaskStatus[] = [
  PickupTaskStatus.ASSIGNED,
  PickupTaskStatus.PICKING_UP,
  PickupTaskStatus.PICKED_UP,
  PickupTaskStatus.HANDOVER_PENDING,
];

/**
 * Pickup task statuses that currently occupy a driver's physical vehicle capacity
 * (assigned to driver, en route to shop, or carrying goods back to Hub).
 */
const CAPACITY_OCCUPYING_PICKUP_STATUSES: PickupTaskStatus[] = [
  PickupTaskStatus.ASSIGNED,
  PickupTaskStatus.PICKING_UP,
  PickupTaskStatus.PICKED_UP,
];

const TERMINAL_PICKUP_STATUSES: PickupTaskStatus[] = [
  PickupTaskStatus.COMPLETED,
  PickupTaskStatus.FAILED,
  PickupTaskStatus.CANCELLED,
];

const SHOP_GROUP_RADIUS_KM = 0.05; // 50 meters

export interface DriverPickupLoad {
  activePickupCount: number;
  currentPickupWeightKg: number;
  currentPickupVolumeM3: number;
}

export interface AvailablePickupDriverItem {
  userId: string;
  fullName: string;
  phone: string;
  licensePlate: string;
  vehicleType: string;
  depotId: string | null;
  depotName: string | null;
  currentShiftStatus: string;
  zoneIds: string[];
  zoneNames: string[];
  isPreferredZone: boolean;
  activePickupCount: number;
  currentPickupWeightKg: number;
  maxWeightKg: number;
  remainingWeightKg: number;
  currentPickupVolumeM3: number;
  maxVolumeM3: number;
  remainingVolumeM3: number;
  canAccept: boolean;
  unavailableReason: string | null;
}

export interface AutoAssignOrderBrief {
  id: string;
  code: string;
  itemName: string | null;
  weightKg: number;
  volumeM3: number;
  codAmount: number;
  senderName: string | null;
  senderPhone: string | null;
}

export interface AutoAssignStopPlan {
  sequenceNo: number;
  shopName: string;
  shopPhone: string | null;
  pickupAddress: string;
  latitude: number;
  longitude: number;
  zoneId: string | null;
  zoneName: string | null;
  totalWeightKg: number;
  totalVolumeM3: number;
  orders: AutoAssignOrderBrief[];
}

export interface AutoAssignDriverPlan {
  driverId: string;
  driverName: string;
  driverPhone: string;
  licensePlate: string;
  vehicleType: string;
  currentShiftStatus: string;
  depotId: string;
  depotName: string;
  zoneIds: string[];
  zoneNames: string[];
  matchedZoneNames: string[];
  activePickupCount: number;
  currentPickupWeightKg: number;
  addedWeightKg: number;
  projectedWeightKg: number;
  maxWeightKg: number;
  remainingWeightKgAfter: number;
  utilizationPercent: number;
  estimatedDistanceKm: number;
  estimatedTimeMin: number;
  totalOrdersCount: number;
  orderIds: string[];
  stops: AutoAssignStopPlan[];
}

export interface AutoAssignUnassignedOrder {
  orderId: string;
  code: string;
  senderName: string | null;
  pickupAddress: string | null;
  weightKg: number;
  reason: string;
}

export interface AutoAssignPreviewResponse {
  summary: {
    totalOrders: number;
    assignedOrdersCount: number;
    unassignedOrdersCount: number;
    driversUsedCount: number;
    totalEstimatedDistanceKm: number;
  };
  plans: AutoAssignDriverPlan[];
  unassignedOrders: AutoAssignUnassignedOrder[];
}

function round2(n: number): number {
  return Math.round(n * 100) / 100;
}

function round3(n: number): number {
  return Math.round(n * 1000) / 1000;
}

function isValidCoordinate(lat: unknown, lng: unknown): boolean {
  if (lat === null || lat === undefined || lng === null || lng === undefined) return false;
  const latNum = Number(lat);
  const lngNum = Number(lng);
  if (!Number.isFinite(latNum) || !Number.isFinite(lngNum)) return false;
  if (latNum === 0 && lngNum === 0) return false;
  return latNum >= -90 && latNum <= 90 && lngNum >= -180 && lngNum <= 180;
}

function normalizeTextKey(value: string | null | undefined): string {
  return (value ?? '').trim().toLowerCase().replace(/\s+/g, ' ');
}

interface PickupBatchStop {
  batchId: string;
  shopKey: string;
  shopName: string;
  shopPhone: string | null;
  pickupAddress: string;
  latitude: number;
  longitude: number;
  zoneId: string | null;
  zoneName: string | null;
  orders: Order[];
  totalWeightKg: number;
  totalVolumeM3: number;
}

@Injectable()
export class PickupsService {
  private readonly logger = new Logger(PickupsService.name);
  private readonly pureCvrpSolver: PureCvrpSolver;

  constructor(
    private readonly dataSource: DataSource,
    @InjectRepository(PickupTask)
    private readonly pickupTaskRepo: Repository<PickupTask>,
    @InjectRepository(Order)
    private readonly orderRepo: Repository<Order>,
    @InjectRepository(OrderStatusHistory)
    private readonly historyRepo: Repository<OrderStatusHistory>,
    @InjectRepository(Driver)
    private readonly driverRepo: Repository<Driver>,
    @InjectRepository(Depot)
    private readonly depotRepo: Repository<Depot>,
    @InjectRepository(User)
    private readonly userRepo: Repository<User>,
    private readonly s3Service: S3Service,
    @Optional()
    @Inject(CACHE_MANAGER)
    private readonly cacheManager?: Cache,
    @Optional()
    @InjectRepository(Zone)
    private readonly zoneRepo?: Repository<Zone>,
    @Optional()
    @InjectRepository(ZoneDriver)
    private readonly zoneDriverRepo?: Repository<ZoneDriver>,
    @Optional()
    pureCvrpSolver?: PureCvrpSolver,
  ) {
    this.pureCvrpSolver = pureCvrpSolver ?? new PureCvrpSolver();
  }

  private async invalidateDashboardCache(): Promise<void> {
    if (this.cacheManager) {
      await this.cacheManager.del('dashboard_stats').catch(() => undefined);
    }
  }

  private isDuplicateEntryError(err: unknown): boolean {
    if (!err || typeof err !== 'object') return false;
    const e = err as {
      code?: string;
      errno?: number;
      driverError?: { code?: string; errno?: number };
    };
    return (
      e.code === 'ER_DUP_ENTRY' ||
      e.errno === 1062 ||
      e.driverError?.code === 'ER_DUP_ENTRY' ||
      e.driverError?.errno === 1062
    );
  }

  private async resolvePhotoUrl(rawUrl: string | null): Promise<string | null> {
    if (!rawUrl) return null;
    if (/^https?:\/\//i.test(rawUrl)) return rawUrl;
    try {
      return await this.s3Service.getPresignedUrl(rawUrl);
    } catch {
      return rawUrl;
    }
  }

  private async loadDriverUserMap(driverIds: string[]): Promise<Map<string, User>> {
    const unique = Array.from(new Set(driverIds.filter(Boolean)));
    if (unique.length === 0) return new Map();
    const users = await this.userRepo.find({ where: { id: In(unique) } });
    return new Map(users.map((u) => [u.id, u]));
  }

  private async serializeTask(task: PickupTask, driverUserMap?: Map<string, User>) {
    const resolvedPhotoUrl = await this.resolvePhotoUrl(task.pickupPhotoUrl);
    const driverUser = driverUserMap?.get(task.driverId) ?? null;
    return {
      id: task.id,
      orderId: task.orderId,
      activeOrderId: task.activeOrderId,
      driverId: task.driverId,
      targetHubId: task.targetHubId,
      assignedBy: task.assignedBy,
      status: task.status,
      pickupPhotoUrl: resolvedPhotoUrl,
      failureReason: task.failureReason,
      assignedAt: task.assignedAt,
      startedAt: task.startedAt,
      pickedUpAt: task.pickedUpAt,
      handedOverAt: task.handedOverAt,
      completedAt: task.completedAt,
      createdAt: task.createdAt,
      updatedAt: task.updatedAt,
      order: task.order
        ? {
            id: task.order.id,
            code: task.order.code,
            status: task.order.status,
            source: task.order.source,
            pickupMethod: task.order.pickupMethod,
            serviceType: task.order.serviceType,
            feePayer: task.order.feePayer,
            senderName: task.order.senderName,
            senderPhone: task.order.senderPhone,
            pickupAddress: task.order.pickupAddress,
            pickupLatitude:
              task.order.pickupLatitude !== null && task.order.pickupLatitude !== undefined
                ? Number(task.order.pickupLatitude)
                : null,
            pickupLongitude:
              task.order.pickupLongitude !== null && task.order.pickupLongitude !== undefined
                ? Number(task.order.pickupLongitude)
                : null,
            receiverName: task.order.receiverName,
            receiverPhone: task.order.receiverPhone,
            deliveryAddress: task.order.deliveryAddress,
            latitude: Number(task.order.latitude),
            longitude: Number(task.order.longitude),
            itemName: task.order.itemName,
            weightKg: Number(task.order.weightKg),
            volumeM3: Number(task.order.volumeM3),
            codAmount: Number(task.order.codAmount),
            deliveryFee: Number(task.order.deliveryFee),
            insuranceFee: Number(task.order.insuranceFee),
            driverCollectAmount: Number(task.order.driverCollectAmount),
            notes: task.order.notes,
            pickupDepotId: task.order.pickupDepotId,
            depotId: task.order.depotId,
            pickedUpAt: task.order.pickedUpAt,
            hubArrivedAt: task.order.hubArrivedAt,
            createdAt: task.order.createdAt,
          }
        : null,
      driver: task.driver
        ? {
            userId: task.driver.userId,
            fullName: driverUser?.fullName ?? 'Tài xế',
            phone: driverUser?.phone ?? '',
            licensePlate: task.driver.licensePlate,
            vehicleType: task.driver.vehicleType,
            currentShiftStatus: task.driver.currentShiftStatus,
            depotId: task.driver.depotId,
          }
        : null,
      targetHub: task.targetHub
        ? {
            id: task.targetHub.id,
            name: task.targetHub.name,
            address: task.targetHub.address,
            regionId: task.targetHub.regionId,
            latitude: Number(task.targetHub.latitude),
            longitude: Number(task.targetHub.longitude),
          }
        : null,
      assignedByUser: task.assignedByUser
        ? {
            id: task.assignedByUser.id,
            fullName: task.assignedByUser.fullName,
          }
        : null,
    };
  }

  /**
   * GET /api/pickups/pending-orders
   * Lists orders in CREATED / CONFIRMED awaiting dispatcher approval or pickup driver assignment.
   */
  async findPendingOrders(query: QueryPendingOrdersDto) {
    const { status, pickupMethod, hubId, search, page = 1, limit = 20 } = query;

    const qb = this.orderRepo
      .createQueryBuilder('order')
      .leftJoinAndSelect('order.pickupDepot', 'pickupDepot')
      .leftJoinAndSelect('order.depot', 'depot')
      .leftJoinAndSelect('order.customer', 'customer');

    if (status) {
      qb.andWhere('order.status = :status', { status });
    } else {
      qb.andWhere('order.status IN (:...statuses)', {
        statuses: [OrderStatus.CREATED, OrderStatus.CONFIRMED],
      });
    }

    if (pickupMethod) {
      qb.andWhere('order.pickupMethod = :pickupMethod', { pickupMethod });
    }

    if (hubId) {
      qb.andWhere(
        '(order.pickupDepotId = :hubId OR (order.pickupDepotId IS NULL AND order.depotId = :hubId))',
        { hubId },
      );
    }

    if (search?.trim()) {
      const pattern = `%${search.trim()}%`;
      qb.andWhere(
        new Brackets((sqb) => {
          sqb
            .where('order.code LIKE :pattern', { pattern })
            .orWhere('order.senderName LIKE :pattern', { pattern })
            .orWhere('order.senderPhone LIKE :pattern', { pattern })
            .orWhere('order.receiverName LIKE :pattern', { pattern })
            .orWhere('order.pickupAddress LIKE :pattern', { pattern });
        }),
      );
    }

    qb.orderBy('order.updatedAt', 'DESC')
      .addOrderBy('order.createdAt', 'DESC')
      .addOrderBy('order.id', 'DESC');
    qb.skip((page - 1) * limit);
    qb.take(limit);

    const [orders, total] = await qb.getManyAndCount();
    const orderIds = orders.map((o) => o.id);

    const pastTasks = orderIds.length
      ? await this.pickupTaskRepo.find({
          where: { orderId: In(orderIds) },
          order: { createdAt: 'DESC' },
        })
      : [];

    const tasksByOrder = new Map<string, PickupTask[]>();
    for (const t of pastTasks) {
      const list = tasksByOrder.get(t.orderId) ?? [];
      list.push(t);
      tasksByOrder.set(t.orderId, list);
    }

    const [createdCount, confirmedDoorCount, confirmedDropOffCount] = await Promise.all([
      this.orderRepo.count({ where: { status: OrderStatus.CREATED } }),
      this.orderRepo.count({
        where: { status: OrderStatus.CONFIRMED, pickupMethod: PickupMethod.DOOR_PICKUP },
      }),
      this.orderRepo.count({
        where: { status: OrderStatus.CONFIRMED, pickupMethod: PickupMethod.DROP_OFF_AT_HUB },
      }),
    ]);

    return {
      data: orders.map((o) => {
        const orderTasks = tasksByOrder.get(o.id) ?? [];
        const latestFailed = orderTasks.find((t) => t.status === PickupTaskStatus.FAILED);
        return {
          id: o.id,
          code: o.code,
          status: o.status,
          source: o.source,
          pickupMethod: o.pickupMethod,
          serviceType: o.serviceType,
          feePayer: o.feePayer,
          senderName: o.senderName || o.customer?.fullName || null,
          senderPhone: o.senderPhone || o.customer?.phone || null,
          pickupAddress: o.pickupAddress,
          pickupLatitude:
            o.pickupLatitude !== null && o.pickupLatitude !== undefined
              ? Number(o.pickupLatitude)
              : null,
          pickupLongitude:
            o.pickupLongitude !== null && o.pickupLongitude !== undefined
              ? Number(o.pickupLongitude)
              : null,
          receiverName: o.receiverName,
          receiverPhone: o.receiverPhone,
          deliveryAddress: o.deliveryAddress,
          itemName: o.itemName,
          weightKg: Number(o.weightKg),
          volumeM3: Number(o.volumeM3 ?? 0),
          codAmount: Number(o.codAmount),
          deliveryFee: Number(o.deliveryFee),
          insuranceFee: Number(o.insuranceFee),
          driverCollectAmount: Number(o.driverCollectAmount),
          pickupDepotId: o.pickupDepotId,
          pickupDepot: o.pickupDepot
            ? {
                id: o.pickupDepot.id,
                name: o.pickupDepot.name,
                address: o.pickupDepot.address,
                regionId: o.pickupDepot.regionId,
              }
            : null,
          depotId: o.depotId,
          depot: o.depot
            ? {
                id: o.depot.id,
                name: o.depot.name,
                regionId: o.depot.regionId,
              }
            : null,
          previousAttemptCount: orderTasks.length,
          lastFailureReason: latestFailed?.failureReason ?? null,
          notes: o.notes,
          createdAt: o.createdAt,
        };
      }),
      total,
      page,
      limit,
      totalPages: Math.max(1, Math.ceil(total / limit)),
      summary: {
        createdCount,
        confirmedDoorCount,
        confirmedDropOffCount,
      },
    };
  }

  /**
   * GET /api/pickups
   * Lists PickupTasks for Dispatcher/Admin with filters, pagination, and status counts.
   */
  async findAll(query: QueryPickupsDto) {
    const { status, hubId, driverId, search, page = 1, limit = 20 } = query;

    const qb = this.pickupTaskRepo
      .createQueryBuilder('task')
      .leftJoinAndSelect('task.order', 'order')
      .leftJoinAndSelect('task.driver', 'driver')
      .leftJoin('users', 'driverUser', 'driverUser.id = driver.user_id')
      .leftJoinAndSelect('task.targetHub', 'targetHub')
      .leftJoinAndSelect('task.assignedByUser', 'assignedByUser');

    if (status) {
      qb.andWhere('task.status = :status', { status });
    }

    if (hubId) {
      qb.andWhere('task.targetHubId = :hubId', { hubId });
    }

    if (driverId) {
      qb.andWhere('task.driverId = :driverId', { driverId });
    }

    if (search?.trim()) {
      const pattern = `%${search.trim()}%`;
      qb.andWhere(
        new Brackets((sqb) => {
          sqb
            .where('order.code LIKE :pattern', { pattern })
            .orWhere('order.senderName LIKE :pattern', { pattern })
            .orWhere('order.senderPhone LIKE :pattern', { pattern })
            .orWhere('order.receiverName LIKE :pattern', { pattern })
            .orWhere('driverUser.fullName LIKE :pattern', { pattern });
        }),
      );
    }

    qb.orderBy('task.updatedAt', 'DESC')
      .addOrderBy('task.createdAt', 'DESC')
      .addOrderBy('task.id', 'DESC');
    qb.skip((page - 1) * limit);
    qb.take(limit);

    const [tasks, total] = await qb.getManyAndCount();

    const statusRows = await this.pickupTaskRepo
      .createQueryBuilder('t')
      .select('t.status', 'status')
      .addSelect('COUNT(*)', 'count')
      .groupBy('t.status')
      .getRawMany<{ status: PickupTaskStatus; count: string }>();

    const statusCounts: Record<string, number> = {
      ASSIGNED: 0,
      PICKING_UP: 0,
      PICKED_UP: 0,
      HANDOVER_PENDING: 0,
      COMPLETED: 0,
      FAILED: 0,
      CANCELLED: 0,
    };
    for (const row of statusRows) {
      statusCounts[row.status] = Number(row.count) || 0;
    }

    const driverUserMap = await this.loadDriverUserMap(tasks.map((t) => t.driverId));
    const serialized = await Promise.all(tasks.map((t) => this.serializeTask(t, driverUserMap)));

    return {
      data: serialized,
      total,
      page,
      limit,
      totalPages: Math.max(1, Math.ceil(total / limit)),
      statusCounts,
    };
  }

  /**
   * GET /api/pickups/:id
   * Detailed PickupTask view with order timeline and past pickup attempts.
   */
  async findOne(id: string) {
    const task = await this.pickupTaskRepo.findOne({
      where: { id },
      relations: ['order', 'driver', 'targetHub', 'assignedByUser'],
    });
    if (!task) {
      throw new NotFoundException(`Không tìm thấy nhiệm vụ lấy hàng với id=${id}`);
    }

    const [timeline, attempts] = await Promise.all([
      this.historyRepo.find({
        where: { orderId: task.orderId },
        order: { createdAt: 'ASC' },
      }),
      this.pickupTaskRepo.find({
        where: { orderId: task.orderId },
        relations: ['driver', 'targetHub'],
        order: { createdAt: 'DESC' },
      }),
    ]);

    const driverUserMap = await this.loadDriverUserMap([
      task.driverId,
      ...attempts.map((a) => a.driverId),
    ]);
    const base = await this.serializeTask(task, driverUserMap);
    return {
      ...base,
      timeline: timeline.map((h) => ({
        id: h.id,
        status: h.status,
        note: h.note,
        createdAt: h.createdAt,
      })),
      attemptHistory: attempts.map((a) => ({
        id: a.id,
        status: a.status,
        driverId: a.driverId,
        driverName: driverUserMap.get(a.driverId)?.fullName ?? 'Tài xế',
        targetHubName: a.targetHub?.name ?? null,
        failureReason: a.failureReason,
        assignedAt: a.assignedAt,
        startedAt: a.startedAt,
        pickedUpAt: a.pickedUpAt,
        handedOverAt: a.handedOverAt,
        completedAt: a.completedAt,
      })),
    };
  }

  /**
   * POST /api/pickups/orders/:orderId/confirm
   * Approves an online customer order: CREATED -> CONFIRMED and locks/confirms pickupDepotId.
   */
  async confirmOrder(orderId: string, dto: ConfirmOrderDto, user: JwtPayload) {
    const queryRunner = this.dataSource.createQueryRunner();
    await queryRunner.connect();
    await queryRunner.startTransaction();

    try {
      const order = await queryRunner.manager.findOne(Order, {
        where: { id: orderId },
        lock: { mode: 'pessimistic_write' },
      });

      if (!order) {
        throw new NotFoundException(`Không tìm thấy đơn hàng với id=${orderId}`);
      }

      if (order.status !== OrderStatus.CREATED) {
        throw new ConflictException(
          `Chỉ có thể duyệt đơn ở trạng thái CREATED (trạng thái hiện tại: ${order.status})`,
        );
      }

      const resolvedHubId = dto.pickupDepotId?.trim() || order.pickupDepotId || order.depotId;
      if (!resolvedHubId) {
        throw new BadRequestException('Vui lòng chọn Hub lấy hàng (pickupDepotId) khi duyệt đơn');
      }

      const hub = await queryRunner.manager.findOne(Depot, { where: { id: resolvedHubId } });
      if (!hub) {
        throw new NotFoundException(`Không tìm thấy Hub với id=${resolvedHubId}`);
      }

      const now = new Date();
      order.status = OrderStatus.CONFIRMED;
      order.pickupDepotId = hub.id;
      order.dispatcherId = user.sub;
      order.updatedAt = now;
      await queryRunner.manager.save(order);

      const noteText = dto.note?.trim()
        ? `Điều phối đã duyệt đơn về ${hub.name}: ${dto.note.trim()}`
        : `Điều phối đã xác nhận đơn hàng, Hub tiếp nhận: ${hub.name}`;

      await queryRunner.manager.save(
        queryRunner.manager.create(OrderStatusHistory, {
          id: uuidv4(),
          orderId: order.id,
          status: OrderStatus.CONFIRMED,
          note: noteText,
          createdAt: now,
        }),
      );

      await queryRunner.commitTransaction();
      await this.invalidateDashboardCache();

      return {
        success: true,
        order: {
          id: order.id,
          code: order.code,
          status: order.status,
          pickupDepotId: order.pickupDepotId,
          pickupHubName: hub.name,
          updatedAt: order.updatedAt,
        },
      };
    } catch (err) {
      await queryRunner.rollbackTransaction();
      throw err;
    } finally {
      await queryRunner.release();
    }
  }

  /**
   * POST /api/pickups/assign
   * Assigns a pickup driver to a CONFIRMED DOOR_PICKUP order.
   * Creates PickupTask(ASSIGNED, activeOrderId=orderId) and sets Order -> PICKUP_ASSIGNED.
   */
  async assignPickup(dto: AssignPickupDto, user: JwtPayload) {
    const queryRunner = this.dataSource.createQueryRunner();
    await queryRunner.connect();
    await queryRunner.startTransaction();

    try {
      // Canonical lock order: orders first
      const order = await queryRunner.manager.findOne(Order, {
        where: { id: dto.orderId },
        lock: { mode: 'pessimistic_write' },
      });

      if (!order) {
        throw new NotFoundException(`Không tìm thấy đơn hàng với id=${dto.orderId}`);
      }

      if (order.pickupMethod === PickupMethod.DROP_OFF_AT_HUB) {
        throw new BadRequestException(
          'Đơn hàng hình thức khách tự mang ra Hub (DROP_OFF_AT_HUB) không cần phân công tài xế lấy hàng',
        );
      }

      if (order.status === OrderStatus.CREATED) {
        throw new BadRequestException(
          'Đơn hàng chưa được duyệt (CREATED). Vui lòng duyệt đơn sang CONFIRMED trước khi gán tài xế lấy hàng',
        );
      }

      if (order.status !== OrderStatus.CONFIRMED) {
        throw new ConflictException(
          `Đơn hàng không ở trạng thái CONFIRMED để gán lấy hàng (trạng thái hiện tại: ${order.status})`,
        );
      }

      // Guard against duplicate active pickup task
      const existingActive = await queryRunner.manager.findOne(PickupTask, {
        where: { activeOrderId: order.id },
        lock: { mode: 'pessimistic_write' },
      });
      if (existingActive) {
        throw new ConflictException(
          `Đơn hàng ${order.code} đã có nhiệm vụ lấy hàng đang hoạt động (${existingActive.status})`,
        );
      }

      // Guard against order currently in an active hub transfer
      const existingActiveTransfer = await queryRunner.manager.findOne(HubTransferItem, {
        where: { activeOrderId: order.id },
      });
      if (existingActiveTransfer) {
        throw new ConflictException(
          `Đơn hàng ${order.code} đang nằm trong chuyến trung chuyển liên kho hoạt động, không thể phân công lấy hàng`,
        );
      }

      const driver = await queryRunner.manager.findOne(Driver, {
        where: { userId: dto.driverId },
        relations: ['depot'],
      });
      if (!driver) {
        throw new NotFoundException(`Không tìm thấy tài xế với id=${dto.driverId}`);
      }
      const driverUser = await queryRunner.manager.findOne(User, {
        where: { id: driver.userId },
      });
      if (!driverUser) {
        throw new NotFoundException(`Không tìm thấy tài khoản tài xế với id=${dto.driverId}`);
      }
      if (driverUser.status !== UserStatus.ACTIVE) {
        throw new BadRequestException(
          `Tài xế ${driverUser.fullName} hiện không hoạt động (${driverUser.status})`,
        );
      }
      if (driver.currentShiftStatus === String(DriverShiftStatus.BUSY)) {
        throw new ConflictException(
          `Tài xế ${driverUser.fullName} đang bận giao tuyến (BUSY), không thể phân công thêm nhiệm vụ lấy hàng`,
        );
      }
      if (driver.currentShiftStatus === String(DriverShiftStatus.OFFLINE)) {
        throw new ConflictException(
          `Tài xế ${driverUser.fullName} đang ngoại tuyến (OFFLINE), chưa mở ca làm việc`,
        );
      }

      const resolvedHubId =
        dto.targetHubId?.trim() || order.pickupDepotId || driver.depotId || order.depotId;
      if (!resolvedHubId) {
        throw new BadRequestException('Vui lòng chọn Hub đích (targetHubId) để bàn giao hàng');
      }

      const targetHub = await queryRunner.manager.findOne(Depot, {
        where: { id: resolvedHubId },
      });
      if (!targetHub) {
        throw new NotFoundException(`Không tìm thấy Hub đích với id=${resolvedHubId}`);
      }

      if (driver.depot && driver.depot.regionId !== targetHub.regionId) {
        throw new BadRequestException(
          `Tài xế ${driverUser.fullName} không thuộc cùng khu vực với Hub ${targetHub.name}`,
        );
      }

      // Acquire pessimistic_write lock on driver row (canonical order: orders -> drivers)
      // and enforce real-time remaining weight/volume capacity across active pickup tasks.
      if (typeof queryRunner.manager.createQueryBuilder === 'function') {
        await queryRunner.manager
          .createQueryBuilder(Driver, 'd')
          .setLock('pessimistic_write')
          .where('d.userId = :driverId', { driverId: driver.userId })
          .getOne();
      }

      if (driver.maxWeightKg !== undefined && driver.maxWeightKg !== null) {
        const loadMap = await this.computeDriverPickupLoadMap(queryRunner.manager, [driver.userId]);
        const currentLoad = loadMap.get(driver.userId) ?? {
          activePickupCount: 0,
          currentPickupWeightKg: 0,
          currentPickupVolumeM3: 0,
        };
        const maxWeightKg = Number(driver.maxWeightKg);
        const remainingWeightKg = round2(
          Math.max(0, maxWeightKg - currentLoad.currentPickupWeightKg),
        );
        const orderWeightKg = Number(order.weightKg ?? 0);

        if (orderWeightKg > remainingWeightKg + 0.001) {
          throw new ConflictException(
            `Tài xế ${driverUser.fullName} không đủ tải trọng để nhận đơn ${order.code} ` +
              `(còn trống ${remainingWeightKg} kg / ${maxWeightKg} kg, đơn nặng ${orderWeightKg} kg)`,
          );
        }

        const maxVolumeM3 = Number(driver.maxVolumeM3 ?? 0);
        const orderVolumeM3 = Number(order.volumeM3 ?? 0);
        if (maxVolumeM3 > 0 && orderVolumeM3 > 0) {
          const remainingVolumeM3 = round3(
            Math.max(0, maxVolumeM3 - currentLoad.currentPickupVolumeM3),
          );
          if (orderVolumeM3 > remainingVolumeM3 + 0.0001) {
            throw new ConflictException(
              `Tài xế ${driverUser.fullName} không đủ thể tích để nhận đơn ${order.code} ` +
                `(còn trống ${remainingVolumeM3} m³ / ${maxVolumeM3} m³, đơn cần ${orderVolumeM3} m³)`,
            );
          }
        }
      }

      const now = new Date();
      const task = queryRunner.manager.create(PickupTask, {
        id: uuidv4(),
        orderId: order.id,
        activeOrderId: order.id,
        driverId: driver.userId,
        targetHubId: targetHub.id,
        assignedBy: user.sub,
        status: PickupTaskStatus.ASSIGNED,
        pickupPhotoUrl: null,
        failureReason: null,
        assignedAt: now,
        startedAt: null,
        pickedUpAt: null,
        handedOverAt: null,
        completedAt: null,
        createdAt: now,
        updatedAt: now,
      });
      await queryRunner.manager.save(task);

      order.status = OrderStatus.PICKUP_ASSIGNED;
      order.pickupDriverId = driver.userId;
      order.pickupDepotId = targetHub.id;
      order.dispatcherId = user.sub;
      order.updatedAt = now;
      await queryRunner.manager.save(order);

      const noteText = dto.note?.trim()
        ? `Đã phân công tài xế ${driverUser.fullName} lấy hàng về ${targetHub.name}: ${dto.note.trim()}`
        : `Đã phân công tài xế ${driverUser.fullName} (${driver.licensePlate}) đến lấy hàng và bàn giao về ${targetHub.name}`;

      await queryRunner.manager.save(
        queryRunner.manager.create(OrderStatusHistory, {
          id: uuidv4(),
          orderId: order.id,
          status: OrderStatus.PICKUP_ASSIGNED,
          note: noteText,
          createdAt: now,
        }),
      );

      await queryRunner.commitTransaction();
      await this.invalidateDashboardCache();

      const fullTask = await this.pickupTaskRepo.findOne({
        where: { id: task.id },
        relations: ['order', 'driver', 'targetHub', 'assignedByUser'],
      });
      const driverUserMap = new Map<string, User>([[driverUser.id, driverUser]]);
      return {
        success: true,
        task: fullTask ? await this.serializeTask(fullTask, driverUserMap) : null,
      };
    } catch (err) {
      await queryRunner.rollbackTransaction();
      if (this.isDuplicateEntryError(err)) {
        throw new ConflictException('Đơn hàng đã được phân công nhiệm vụ lấy hàng trước đó');
      }
      throw err;
    } finally {
      await queryRunner.release();
    }
  }

  /**
   * PATCH /api/pickups/:id/cancel
   * Cancels an ASSIGNED pickup task so dispatcher can reassign another driver.
   * Sets PickupTask -> CANCELLED (activeOrderId = NULL) and reverts Order -> CONFIRMED.
   */
  async cancelPickup(id: string, dto: CancelPickupDto) {
    const queryRunner = this.dataSource.createQueryRunner();
    await queryRunner.connect();
    await queryRunner.startTransaction();

    try {
      const lookup = await queryRunner.manager.findOne(PickupTask, { where: { id } });
      if (!lookup) {
        throw new NotFoundException(`Không tìm thấy nhiệm vụ lấy hàng với id=${id}`);
      }

      // Canonical lock order: orders -> pickup_tasks
      const order = await queryRunner.manager.findOne(Order, {
        where: { id: lookup.orderId },
        lock: { mode: 'pessimistic_write' },
      });
      const task = await queryRunner.manager.findOne(PickupTask, {
        where: { id },
        lock: { mode: 'pessimistic_write' },
      });

      if (!task || !order) {
        throw new NotFoundException(`Không tìm thấy nhiệm vụ lấy hàng hoặc đơn hàng liên quan`);
      }

      if (task.status !== PickupTaskStatus.ASSIGNED) {
        throw new ConflictException(
          `Chỉ có thể hủy phân công khi nhiệm vụ ở trạng thái ASSIGNED (hiện tại: ${task.status})`,
        );
      }

      const now = new Date();
      const reason = dto.reason?.trim() || 'Điều phối viên hủy phân công để điều phối lại';

      task.status = PickupTaskStatus.CANCELLED;
      task.activeOrderId = null;
      task.failureReason = reason;
      task.updatedAt = now;
      await queryRunner.manager.save(task);

      order.status = OrderStatus.CONFIRMED;
      order.pickupDriverId = null;
      order.updatedAt = now;
      await queryRunner.manager.save(order);

      await queryRunner.manager.save(
        queryRunner.manager.create(OrderStatusHistory, {
          id: uuidv4(),
          orderId: order.id,
          status: OrderStatus.CONFIRMED,
          note: `Hủy phân công lấy hàng: ${reason}`,
          createdAt: now,
        }),
      );

      await queryRunner.commitTransaction();
      await this.invalidateDashboardCache();

      return {
        success: true,
        taskId: task.id,
        taskStatus: task.status,
        orderId: order.id,
        orderStatus: order.status,
      };
    } catch (err) {
      await queryRunner.rollbackTransaction();
      throw err;
    } finally {
      await queryRunner.release();
    }
  }

  // ─────────────────────────────────────────────────────────────────────────────
  // DRIVER MOBILE ENDPOINTS (/api/driver/pickups)
  // ─────────────────────────────────────────────────────────────────────────────

  /**
   * GET /api/driver/pickups
   * Returns pickup tasks assigned strictly to the authenticated driver.
   */
  async findDriverPickups(driverUserId: string, query: QueryDriverPickupsDto) {
    const qb = this.pickupTaskRepo
      .createQueryBuilder('task')
      .leftJoinAndSelect('task.order', 'order')
      .leftJoinAndSelect('task.driver', 'driver')
      .leftJoinAndSelect('task.targetHub', 'targetHub')
      .where('task.driverId = :driverId', { driverId: driverUserId });

    if (query.status) {
      qb.andWhere('task.status = :status', { status: query.status });
    } else if (query.scope === 'active') {
      qb.andWhere('task.status IN (:...activeStatuses)', {
        activeStatuses: ACTIVE_PICKUP_STATUSES,
      });
    } else if (query.scope === 'history') {
      qb.andWhere('task.status IN (:...terminalStatuses)', {
        terminalStatuses: TERMINAL_PICKUP_STATUSES,
      });
    }

    qb.orderBy('task.createdAt', 'DESC');

    const tasks = await qb.getMany();

    // Sort active tasks ahead of terminal tasks for driver UX
    const priority: Record<PickupTaskStatus, number> = {
      [PickupTaskStatus.PICKING_UP]: 1,
      [PickupTaskStatus.PICKED_UP]: 2,
      [PickupTaskStatus.ASSIGNED]: 3,
      [PickupTaskStatus.HANDOVER_PENDING]: 4,
      [PickupTaskStatus.COMPLETED]: 5,
      [PickupTaskStatus.FAILED]: 6,
      [PickupTaskStatus.CANCELLED]: 7,
    };

    tasks.sort((a, b) => {
      const diff = (priority[a.status] ?? 99) - (priority[b.status] ?? 99);
      if (diff !== 0) return diff;
      // Preserve VRP visit sequence (assignedAt ASC, id ASC) for active pickup tasks; newest first for terminal history
      const isTerminal = !ACTIVE_PICKUP_STATUSES.includes(a.status);
      const timeDiff = isTerminal
        ? new Date(b.assignedAt).getTime() - new Date(a.assignedAt).getTime()
        : new Date(a.assignedAt).getTime() - new Date(b.assignedAt).getTime();
      if (timeDiff !== 0) return timeDiff;
      return a.id.localeCompare(b.id);
    });

    const driverUserMap = await this.loadDriverUserMap([driverUserId]);
    const data = await Promise.all(tasks.map((t) => this.serializeTask(t, driverUserMap)));
    const activeCount = tasks.filter((t) => ACTIVE_PICKUP_STATUSES.includes(t.status)).length;

    return {
      success: true,
      data,
      total: data.length,
      activeCount,
    };
  }

  /**
   * GET /api/driver/pickups/:id
   * Returns a single pickup task strictly belonging to the authenticated driver.
   */
  async findDriverPickupOne(id: string, driverUserId: string) {
    const task = await this.pickupTaskRepo.findOne({
      where: { id },
      relations: ['order', 'driver', 'targetHub'],
    });
    if (!task) {
      throw new NotFoundException(`Không tìm thấy nhiệm vụ lấy hàng với id=${id}`);
    }
    if (task.driverId !== driverUserId) {
      throw new ForbiddenException('Bạn không được phân công nhiệm vụ lấy hàng này');
    }

    const driverUserMap = await this.loadDriverUserMap([task.driverId]);
    return {
      success: true,
      data: await this.serializeTask(task, driverUserMap),
    };
  }

  /**
   * PATCH /api/driver/pickups/:id/start
   * ASSIGNED -> PICKING_UP (Order -> PICKING_UP)
   */
  async driverStartPickup(id: string, driverUserId: string) {
    const queryRunner = this.dataSource.createQueryRunner();
    await queryRunner.connect();
    await queryRunner.startTransaction();

    try {
      const lookup = await queryRunner.manager.findOne(PickupTask, { where: { id } });
      if (!lookup) {
        throw new NotFoundException(`Không tìm thấy nhiệm vụ lấy hàng với id=${id}`);
      }
      if (lookup.driverId !== driverUserId) {
        throw new ForbiddenException('Bạn không được phân công nhiệm vụ lấy hàng này');
      }

      const order = await queryRunner.manager.findOne(Order, {
        where: { id: lookup.orderId },
        lock: { mode: 'pessimistic_write' },
      });
      const task = await queryRunner.manager.findOne(PickupTask, {
        where: { id },
        lock: { mode: 'pessimistic_write' },
      });

      if (!task || !order) {
        throw new NotFoundException('Không tìm thấy nhiệm vụ hoặc đơn hàng liên quan');
      }

      if (task.status !== PickupTaskStatus.ASSIGNED) {
        throw new ConflictException(
          `Không thể bắt đầu lấy hàng từ trạng thái ${task.status} (yêu cầu: ASSIGNED)`,
        );
      }

      const now = new Date();
      task.status = PickupTaskStatus.PICKING_UP;
      task.activeOrderId = order.id;
      task.startedAt = now;
      task.updatedAt = now;
      await queryRunner.manager.save(task);

      order.status = OrderStatus.PICKING_UP;
      order.updatedAt = now;
      await queryRunner.manager.save(order);

      await queryRunner.manager.save(
        queryRunner.manager.create(OrderStatusHistory, {
          id: uuidv4(),
          orderId: order.id,
          status: OrderStatus.PICKING_UP,
          note: 'Tài xế đang di chuyển đến điểm lấy hàng của Shop',
          createdAt: now,
        }),
      );

      await queryRunner.commitTransaction();
      await this.invalidateDashboardCache();

      return this.findDriverPickupOne(task.id, driverUserId);
    } catch (err) {
      await queryRunner.rollbackTransaction();
      throw err;
    } finally {
      await queryRunner.release();
    }
  }

  private validatePickupPhotoUrl(rawUrl: string): string {
    const trimmed = rawUrl.trim();
    if (!trimmed) {
      throw new BadRequestException('Đường dẫn ảnh lấy hàng không được để trống');
    }
    if (trimmed.includes('..') || trimmed.includes('\\')) {
      throw new BadRequestException('Đường dẫn ảnh lấy hàng không hợp lệ');
    }

    // Allow only system pickup key prefixes (block pod/ or arbitrary S3 keys)
    if (/^pickup\/[a-zA-Z0-9._/-]+$/.test(trimmed)) {
      return trimmed;
    }
    if (/^\/uploads\/pickup\/[a-zA-Z0-9._/-]+$/.test(trimmed)) {
      return trimmed;
    }

    // Allow explicit http(s) URLs only (reject javascript:, data:, or arbitrary S3 keys)
    if (/^https?:\/\//i.test(trimmed)) {
      try {
        const parsed = new URL(trimmed);
        if (parsed.protocol === 'http:' || parsed.protocol === 'https:') {
          return trimmed;
        }
      } catch {
        throw new BadRequestException('URL ảnh lấy hàng không đúng định dạng');
      }
    }

    throw new BadRequestException(
      'Đường dẫn ảnh lấy hàng không hợp lệ (chỉ chấp nhận key thư mục pickup/ hoặc URL http/https hợp lệ)',
    );
  }

  /**
   * POST /api/driver/pickups/:id/picked-up
   * PICKING_UP -> PICKED_UP (Order -> PICKED_UP, sets pickedUpAt, optional photo upload to S3)
   */
  async driverConfirmPickedUp(
    id: string,
    driverUserId: string,
    dto: PickedUpDto,
    file?: Express.Multer.File,
  ) {
    const validatedPhotoUrl =
      !file && dto.pickupPhotoUrl?.trim() ? this.validatePickupPhotoUrl(dto.pickupPhotoUrl) : null;

    // Pre-verify task existence, driver ownership, and status BEFORE uploading file to S3
    const precheckTask = await this.pickupTaskRepo.findOne({ where: { id } });
    if (!precheckTask) {
      throw new NotFoundException(`Không tìm thấy nhiệm vụ lấy hàng với id=${id}`);
    }
    if (precheckTask.driverId !== driverUserId) {
      throw new ForbiddenException('Bạn không được phân công nhiệm vụ lấy hàng này');
    }
    if (precheckTask.status !== PickupTaskStatus.PICKING_UP) {
      throw new ConflictException(
        `Chỉ có thể xác nhận đã lấy hàng khi nhiệm vụ ở trạng thái PICKING_UP (hiện tại: ${precheckTask.status})`,
      );
    }

    let uploadedKey: string | null = null;
    if (file) {
      const validation = await validateImageDetailed(file.buffer);
      if (!validation.isValid) {
        throw new BadRequestException(validation.errorMessage || 'Ảnh chụp lấy hàng không hợp lệ');
      }
      const uploadRes = await this.s3Service.uploadFile(file, 'pickup', validation.format);
      uploadedKey = uploadRes.key;
    }

    const queryRunner = this.dataSource.createQueryRunner();
    await queryRunner.connect();
    await queryRunner.startTransaction();

    try {
      const lookup = await queryRunner.manager.findOne(PickupTask, { where: { id } });
      if (!lookup) {
        throw new NotFoundException(`Không tìm thấy nhiệm vụ lấy hàng với id=${id}`);
      }
      if (lookup.driverId !== driverUserId) {
        throw new ForbiddenException('Bạn không được phân công nhiệm vụ lấy hàng này');
      }

      const order = await queryRunner.manager.findOne(Order, {
        where: { id: lookup.orderId },
        lock: { mode: 'pessimistic_write' },
      });
      const task = await queryRunner.manager.findOne(PickupTask, {
        where: { id },
        lock: { mode: 'pessimistic_write' },
      });

      if (!task || !order) {
        throw new NotFoundException('Không tìm thấy nhiệm vụ hoặc đơn hàng liên quan');
      }

      if (task.status !== PickupTaskStatus.PICKING_UP) {
        throw new ConflictException(
          `Chỉ có thể xác nhận đã lấy hàng khi nhiệm vụ ở trạng thái PICKING_UP (hiện tại: ${task.status})`,
        );
      }

      const now = new Date();
      task.status = PickupTaskStatus.PICKED_UP;
      task.activeOrderId = order.id;
      task.pickedUpAt = now;
      if (uploadedKey) {
        task.pickupPhotoUrl = uploadedKey;
      } else if (validatedPhotoUrl) {
        task.pickupPhotoUrl = validatedPhotoUrl;
      }
      task.updatedAt = now;
      await queryRunner.manager.save(task);

      order.status = OrderStatus.PICKED_UP;
      order.pickedUpAt = now;
      order.updatedAt = now;
      await queryRunner.manager.save(order);

      const noteText = dto.note?.trim()
        ? `Tài xế đã lấy hàng thành công: ${dto.note.trim()}`
        : 'Tài xế đã lấy kiện hàng từ người gửi';

      await queryRunner.manager.save(
        queryRunner.manager.create(OrderStatusHistory, {
          id: uuidv4(),
          orderId: order.id,
          status: OrderStatus.PICKED_UP,
          note: noteText,
          createdAt: now,
        }),
      );

      await queryRunner.commitTransaction();
      await this.invalidateDashboardCache();

      return this.findDriverPickupOne(task.id, driverUserId);
    } catch (err) {
      await queryRunner.rollbackTransaction();
      if (uploadedKey) {
        await this.s3Service.deleteFileWithRetry(uploadedKey);
      }
      throw err;
    } finally {
      await queryRunner.release();
    }
  }

  /**
   * POST /api/driver/pickups/:id/handover-hub
   * PICKED_UP -> HANDOVER_PENDING.
   * CRITICAL INVARIANT: Order status MUST remain PICKED_UP (NEVER AT_HUB until Hub scans inbound).
   */
  async driverHandoverHub(id: string, driverUserId: string, dto: HandoverHubDto) {
    const queryRunner = this.dataSource.createQueryRunner();
    await queryRunner.connect();
    await queryRunner.startTransaction();

    try {
      const lookup = await queryRunner.manager.findOne(PickupTask, {
        where: { id },
        relations: ['targetHub'],
      });
      if (!lookup) {
        throw new NotFoundException(`Không tìm thấy nhiệm vụ lấy hàng với id=${id}`);
      }
      if (lookup.driverId !== driverUserId) {
        throw new ForbiddenException('Bạn không được phân công nhiệm vụ lấy hàng này');
      }

      const order = await queryRunner.manager.findOne(Order, {
        where: { id: lookup.orderId },
        lock: { mode: 'pessimistic_write' },
      });
      const task = await queryRunner.manager.findOne(PickupTask, {
        where: { id },
        lock: { mode: 'pessimistic_write' },
      });

      if (!task || !order) {
        throw new NotFoundException('Không tìm thấy nhiệm vụ hoặc đơn hàng liên quan');
      }

      if (task.status !== PickupTaskStatus.PICKED_UP) {
        throw new ConflictException(
          `Chỉ có thể bàn giao về Hub khi nhiệm vụ ở trạng thái PICKED_UP (hiện tại: ${task.status})`,
        );
      }

      const now = new Date();
      task.status = PickupTaskStatus.HANDOVER_PENDING;
      task.activeOrderId = order.id;
      task.handedOverAt = now;
      task.updatedAt = now;
      await queryRunner.manager.save(task);

      // Order MUST remain PICKED_UP (NOT AT_HUB!) until Hub confirms inbound scan
      order.status = OrderStatus.PICKED_UP;
      order.updatedAt = now;
      await queryRunner.manager.save(order);

      const hubLabel = lookup.targetHub?.name ?? 'Hub tiếp nhận';
      const noteText = dto.note?.trim()
        ? `Tài xế đã bàn giao hàng tại ${hubLabel} (chờ Hub xác nhận nhập kho): ${dto.note.trim()}`
        : `Tài xế đã bàn giao kiện hàng tại ${hubLabel}, đang chờ nhân viên Hub quét xác nhận nhập kho`;

      await queryRunner.manager.save(
        queryRunner.manager.create(OrderStatusHistory, {
          id: uuidv4(),
          orderId: order.id,
          status: OrderStatus.PICKED_UP,
          note: noteText,
          createdAt: now,
        }),
      );

      await queryRunner.commitTransaction();
      await this.invalidateDashboardCache();

      return this.findDriverPickupOne(task.id, driverUserId);
    } catch (err) {
      await queryRunner.rollbackTransaction();
      throw err;
    } finally {
      await queryRunner.release();
    }
  }

  /**
   * POST /api/driver/pickups/:id/fail
   * ASSIGNED | PICKING_UP -> FAILED (activeOrderId = NULL) and reverts Order -> CONFIRMED (pickupDriverId = NULL).
   */
  async driverFailPickup(id: string, driverUserId: string, dto: FailPickupDto) {
    const trimmedReason = dto.failureReason?.trim();
    if (!trimmedReason) {
      throw new BadRequestException('Vui lòng nhập lý do lấy hàng thất bại');
    }

    const queryRunner = this.dataSource.createQueryRunner();
    await queryRunner.connect();
    await queryRunner.startTransaction();

    try {
      const lookup = await queryRunner.manager.findOne(PickupTask, { where: { id } });
      if (!lookup) {
        throw new NotFoundException(`Không tìm thấy nhiệm vụ lấy hàng với id=${id}`);
      }
      if (lookup.driverId !== driverUserId) {
        throw new ForbiddenException('Bạn không được phân công nhiệm vụ lấy hàng này');
      }

      const order = await queryRunner.manager.findOne(Order, {
        where: { id: lookup.orderId },
        lock: { mode: 'pessimistic_write' },
      });
      const task = await queryRunner.manager.findOne(PickupTask, {
        where: { id },
        lock: { mode: 'pessimistic_write' },
      });

      if (!task || !order) {
        throw new NotFoundException('Không tìm thấy nhiệm vụ hoặc đơn hàng liên quan');
      }

      if (
        task.status !== PickupTaskStatus.ASSIGNED &&
        task.status !== PickupTaskStatus.PICKING_UP
      ) {
        throw new ConflictException(
          `Không thể báo lấy hàng thất bại từ trạng thái ${task.status} (chỉ áp dụng cho ASSIGNED hoặc PICKING_UP)`,
        );
      }

      const now = new Date();
      task.status = PickupTaskStatus.FAILED;
      task.activeOrderId = null;
      task.failureReason = trimmedReason;
      task.updatedAt = now;
      await queryRunner.manager.save(task);

      order.status = OrderStatus.CONFIRMED;
      order.pickupDriverId = null;
      order.updatedAt = now;
      await queryRunner.manager.save(order);

      const noteText = dto.note?.trim()
        ? `Lấy hàng thất bại (${trimmedReason}) - ${dto.note.trim()}. Đơn quay về chờ điều phối gán tài xế mới.`
        : `Lấy hàng thất bại: ${trimmedReason}. Đơn quay về trạng thái CONFIRMED để điều phối phân công lại.`;

      await queryRunner.manager.save(
        queryRunner.manager.create(OrderStatusHistory, {
          id: uuidv4(),
          orderId: order.id,
          status: OrderStatus.CONFIRMED,
          note: noteText,
          createdAt: now,
        }),
      );

      await queryRunner.commitTransaction();
      await this.invalidateDashboardCache();

      return this.findDriverPickupOne(task.id, driverUserId);
    } catch (err) {
      await queryRunner.rollbackTransaction();
      throw err;
    } finally {
      await queryRunner.release();
    }
  }

  // ─────────────────────────────────────────────────────────────────────────────
  // FIRST-MILE CAPACITY TRACKING & VRP AUTO-DISPATCH
  // ─────────────────────────────────────────────────────────────────────────────

  /**
   * Computes real-time active first-mile pickup load (ASSIGNED, PICKING_UP, PICKED_UP)
   * per driver across `pickup_tasks` joined with `orders`.
   */
  async computeDriverPickupLoadMap(
    manager: EntityManager | null,
    driverIds: string[],
  ): Promise<Map<string, DriverPickupLoad>> {
    const result = new Map<string, DriverPickupLoad>();
    const unique = Array.from(new Set(driverIds.filter(Boolean)));
    if (unique.length === 0) return result;

    const qb =
      manager && typeof manager.createQueryBuilder === 'function'
        ? manager.createQueryBuilder(PickupTask, 'task')
        : typeof this.pickupTaskRepo?.createQueryBuilder === 'function'
          ? this.pickupTaskRepo.createQueryBuilder('task')
          : null;

    if (!qb) return result;

    const rows = await qb
      .innerJoin('task.order', 'order')
      .select('task.driverId', 'driverId')
      .addSelect('COUNT(task.id)', 'activePickupCount')
      .addSelect('COALESCE(SUM(order.weightKg), 0)', 'currentPickupWeightKg')
      .addSelect('COALESCE(SUM(order.volumeM3), 0)', 'currentPickupVolumeM3')
      .where('task.driverId IN (:...driverIds)', { driverIds: unique })
      .andWhere('task.status IN (:...statuses)', { statuses: CAPACITY_OCCUPYING_PICKUP_STATUSES })
      .groupBy('task.driverId')
      .getRawMany<{
        driverId: string;
        activePickupCount: string;
        currentPickupWeightKg: string;
        currentPickupVolumeM3: string;
      }>();

    for (const row of rows) {
      result.set(row.driverId, {
        activePickupCount: Number(row.activePickupCount) || 0,
        currentPickupWeightKg: round2(Number(row.currentPickupWeightKg) || 0),
        currentPickupVolumeM3: round3(Number(row.currentPickupVolumeM3) || 0),
      });
    }

    return result;
  }

  private async loadZonesAndDriverMapping(): Promise<{
    zones: Zone[];
    zoneById: Map<string, Zone>;
    driverZoneIdsMap: Map<string, string[]>;
  }> {
    const [zones, zoneDrivers] = await Promise.all([
      this.zoneRepo ? this.zoneRepo.find() : Promise.resolve([]),
      this.zoneDriverRepo ? this.zoneDriverRepo.find() : Promise.resolve([]),
    ]);

    const zoneById = new Map<string, Zone>(zones.map((z) => [z.id, z]));
    const driverZoneIdsMap = new Map<string, string[]>();
    for (const zd of zoneDrivers) {
      const list = driverZoneIdsMap.get(zd.driverId) ?? [];
      if (!list.includes(zd.zoneId)) list.push(zd.zoneId);
      driverZoneIdsMap.set(zd.driverId, list);
    }

    return { zones, zoneById, driverZoneIdsMap };
  }

  private async loadDriversForHub(depotId?: string): Promise<{
    drivers: Driver[];
    targetHub: Depot | null;
  }> {
    let targetHub: Depot | null = null;
    if (depotId?.trim()) {
      targetHub = await this.depotRepo.findOne({ where: { id: depotId.trim() } });
      if (!targetHub) {
        throw new NotFoundException(`Không tìm thấy Hub với id=${depotId}`);
      }
      const hubDrivers = await this.driverRepo.find({
        where: { depotId: targetHub.id },
        relations: ['depot'],
      });
      if (hubDrivers.length > 0) {
        return { drivers: hubDrivers, targetHub };
      }
      // Fallback to drivers in the same region if Hub has no directly attached drivers
      if (targetHub.regionId) {
        const allDrivers = await this.driverRepo.find({ relations: ['depot'] });
        const regionDrivers = allDrivers.filter(
          (d) => !d.depot || d.depot.regionId === targetHub!.regionId,
        );
        return { drivers: regionDrivers, targetHub };
      }
      return { drivers: [], targetHub };
    }

    const allDrivers = await this.driverRepo.find({ relations: ['depot'] });
    return { drivers: allDrivers, targetHub: null };
  }

  /**
   * GET /api/pickups/available-drivers
   * Lists drivers with real-time remaining pickup capacity, active pickup count, zone tags,
   * and whether each driver can accept an order of the requested weight/volume/location.
   */
  async findAvailableDrivers(query: QueryAvailableDriversDto) {
    const { drivers, targetHub } = await this.loadDriversForHub(query.depotId);
    const { zones, zoneById, driverZoneIdsMap } = await this.loadZonesAndDriverMapping();

    const detectedZone = isValidCoordinate(query.pickupLat, query.pickupLng)
      ? findZoneForPoint(Number(query.pickupLat), Number(query.pickupLng), zones)
      : null;

    const driverIds = drivers.map((d) => d.userId);
    const [userMap, loadMap] = await Promise.all([
      this.loadDriverUserMap(driverIds),
      this.computeDriverPickupLoadMap(null, driverIds),
    ]);

    const requiredWeightKg = Number(query.weightKg ?? 0);
    const requiredVolumeM3 = Number(query.volumeM3 ?? 0);

    const items: AvailablePickupDriverItem[] = drivers.map((d) => {
      const user = userMap.get(d.userId);
      const load = loadMap.get(d.userId) ?? {
        activePickupCount: 0,
        currentPickupWeightKg: 0,
        currentPickupVolumeM3: 0,
      };
      const maxWeightKg = round2(Number(d.maxWeightKg ?? 0));
      const maxVolumeM3 = round3(Number(d.maxVolumeM3 ?? 0));
      const remainingWeightKg = round2(Math.max(0, maxWeightKg - load.currentPickupWeightKg));
      const remainingVolumeM3 =
        maxVolumeM3 > 0 ? round3(Math.max(0, maxVolumeM3 - load.currentPickupVolumeM3)) : 0;

      const zoneIds = driverZoneIdsMap.get(d.userId) ?? [];
      const zoneNames = zoneIds
        .map((zid) => zoneById.get(zid)?.name)
        .filter((name): name is string => Boolean(name));
      const isPreferredZone = Boolean(detectedZone && zoneIds.includes(detectedZone.id));

      let canAccept = true;
      let unavailableReason: string | null = null;

      if (!user || user.status !== UserStatus.ACTIVE) {
        canAccept = false;
        unavailableReason = `Tài khoản tài xế không hoạt động (${user?.status ?? 'UNKNOWN'})`;
      } else if (d.currentShiftStatus === String(DriverShiftStatus.BUSY)) {
        canAccept = false;
        unavailableReason = 'Đang bận giao tuyến (BUSY)';
      } else if (d.currentShiftStatus === String(DriverShiftStatus.OFFLINE)) {
        canAccept = false;
        unavailableReason = 'Chưa mở ca làm việc (OFFLINE)';
      } else if (maxWeightKg <= 0) {
        canAccept = false;
        unavailableReason = 'Xe chưa cấu hình tải trọng';
      } else if (requiredWeightKg > 0 && requiredWeightKg > remainingWeightKg + 0.001) {
        canAccept = false;
        unavailableReason = `Không đủ tải trọng (trống ${remainingWeightKg} kg / cần ${requiredWeightKg} kg)`;
      } else if (
        requiredVolumeM3 > 0 &&
        maxVolumeM3 > 0 &&
        requiredVolumeM3 > remainingVolumeM3 + 0.0001
      ) {
        canAccept = false;
        unavailableReason = `Không đủ thể tích (trống ${remainingVolumeM3} m³ / cần ${requiredVolumeM3} m³)`;
      }

      return {
        userId: d.userId,
        fullName: user?.fullName ?? 'Tài xế',
        phone: user?.phone ?? '',
        licensePlate: d.licensePlate,
        vehicleType: d.vehicleType,
        depotId: d.depotId,
        depotName: d.depot?.name ?? targetHub?.name ?? null,
        currentShiftStatus: d.currentShiftStatus,
        zoneIds,
        zoneNames,
        isPreferredZone,
        activePickupCount: load.activePickupCount,
        currentPickupWeightKg: load.currentPickupWeightKg,
        maxWeightKg,
        remainingWeightKg,
        currentPickupVolumeM3: load.currentPickupVolumeM3,
        maxVolumeM3,
        remainingVolumeM3,
        canAccept,
        unavailableReason,
      };
    });

    const isShiftActive = (status: string) =>
      status === String(DriverShiftStatus.ONLINE_READY) ||
      status === String(DriverShiftStatus.ON_DUTY);

    items.sort((a, b) => {
      if (a.canAccept !== b.canAccept) return a.canAccept ? -1 : 1;
      if (a.isPreferredZone !== b.isPreferredZone) return a.isPreferredZone ? -1 : 1;
      const aActive = isShiftActive(a.currentShiftStatus);
      const bActive = isShiftActive(b.currentShiftStatus);
      if (aActive !== bActive) return aActive ? -1 : 1;
      if (b.remainingWeightKg !== a.remainingWeightKg) {
        return b.remainingWeightKg - a.remainingWeightKg;
      }
      return a.fullName.localeCompare(b.fullName);
    });

    return {
      depotId: targetHub?.id ?? query.depotId ?? null,
      depotName: targetHub?.name ?? null,
      detectedZone: detectedZone ? { id: detectedZone.id, name: detectedZone.name } : null,
      total: items.length,
      availableCount: items.filter((d) => d.canAccept).length,
      data: items,
    };
  }

  private packOrdersIntoBatches(
    base: Omit<PickupBatchStop, 'batchId' | 'orders' | 'totalWeightKg' | 'totalVolumeM3'>,
    orders: Order[],
    maxWeightKg: number,
    maxVolumeM3: number,
    batchIdPrefix: string,
  ): PickupBatchStop[] {
    if (orders.length === 0) return [];
    const totalW = round2(orders.reduce((s, o) => s + Number(o.weightKg), 0));
    const totalV = round3(orders.reduce((s, o) => s + Number(o.volumeM3 ?? 0), 0));

    if (totalW <= maxWeightKg + 0.001 && (maxVolumeM3 <= 0 || totalV <= maxVolumeM3 + 0.0001)) {
      return [
        {
          ...base,
          batchId: `${batchIdPrefix}-0`,
          orders: [...orders],
          totalWeightKg: totalW,
          totalVolumeM3: totalV,
        },
      ];
    }

    // First-Fit Decreasing (FFD) sub-batching when a Shop's total exceeds the largest vehicle's capacity
    const sorted = [...orders].sort((a, b) => Number(b.weightKg) - Number(a.weightKg));
    const bins: Array<{ orders: Order[]; weightKg: number; volumeM3: number }> = [];

    for (const order of sorted) {
      const w = Number(order.weightKg);
      const v = Number(order.volumeM3 ?? 0);
      let placed = false;
      for (const bin of bins) {
        const weightFits = bin.weightKg + w <= maxWeightKg + 0.001;
        const volumeFits = maxVolumeM3 <= 0 || bin.volumeM3 + v <= maxVolumeM3 + 0.0001;
        if (weightFits && volumeFits) {
          bin.orders.push(order);
          bin.weightKg = round2(bin.weightKg + w);
          bin.volumeM3 = round3(bin.volumeM3 + v);
          placed = true;
          break;
        }
      }
      if (!placed) {
        bins.push({ orders: [order], weightKg: round2(w), volumeM3: round3(v) });
      }
    }

    return bins.map((bin, idx) => ({
      ...base,
      batchId: `${batchIdPrefix}-${idx}`,
      orders: bin.orders,
      totalWeightKg: bin.weightKg,
      totalVolumeM3: bin.volumeM3,
    }));
  }

  private groupOrdersIntoShopBatches(
    orders: Order[],
    zones: Zone[],
    maxSingleVehicleWeight: number,
    maxSingleVehicleVolume: number,
    unassignedOut: AutoAssignUnassignedOrder[],
  ): PickupBatchStop[] {
    interface ShopGroupAcc {
      shopKey: string;
      customerId: string | null;
      normalizedAddress: string;
      normalizedPhone: string;
      shopName: string;
      shopPhone: string | null;
      pickupAddress: string;
      latitude: number;
      longitude: number;
      zoneId: string | null;
      zoneName: string | null;
      orders: Order[];
    }

    const groups: ShopGroupAcc[] = [];

    for (const order of orders) {
      const lat = Number(order.pickupLatitude);
      const lng = Number(order.pickupLongitude);
      const normAddr = normalizeTextKey(order.pickupAddress);
      const normPhone = normalizeTextKey(order.senderPhone || order.customer?.phone);
      const customerId = order.customerId || null;
      const detectedZone = findZoneForPoint(lat, lng, zones);

      let matchedGroup: ShopGroupAcc | null = null;
      for (const g of groups) {
        const distKm = haversineKm(g.latitude, g.longitude, lat, lng);
        const sameRadius = distKm <= SHOP_GROUP_RADIUS_KM;
        const sameCustomer = Boolean(customerId && g.customerId && customerId === g.customerId);
        const sameAddress = Boolean(
          normAddr && g.normalizedAddress && normAddr === g.normalizedAddress,
        );
        const samePhone = Boolean(
          normPhone && g.normalizedPhone && normPhone === g.normalizedPhone,
        );

        if (sameRadius || (sameCustomer && sameAddress) || (sameAddress && samePhone)) {
          matchedGroup = g;
          break;
        }
      }

      if (matchedGroup) {
        matchedGroup.orders.push(order);
        const count = matchedGroup.orders.length;
        matchedGroup.latitude = (matchedGroup.latitude * (count - 1) + lat) / count;
        matchedGroup.longitude = (matchedGroup.longitude * (count - 1) + lng) / count;
      } else {
        groups.push({
          shopKey: `shop-${groups.length + 1}`,
          customerId,
          normalizedAddress: normAddr,
          normalizedPhone: normPhone,
          shopName: order.senderName || order.customer?.fullName || 'Shop gửi hàng',
          shopPhone: order.senderPhone || order.customer?.phone || null,
          pickupAddress: order.pickupAddress || 'Địa chỉ lấy hàng',
          latitude: lat,
          longitude: lng,
          zoneId: detectedZone?.id ?? null,
          zoneName: detectedZone?.name ?? null,
          orders: [order],
        });
      }
    }

    const batches: PickupBatchStop[] = [];
    for (const group of groups) {
      const feasibleGroupOrders: Order[] = [];
      for (const order of group.orders) {
        const w = Number(order.weightKg);
        const v = Number(order.volumeM3 ?? 0);
        if (w > maxSingleVehicleWeight + 0.001) {
          unassignedOut.push({
            orderId: order.id,
            code: order.code,
            senderName: order.senderName || order.customer?.fullName || null,
            pickupAddress: order.pickupAddress,
            weightKg: w,
            reason: `Khối lượng đơn (${w} kg) vượt quá tải trọng còn trống lớn nhất của đội xe (${maxSingleVehicleWeight} kg)`,
          });
        } else if (maxSingleVehicleVolume > 0 && v > maxSingleVehicleVolume + 0.0001) {
          unassignedOut.push({
            orderId: order.id,
            code: order.code,
            senderName: order.senderName || order.customer?.fullName || null,
            pickupAddress: order.pickupAddress,
            weightKg: w,
            reason: `Thể tích đơn (${v} m³) vượt quá thể tích còn trống lớn nhất của đội xe (${maxSingleVehicleVolume} m³)`,
          });
        } else {
          feasibleGroupOrders.push(order);
        }
      }

      if (feasibleGroupOrders.length === 0) continue;

      const subBatches = this.packOrdersIntoBatches(
        {
          shopKey: group.shopKey,
          shopName: group.shopName,
          shopPhone: group.shopPhone,
          pickupAddress: group.pickupAddress,
          latitude: group.latitude,
          longitude: group.longitude,
          zoneId: group.zoneId,
          zoneName: group.zoneName,
        },
        feasibleGroupOrders,
        maxSingleVehicleWeight,
        maxSingleVehicleVolume,
        group.shopKey,
      );
      batches.push(...subBatches);
    }

    return batches;
  }

  /**
   * POST /api/pickups/auto-assign/preview
   * Read-only First-Mile VRP Auto-Dispatch preview:
   * - Groups orders at the same Shop (<= 50m / same address) into 1 stop, sub-batching if oversized.
   * - Prioritizes drivers in the same Zone (Round 1), then falls back to remaining Hub drivers (Round 2).
   * - Enforces real-time remaining weight/volume capacity across active pickup tasks.
   * - Optimizes each driver's visit order with Shared `PureCvrpSolver` (OSRM + Haversine fallback).
   */
  async autoAssignPreview(dto: AutoAssignPreviewDto): Promise<AutoAssignPreviewResponse> {
    const requestedOrderIds = dto.orderIds?.length
      ? Array.from(new Set(dto.orderIds.filter(Boolean)))
      : [];

    let candidateOrders: Order[] = [];
    const unassignedOrders: AutoAssignUnassignedOrder[] = [];

    if (requestedOrderIds.length > 0) {
      const fetched = await this.orderRepo.find({
        where: { id: In(requestedOrderIds) },
        relations: ['pickupDepot', 'depot', 'customer'],
      });
      const fetchedMap = new Map(fetched.map((o) => [o.id, o]));

      for (const reqId of requestedOrderIds) {
        const order = fetchedMap.get(reqId);
        if (!order) {
          unassignedOrders.push({
            orderId: reqId,
            code: reqId,
            senderName: null,
            pickupAddress: null,
            weightKg: 0,
            reason: 'Không tìm thấy đơn hàng trong hệ thống',
          });
          continue;
        }
        if (order.pickupMethod !== PickupMethod.DOOR_PICKUP) {
          unassignedOrders.push({
            orderId: order.id,
            code: order.code,
            senderName: order.senderName || order.customer?.fullName || null,
            pickupAddress: order.pickupAddress,
            weightKg: Number(order.weightKg ?? 0),
            reason:
              'Đơn hình thức khách tự gửi tại Hub (DROP_OFF_AT_HUB), không cần tài xế lấy hàng',
          });
          continue;
        }
        if (order.status !== OrderStatus.CONFIRMED) {
          unassignedOrders.push({
            orderId: order.id,
            code: order.code,
            senderName: order.senderName || order.customer?.fullName || null,
            pickupAddress: order.pickupAddress,
            weightKg: Number(order.weightKg ?? 0),
            reason: `Đơn đang ở trạng thái ${order.status}, chỉ tự động điều phối đơn ở trạng thái CONFIRMED`,
          });
          continue;
        }
        candidateOrders.push(order);
      }
    } else {
      const qb = this.orderRepo
        .createQueryBuilder('order')
        .leftJoinAndSelect('order.pickupDepot', 'pickupDepot')
        .leftJoinAndSelect('order.depot', 'depot')
        .leftJoinAndSelect('order.customer', 'customer')
        .where('order.status = :status', { status: OrderStatus.CONFIRMED })
        .andWhere('order.pickupMethod = :method', { method: PickupMethod.DOOR_PICKUP });

      if (dto.depotId?.trim()) {
        qb.andWhere(
          '(order.pickupDepotId = :depotId OR (order.pickupDepotId IS NULL AND order.depotId = :depotId))',
          { depotId: dto.depotId.trim() },
        );
      }

      qb.orderBy('order.createdAt', 'ASC');
      candidateOrders = await qb.getMany();
    }

    // Filter out any orders that already have an active PickupTask
    const candidateIds = candidateOrders.map((o) => o.id);
    const activeTasks = candidateIds.length
      ? await this.pickupTaskRepo.find({
          where: { activeOrderId: In(candidateIds) },
        })
      : [];
    const activeOrderIdSet = new Set(activeTasks.map((t) => t.activeOrderId).filter(Boolean));

    const ordersByHubId = new Map<string, Order[]>();
    const totalInputOrders =
      requestedOrderIds.length > 0 ? requestedOrderIds.length : candidateOrders.length;

    for (const order of candidateOrders) {
      if (activeOrderIdSet.has(order.id)) {
        unassignedOrders.push({
          orderId: order.id,
          code: order.code,
          senderName: order.senderName || order.customer?.fullName || null,
          pickupAddress: order.pickupAddress,
          weightKg: Number(order.weightKg ?? 0),
          reason: 'Đơn đã có nhiệm vụ lấy hàng đang hoạt động',
        });
        continue;
      }

      const weightKg = Number(order.weightKg ?? 0);
      if (!Number.isFinite(weightKg) || weightKg <= 0) {
        unassignedOrders.push({
          orderId: order.id,
          code: order.code,
          senderName: order.senderName || order.customer?.fullName || null,
          pickupAddress: order.pickupAddress,
          weightKg: 0,
          reason: 'Khối lượng đơn hàng không hợp lệ (<= 0 kg)',
        });
        continue;
      }

      if (!isValidCoordinate(order.pickupLatitude, order.pickupLongitude)) {
        unassignedOrders.push({
          orderId: order.id,
          code: order.code,
          senderName: order.senderName || order.customer?.fullName || null,
          pickupAddress: order.pickupAddress,
          weightKg,
          reason: 'Thiếu tọa độ điểm lấy hàng (pickupLatitude / pickupLongitude)',
        });
        continue;
      }

      const resolvedHubId = order.pickupDepotId || dto.depotId?.trim() || order.depotId || null;
      if (!resolvedHubId) {
        unassignedOrders.push({
          orderId: order.id,
          code: order.code,
          senderName: order.senderName || order.customer?.fullName || null,
          pickupAddress: order.pickupAddress,
          weightKg,
          reason: 'Đơn chưa được gán Hub tiếp nhận lấy hàng',
        });
        continue;
      }

      const list = ordersByHubId.get(resolvedHubId) ?? [];
      list.push(order);
      ordersByHubId.set(resolvedHubId, list);
    }

    if (ordersByHubId.size === 0) {
      return {
        summary: {
          totalOrders: totalInputOrders,
          assignedOrdersCount: 0,
          unassignedOrdersCount: unassignedOrders.length,
          driversUsedCount: 0,
          totalEstimatedDistanceKm: 0,
        },
        plans: [],
        unassignedOrders,
      };
    }

    const { zones, zoneById, driverZoneIdsMap } = await this.loadZonesAndDriverMapping();
    const plans: AutoAssignDriverPlan[] = [];

    for (const [hubId, hubOrders] of ordersByHubId.entries()) {
      const hub = await this.depotRepo.findOne({ where: { id: hubId } });
      if (!hub || !isValidCoordinate(hub.latitude, hub.longitude)) {
        for (const o of hubOrders) {
          unassignedOrders.push({
            orderId: o.id,
            code: o.code,
            senderName: o.senderName || o.customer?.fullName || null,
            pickupAddress: o.pickupAddress,
            weightKg: Number(o.weightKg),
            reason: 'Hub tiếp nhận không tồn tại hoặc thiếu tọa độ GPS',
          });
        }
        continue;
      }

      const { drivers: rawHubDrivers } = await this.loadDriversForHub(hub.id);
      const driverIds = rawHubDrivers.map((d) => d.userId);
      const [userMap, loadMap] = await Promise.all([
        this.loadDriverUserMap(driverIds),
        this.computeDriverPickupLoadMap(null, driverIds),
      ]);

      interface MutableDriverState {
        driver: Driver;
        user: User;
        zoneIds: string[];
        zoneNames: string[];
        activePickupCount: number;
        currentPickupWeightKg: number;
        currentPickupVolumeM3: number;
        maxWeightKg: number;
        maxVolumeM3: number;
        remainingWeightKg: number;
        remainingVolumeM3: number;
        assignedBatches: PickupBatchStop[];
      }

      const driverStates: MutableDriverState[] = [];
      for (const d of rawHubDrivers) {
        const user = userMap.get(d.userId);
        if (!user || user.status !== UserStatus.ACTIVE) continue;
        if (d.currentShiftStatus !== String(DriverShiftStatus.ONLINE_READY)) continue;

        const maxWeightKg = round2(Number(d.maxWeightKg ?? 0));
        if (maxWeightKg <= 0) continue;

        const maxVolumeM3 = round3(Number(d.maxVolumeM3 ?? 0));
        const load = loadMap.get(d.userId) ?? {
          activePickupCount: 0,
          currentPickupWeightKg: 0,
          currentPickupVolumeM3: 0,
        };
        const remainingWeightKg = round2(Math.max(0, maxWeightKg - load.currentPickupWeightKg));
        const remainingVolumeM3 =
          maxVolumeM3 > 0 ? round3(Math.max(0, maxVolumeM3 - load.currentPickupVolumeM3)) : 0;

        if (remainingWeightKg <= 0.001) continue;

        const zIds = driverZoneIdsMap.get(d.userId) ?? [];
        const zNames = zIds
          .map((zid) => zoneById.get(zid)?.name)
          .filter((n): n is string => Boolean(n));

        driverStates.push({
          driver: d,
          user,
          zoneIds: zIds,
          zoneNames: zNames,
          activePickupCount: load.activePickupCount,
          currentPickupWeightKg: load.currentPickupWeightKg,
          currentPickupVolumeM3: load.currentPickupVolumeM3,
          maxWeightKg,
          maxVolumeM3,
          remainingWeightKg,
          remainingVolumeM3,
          assignedBatches: [],
        });
      }

      if (driverStates.length === 0) {
        for (const o of hubOrders) {
          unassignedOrders.push({
            orderId: o.id,
            code: o.code,
            senderName: o.senderName || o.customer?.fullName || null,
            pickupAddress: o.pickupAddress,
            weightKg: Number(o.weightKg),
            reason: `Hub ${hub.name} không có tài xế khả dụng hoặc toàn bộ tài xế đã đầy tải`,
          });
        }
        continue;
      }

      const maxSingleVehicleWeight = Math.max(...driverStates.map((ds) => ds.remainingWeightKg));
      const allDriversHaveVolume = driverStates.every((ds) => ds.maxVolumeM3 > 0);
      const maxSingleVehicleVolume = allDriversHaveVolume
        ? Math.max(...driverStates.map((ds) => ds.remainingVolumeM3))
        : 0;

      const batches = this.groupOrdersIntoShopBatches(
        hubOrders,
        zones,
        maxSingleVehicleWeight,
        maxSingleVehicleVolume,
        unassignedOrders,
      );

      if (batches.length === 0) continue;

      const hubDepot: PureCvrpDepot = {
        id: hub.id,
        name: hub.name,
        latitude: Number(hub.latitude),
        longitude: Number(hub.longitude),
      };

      const driverStateById = new Map(driverStates.map((ds) => [ds.driver.userId, ds]));
      const assignedBatchIds = new Set<string>();

      const runSolverRound = async (
        roundBatches: PickupBatchStop[],
        roundDrivers: MutableDriverState[],
      ) => {
        if (roundBatches.length === 0 || roundDrivers.length === 0) return;

        const batchById = new Map(roundBatches.map((b) => [b.batchId, b]));
        const pureStops: PureCvrpStop[] = roundBatches.map((b) => ({
          id: b.batchId,
          code: b.shopName,
          latitude: b.latitude,
          longitude: b.longitude,
          weightKg: b.totalWeightKg,
          volumeM3: b.totalVolumeM3,
          zoneId: b.zoneId,
        }));
        const pureVehicles: PureCvrpVehicle[] = roundDrivers.map((ds) => ({
          driverId: ds.driver.userId,
          vehicleType: ds.driver.vehicleType,
          maxWeightKg: ds.remainingWeightKg,
          maxVolumeM3: ds.maxVolumeM3 > 0 ? ds.remainingVolumeM3 : 0,
          zoneIds: ds.zoneIds,
        }));

        const solved = await this.pureCvrpSolver.solve(hubDepot, pureStops, pureVehicles, {
          segregateHeavyOrders: false,
          enforceVolumeInPacking: true,
          fetchRouteGeometry: false,
        });

        for (const route of solved.routes) {
          const ds = driverStateById.get(route.driverId);
          if (!ds) continue;
          for (const stop of route.stops) {
            const batch = batchById.get(stop.stopId);
            if (!batch || assignedBatchIds.has(batch.batchId)) continue;
            assignedBatchIds.add(batch.batchId);
            ds.assignedBatches.push(batch);
            ds.remainingWeightKg = round2(Math.max(0, ds.remainingWeightKg - batch.totalWeightKg));
            if (ds.maxVolumeM3 > 0) {
              ds.remainingVolumeM3 = round3(
                Math.max(0, ds.remainingVolumeM3 - batch.totalVolumeM3),
              );
            }
          }
        }
      };

      // ── ROUND 1: Zone Priority ─────────────────────────────────────────────
      const batchesByZone = new Map<string, PickupBatchStop[]>();
      for (const batch of batches) {
        if (batch.zoneId) {
          const list = batchesByZone.get(batch.zoneId) ?? [];
          list.push(batch);
          batchesByZone.set(batch.zoneId, list);
        }
      }

      for (const [zoneId, zoneBatches] of batchesByZone.entries()) {
        const zoneDrivers = driverStates.filter(
          (ds) => ds.zoneIds.includes(zoneId) && ds.remainingWeightKg > 0.001,
        );
        if (zoneDrivers.length === 0) continue;
        await runSolverRound(zoneBatches, zoneDrivers);
      }

      // ── ROUND 2: Hub Fallback for Unassigned / Cross-Zone Batches ──────────
      const leftoverRaw = batches.filter((b) => !assignedBatchIds.has(b.batchId));
      const fallbackDrivers = driverStates.filter((ds) => ds.remainingWeightKg > 0.001);

      if (leftoverRaw.length > 0 && fallbackDrivers.length > 0) {
        const maxFallbackWeight = Math.max(...fallbackDrivers.map((ds) => ds.remainingWeightKg));
        const allFallbackHaveVolume = fallbackDrivers.every((ds) => ds.maxVolumeM3 > 0);
        const maxFallbackVolume = allFallbackHaveVolume
          ? Math.max(...fallbackDrivers.map((ds) => ds.remainingVolumeM3))
          : 0;

        // Re-split oversized leftover multi-order batches if remaining vehicle capacities shrank in Round 1
        const fallbackBatches: PickupBatchStop[] = [];
        for (const batch of leftoverRaw) {
          if (batch.totalWeightKg <= maxFallbackWeight + 0.001 || batch.orders.length <= 1) {
            fallbackBatches.push(batch);
          } else {
            const fitOrders = batch.orders.filter(
              (o) => Number(o.weightKg) <= maxFallbackWeight + 0.001,
            );
            const tooHeavyOrders = batch.orders.filter(
              (o) => Number(o.weightKg) > maxFallbackWeight + 0.001,
            );
            for (const heavy of tooHeavyOrders) {
              unassignedOrders.push({
                orderId: heavy.id,
                code: heavy.code,
                senderName: heavy.senderName || heavy.customer?.fullName || null,
                pickupAddress: heavy.pickupAddress,
                weightKg: Number(heavy.weightKg),
                reason: `Đội xe Hub ${hub.name} không còn xe đủ tải trọng còn trống (${maxFallbackWeight} kg) cho đơn nặng ${Number(heavy.weightKg)} kg`,
              });
            }
            if (fitOrders.length > 0) {
              const resplit = this.packOrdersIntoBatches(
                {
                  shopKey: batch.shopKey,
                  shopName: batch.shopName,
                  shopPhone: batch.shopPhone,
                  pickupAddress: batch.pickupAddress,
                  latitude: batch.latitude,
                  longitude: batch.longitude,
                  zoneId: batch.zoneId,
                  zoneName: batch.zoneName,
                },
                fitOrders,
                maxFallbackWeight,
                maxFallbackVolume,
                `${batch.batchId}-fb`,
              );
              fallbackBatches.push(...resplit);
            }
          }
        }

        await runSolverRound(fallbackBatches, fallbackDrivers);

        // Collect any orders still unassigned after Round 2
        for (const batch of fallbackBatches) {
          if (assignedBatchIds.has(batch.batchId)) continue;
          for (const order of batch.orders) {
            unassignedOrders.push({
              orderId: order.id,
              code: order.code,
              senderName: order.senderName || order.customer?.fullName || null,
              pickupAddress: order.pickupAddress,
              weightKg: Number(order.weightKg),
              reason: `Đội xe Hub ${hub.name} đã hết tải trọng khả dụng (đơn nặng ${Number(order.weightKg)} kg)`,
            });
          }
        }
      } else if (leftoverRaw.length > 0) {
        for (const batch of leftoverRaw) {
          for (const order of batch.orders) {
            unassignedOrders.push({
              orderId: order.id,
              code: order.code,
              senderName: order.senderName || order.customer?.fullName || null,
              pickupAddress: order.pickupAddress,
              weightKg: Number(order.weightKg),
              reason: `Đội xe Hub ${hub.name} đã đầy tải sau vòng điều phối theo Zone`,
            });
          }
        }
      }

      // ── Consolidate & Re-Optimize Final Visit Order per Driver ─────────────
      for (const ds of driverStates) {
        if (ds.assignedBatches.length === 0) continue;

        // Merge any sub-batches from the same Shop that ended up on the same driver
        const mergedByShopKey = new Map<string, PickupBatchStop>();
        for (const b of ds.assignedBatches) {
          const existing = mergedByShopKey.get(b.shopKey);
          if (existing) {
            existing.orders = [...existing.orders, ...b.orders];
            existing.totalWeightKg = round2(existing.totalWeightKg + b.totalWeightKg);
            existing.totalVolumeM3 = round3(existing.totalVolumeM3 + b.totalVolumeM3);
          } else {
            mergedByShopKey.set(b.shopKey, { ...b, orders: [...b.orders] });
          }
        }

        const consolidatedBatches = Array.from(mergedByShopKey.values());
        const pureStopsForDriver: PureCvrpStop[] = consolidatedBatches.map((b) => ({
          id: b.shopKey,
          code: b.shopName,
          latitude: b.latitude,
          longitude: b.longitude,
          weightKg: b.totalWeightKg,
          volumeM3: b.totalVolumeM3,
          zoneId: b.zoneId,
        }));

        const optimized = await this.pureCvrpSolver.optimizeSingleRoute(
          hubDepot,
          pureStopsForDriver,
        );
        const batchByShopKey = new Map(consolidatedBatches.map((b) => [b.shopKey, b]));

        const stops: AutoAssignStopPlan[] = optimized.orderedStopIds.map((shopKey, idx) => {
          const b = batchByShopKey.get(shopKey)!;
          return {
            sequenceNo: idx + 1,
            shopName: b.shopName,
            shopPhone: b.shopPhone,
            pickupAddress: b.pickupAddress,
            latitude: b.latitude,
            longitude: b.longitude,
            zoneId: b.zoneId,
            zoneName: b.zoneName,
            totalWeightKg: b.totalWeightKg,
            totalVolumeM3: b.totalVolumeM3,
            orders: b.orders.map((o) => ({
              id: o.id,
              code: o.code,
              itemName: o.itemName,
              weightKg: Number(o.weightKg),
              volumeM3: Number(o.volumeM3 ?? 0),
              codAmount: Number(o.codAmount ?? 0),
              senderName: o.senderName || o.customer?.fullName || null,
              senderPhone: o.senderPhone || o.customer?.phone || null,
            })),
          };
        });

        const addedWeightKg = round2(stops.reduce((s, st) => s + st.totalWeightKg, 0));
        const projectedWeightKg = round2(ds.currentPickupWeightKg + addedWeightKg);
        const remainingWeightKgAfter = round2(Math.max(0, ds.maxWeightKg - projectedWeightKg));
        const utilizationPercent =
          ds.maxWeightKg > 0
            ? Math.min(100, Math.round((projectedWeightKg / ds.maxWeightKg) * 100))
            : 0;

        const orderIds = stops.flatMap((st) => st.orders.map((o) => o.id));
        const matchedZoneNames = Array.from(
          new Set(
            stops
              .filter((st) => st.zoneId && ds.zoneIds.includes(st.zoneId) && st.zoneName)
              .map((st) => st.zoneName!),
          ),
        );

        plans.push({
          driverId: ds.driver.userId,
          driverName: ds.user.fullName,
          driverPhone: ds.user.phone,
          licensePlate: ds.driver.licensePlate,
          vehicleType: ds.driver.vehicleType,
          currentShiftStatus: ds.driver.currentShiftStatus,
          depotId: hub.id,
          depotName: hub.name,
          zoneIds: ds.zoneIds,
          zoneNames: ds.zoneNames,
          matchedZoneNames,
          activePickupCount: ds.activePickupCount,
          currentPickupWeightKg: ds.currentPickupWeightKg,
          addedWeightKg,
          projectedWeightKg,
          maxWeightKg: ds.maxWeightKg,
          remainingWeightKgAfter,
          utilizationPercent,
          estimatedDistanceKm: optimized.totalDistanceKm,
          estimatedTimeMin: optimized.totalEstimatedTimeMin,
          totalOrdersCount: orderIds.length,
          orderIds,
          stops,
        });
      }
    }

    plans.sort((a, b) => {
      if (a.depotName !== b.depotName) return a.depotName.localeCompare(b.depotName);
      return b.totalOrdersCount - a.totalOrdersCount;
    });

    const assignedOrdersCount = plans.reduce((s, p) => s + p.totalOrdersCount, 0);
    const totalEstimatedDistanceKm = round2(plans.reduce((s, p) => s + p.estimatedDistanceKm, 0));

    return {
      summary: {
        totalOrders: assignedOrdersCount + unassignedOrders.length,
        assignedOrdersCount,
        unassignedOrdersCount: unassignedOrders.length,
        driversUsedCount: plans.length,
        totalEstimatedDistanceKm,
      },
      plans,
      unassignedOrders,
    };
  }

  /**
   * POST /api/pickups/auto-assign/commit
   * Atomically commits confirmed first-mile auto-dispatch plans inside a single DB transaction.
   * Uses deterministic pessimistic locking (orders ASC -> drivers ASC) and re-validates all
   * status, availability, and capacity invariants before creating `pickup_tasks`.
   */
  async autoAssignCommit(dto: AutoAssignCommitDto, user: JwtPayload) {
    // 1. Validate unique orderIds across entire payload & merge duplicate driver entries
    const seenOrderIds = new Set<string>();
    const driverOrderMap = new Map<
      string,
      { driverId: string; orderIds: string[]; targetHubId?: string; note?: string }
    >();

    for (const item of dto.assignments) {
      const driverId = item.driverId.trim();
      const existing = driverOrderMap.get(driverId) ?? {
        driverId,
        orderIds: [],
        targetHubId: item.targetHubId?.trim() || undefined,
        note: item.note?.trim() || undefined,
      };
      if (!existing.targetHubId && item.targetHubId?.trim()) {
        existing.targetHubId = item.targetHubId.trim();
      }
      if (!existing.note && item.note?.trim()) {
        existing.note = item.note.trim();
      }
      for (const rawOrderId of item.orderIds) {
        const oid = rawOrderId.trim();
        if (!oid) {
          throw new BadRequestException('orderId không được để trống');
        }
        if (seenOrderIds.has(oid)) {
          throw new BadRequestException(`Đơn hàng ${oid} bị trùng lặp trong danh sách phân công`);
        }
        seenOrderIds.add(oid);
        existing.orderIds.push(oid);
      }
      driverOrderMap.set(driverId, existing);
    }

    const normalizedAssignments = Array.from(driverOrderMap.values());
    const sortedOrderIds = Array.from(seenOrderIds).sort();
    const sortedDriverIds = normalizedAssignments.map((a) => a.driverId).sort();

    if (sortedOrderIds.length === 0 || sortedDriverIds.length === 0) {
      throw new BadRequestException('Danh sách phân công trống');
    }

    const queryRunner = this.dataSource.createQueryRunner();
    await queryRunner.connect();
    await queryRunner.startTransaction();

    try {
      // 2. Canonical Lock Order Step A: Lock all Orders sorted ASC
      const lockedOrders = await queryRunner.manager
        .createQueryBuilder(Order, 'order')
        .setLock('pessimistic_write')
        .where('order.id IN (:...ids)', { ids: sortedOrderIds })
        .orderBy('order.id', 'ASC')
        .getMany();

      const orderMap = new Map(lockedOrders.map((o) => [o.id, o]));
      for (const oid of sortedOrderIds) {
        const order = orderMap.get(oid);
        if (!order) {
          throw new NotFoundException(`Không tìm thấy đơn hàng với id=${oid}`);
        }
        if (order.pickupMethod === PickupMethod.DROP_OFF_AT_HUB) {
          throw new BadRequestException(
            `Đơn ${order.code} là hình thức tự gửi Hub (DROP_OFF_AT_HUB), không thể phân công lấy hàng`,
          );
        }
        if (order.status !== OrderStatus.CONFIRMED) {
          throw new ConflictException(
            `Đơn ${order.code} đã đổi trạng thái (${order.status}), không thể tự động phân công. Vui lòng tính toán lại.`,
          );
        }
      }

      // 3. Guard against any existing active PickupTask on these orders
      const existingActiveTasks = await queryRunner.manager
        .createQueryBuilder(PickupTask, 'task')
        .setLock('pessimistic_write')
        .where('task.activeOrderId IN (:...ids)', { ids: sortedOrderIds })
        .getMany();

      if (existingActiveTasks.length > 0) {
        const conflictOrder = orderMap.get(existingActiveTasks[0].orderId);
        throw new ConflictException(
          `Đơn ${conflictOrder?.code ?? existingActiveTasks[0].orderId} đã có nhiệm vụ lấy hàng đang hoạt động (${existingActiveTasks[0].status})`,
        );
      }

      // 3b. Guard against orders in an active hub transfer
      if (typeof queryRunner.manager.find === 'function') {
        const activeTransfers = await queryRunner.manager.find(HubTransferItem, {
          where: { activeOrderId: In(sortedOrderIds) },
        });
        if (activeTransfers.length > 0) {
          const conflictOrder = orderMap.get(activeTransfers[0].orderId);
          throw new ConflictException(
            `Đơn ${conflictOrder?.code ?? activeTransfers[0].orderId} đang nằm trong chuyến trung chuyển liên kho hoạt động`,
          );
        }
      }

      // 4. Canonical Lock Order Step B: Lock all Drivers sorted ASC (without outer joins)
      const lockedDrivers = await queryRunner.manager
        .createQueryBuilder(Driver, 'driver')
        .setLock('pessimistic_write')
        .where('driver.userId IN (:...ids)', { ids: sortedDriverIds })
        .orderBy('driver.userId', 'ASC')
        .getMany();

      const driverMap = new Map(lockedDrivers.map((d) => [d.userId, d]));
      const driverUsers = await queryRunner.manager.find(User, {
        where: { id: In(sortedDriverIds) },
      });
      const driverUserMap = new Map(driverUsers.map((u) => [u.id, u]));

      // Preload all relevant Depots (driver depots + order depots + payload depots)
      const depotIdsToLoad = new Set<string>();
      if (dto.depotId?.trim()) depotIdsToLoad.add(dto.depotId.trim());
      for (const d of lockedDrivers) {
        if (d.depotId) depotIdsToLoad.add(d.depotId);
      }
      for (const o of lockedOrders) {
        if (o.pickupDepotId) depotIdsToLoad.add(o.pickupDepotId);
        if (o.depotId) depotIdsToLoad.add(o.depotId);
      }
      for (const a of normalizedAssignments) {
        if (a.targetHubId) depotIdsToLoad.add(a.targetHubId);
      }

      const depots =
        depotIdsToLoad.size > 0
          ? await queryRunner.manager.find(Depot, { where: { id: In(Array.from(depotIdsToLoad)) } })
          : [];
      const depotMap = new Map(depots.map((h) => [h.id, h]));

      // Load real-time active pickup loads inside the transaction
      const loadMap = await this.computeDriverPickupLoadMap(queryRunner.manager, sortedDriverIds);

      const now = new Date();
      const tasksToSave: PickupTask[] = [];
      const ordersToSave: Order[] = [];
      const historiesToSave: OrderStatusHistory[] = [];
      const commitSummary: Array<{
        driverId: string;
        driverName: string;
        assignedCount: number;
        addedWeightKg: number;
        orderCodes: string[];
      }> = [];

      // 5. Re-validate each driver's availability & real-time remaining capacity
      for (const group of normalizedAssignments) {
        const driver = driverMap.get(group.driverId);
        if (!driver) {
          throw new NotFoundException(`Không tìm thấy tài xế với id=${group.driverId}`);
        }
        const driverUser = driverUserMap.get(driver.userId);
        if (!driverUser) {
          throw new NotFoundException(`Không tìm thấy tài khoản tài xế với id=${group.driverId}`);
        }
        if (driverUser.status !== UserStatus.ACTIVE) {
          throw new BadRequestException(
            `Tài xế ${driverUser.fullName} hiện không hoạt động (${driverUser.status})`,
          );
        }
        if (driver.currentShiftStatus === String(DriverShiftStatus.BUSY)) {
          throw new ConflictException(
            `Tài xế ${driverUser.fullName} đang bận giao tuyến (BUSY), không thể phân công lấy hàng`,
          );
        }
        if (driver.currentShiftStatus === String(DriverShiftStatus.OFFLINE)) {
          throw new ConflictException(
            `Tài xế ${driverUser.fullName} đang ngoại tuyến (OFFLINE), không thể phân công lấy hàng`,
          );
        }

        const currentLoad = loadMap.get(driver.userId) ?? {
          activePickupCount: 0,
          currentPickupWeightKg: 0,
          currentPickupVolumeM3: 0,
        };
        const maxWeightKg = round2(Number(driver.maxWeightKg ?? 0));
        const maxVolumeM3 = round3(Number(driver.maxVolumeM3 ?? 0));
        const remainingWeightKg = round2(
          Math.max(0, maxWeightKg - currentLoad.currentPickupWeightKg),
        );
        const remainingVolumeM3 =
          maxVolumeM3 > 0
            ? round3(Math.max(0, maxVolumeM3 - currentLoad.currentPickupVolumeM3))
            : 0;

        const groupOrders = group.orderIds.map((oid) => orderMap.get(oid)!);
        const addedWeightKg = round2(groupOrders.reduce((s, o) => s + Number(o.weightKg ?? 0), 0));
        const addedVolumeM3 = round3(groupOrders.reduce((s, o) => s + Number(o.volumeM3 ?? 0), 0));

        if (addedWeightKg > remainingWeightKg + 0.001) {
          throw new ConflictException(
            `Tài xế ${driverUser.fullName} không đủ tải trọng ` +
              `(còn trống ${remainingWeightKg} kg / ${maxWeightKg} kg, tổng đơn mới ${addedWeightKg} kg). ` +
              `Vui lòng tính toán lại.`,
          );
        }

        if (maxVolumeM3 > 0 && addedVolumeM3 > remainingVolumeM3 + 0.0001) {
          throw new ConflictException(
            `Tài xế ${driverUser.fullName} không đủ thể tích ` +
              `(còn trống ${remainingVolumeM3} m³ / ${maxVolumeM3} m³, tổng đơn mới ${addedVolumeM3} m³). ` +
              `Vui lòng tính toán lại.`,
          );
        }

        const driverDepot = driver.depotId ? depotMap.get(driver.depotId) : null;
        const orderCodes: string[] = [];

        for (let idx = 0; idx < groupOrders.length; idx++) {
          const order = groupOrders[idx];
          const resolvedHubId =
            group.targetHubId ||
            dto.depotId?.trim() ||
            order.pickupDepotId ||
            driver.depotId ||
            order.depotId;
          if (!resolvedHubId) {
            throw new BadRequestException(`Không xác định được Hub đích cho đơn ${order.code}`);
          }
          const targetHub = depotMap.get(resolvedHubId);
          if (!targetHub) {
            throw new NotFoundException(`Không tìm thấy Hub đích với id=${resolvedHubId}`);
          }
          if (driverDepot && driverDepot.regionId !== targetHub.regionId) {
            throw new BadRequestException(
              `Tài xế ${driverUser.fullName} không thuộc cùng khu vực với Hub ${targetHub.name}`,
            );
          }

          // Stagger assignedAt by 1s per VRP stop order so MySQL TIMESTAMP preserves sequence without schema changes
          const taskAssignedAt = new Date(now.getTime() + idx * 1000);
          tasksToSave.push(
            queryRunner.manager.create(PickupTask, {
              id: uuidv4(),
              orderId: order.id,
              activeOrderId: order.id,
              driverId: driver.userId,
              targetHubId: targetHub.id,
              assignedBy: user.sub,
              status: PickupTaskStatus.ASSIGNED,
              pickupPhotoUrl: null,
              failureReason: null,
              assignedAt: taskAssignedAt,
              startedAt: null,
              pickedUpAt: null,
              handedOverAt: null,
              completedAt: null,
              createdAt: now,
              updatedAt: now,
            }),
          );

          order.status = OrderStatus.PICKUP_ASSIGNED;
          order.pickupDriverId = driver.userId;
          order.pickupDepotId = targetHub.id;
          order.dispatcherId = user.sub;
          order.updatedAt = now;
          ordersToSave.push(order);

          const noteText = group.note
            ? `Tự động điều phối (VRP) gán tài xế ${driverUser.fullName} (${driver.licensePlate}) lấy hàng về ${targetHub.name} (thứ tự #${idx + 1}): ${group.note}`
            : `Tự động điều phối (VRP) gán tài xế ${driverUser.fullName} (${driver.licensePlate}) lấy hàng về ${targetHub.name} (thứ tự #${idx + 1})`;

          historiesToSave.push(
            queryRunner.manager.create(OrderStatusHistory, {
              id: uuidv4(),
              orderId: order.id,
              status: OrderStatus.PICKUP_ASSIGNED,
              note: noteText,
              createdAt: now,
            }),
          );

          orderCodes.push(order.code);
        }

        commitSummary.push({
          driverId: driver.userId,
          driverName: driverUser.fullName,
          assignedCount: groupOrders.length,
          addedWeightKg,
          orderCodes,
        });
      }

      if (
        typeof queryRunner.manager.insert === 'function' &&
        typeof queryRunner.manager.update === 'function'
      ) {
        if (tasksToSave.length > 0) {
          await queryRunner.manager.insert(PickupTask, tasksToSave);
        }
        // Bulk update orders grouped by (pickupDriverId, pickupDepotId) to avoid N individual UPDATEs
        const orderUpdateGroups = new Map<
          string,
          { driverId: string | null; hubId: string | null; ids: string[] }
        >();
        for (const ord of ordersToSave) {
          const key = `${ord.pickupDriverId ?? ''}:${ord.pickupDepotId ?? ''}`;
          const grp = orderUpdateGroups.get(key) ?? {
            driverId: ord.pickupDriverId ?? null,
            hubId: ord.pickupDepotId ?? null,
            ids: [],
          };
          grp.ids.push(ord.id);
          orderUpdateGroups.set(key, grp);
        }
        for (const grp of orderUpdateGroups.values()) {
          await queryRunner.manager.update(
            Order,
            { id: In(grp.ids) },
            {
              status: OrderStatus.PICKUP_ASSIGNED,
              pickupDriverId: grp.driverId,
              pickupDepotId: grp.hubId,
              dispatcherId: user.sub,
              updatedAt: now,
            },
          );
        }
        if (historiesToSave.length > 0) {
          await queryRunner.manager.insert(OrderStatusHistory, historiesToSave);
        }
      } else {
        await queryRunner.manager.save(PickupTask, tasksToSave);
        await queryRunner.manager.save(Order, ordersToSave);
        await queryRunner.manager.save(OrderStatusHistory, historiesToSave);
      }

      await queryRunner.commitTransaction();
      await this.invalidateDashboardCache();

      return {
        success: true,
        totalAssignedOrders: ordersToSave.length,
        driversUsedCount: commitSummary.length,
        createdTasksCount: tasksToSave.length,
        assignments: commitSummary,
      };
    } catch (err) {
      await queryRunner.rollbackTransaction();
      if (this.isDuplicateEntryError(err)) {
        throw new ConflictException(
          'Một hoặc nhiều đơn hàng đã được phân công nhiệm vụ lấy hàng trước đó. Vui lòng tính toán lại.',
        );
      }
      throw err;
    } finally {
      await queryRunner.release();
    }
  }
}
