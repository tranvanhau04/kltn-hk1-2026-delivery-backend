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
import { Brackets, DataSource, In, Repository } from 'typeorm';
import { v4 as uuidv4 } from 'uuid';
import { Order, OrderStatus, PickupMethod } from '../entities/order.entity';
import { OrderStatusHistory } from '../entities/order-status-history.entity';
import { PickupTask, PickupTaskStatus } from '../entities/pickup-task.entity';
import { Driver, DriverShiftStatus } from '../entities/driver.entity';
import { Depot } from '../entities/depot.entity';
import { User, UserStatus } from '../entities/user.entity';
import type { JwtPayload } from '../auth/interfaces/jwt-payload.interface';
import { S3Service } from '../s3/s3.service';
import { validateImageDetailed } from '../stops/utils/validate-image-magic';
import { ConfirmOrderDto } from './dto/confirm-order.dto';
import { AssignPickupDto } from './dto/assign-pickup.dto';
import { CancelPickupDto } from './dto/cancel-pickup.dto';
import {
  QueryDriverPickupsDto,
  QueryPendingOrdersDto,
  QueryPickupsDto,
} from './dto/query-pickups.dto';
import { FailPickupDto, HandoverHubDto, PickedUpDto } from './dto/driver-pickup-actions.dto';

const ACTIVE_PICKUP_STATUSES: PickupTaskStatus[] = [
  PickupTaskStatus.ASSIGNED,
  PickupTaskStatus.PICKING_UP,
  PickupTaskStatus.PICKED_UP,
  PickupTaskStatus.HANDOVER_PENDING,
];

const TERMINAL_PICKUP_STATUSES: PickupTaskStatus[] = [
  PickupTaskStatus.COMPLETED,
  PickupTaskStatus.FAILED,
  PickupTaskStatus.CANCELLED,
];

@Injectable()
export class PickupsService {
  private readonly logger = new Logger(PickupsService.name);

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
  ) {}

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
      qb.andWhere('(order.pickupDepotId = :hubId OR order.depotId = :hubId)', { hubId });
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

    qb.orderBy('order.createdAt', 'DESC');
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

    qb.orderBy('task.createdAt', 'DESC');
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
      return new Date(b.assignedAt).getTime() - new Date(a.assignedAt).getTime();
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
      } else if (dto.pickupPhotoUrl?.trim()) {
        task.pickupPhotoUrl = dto.pickupPhotoUrl.trim();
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
}
