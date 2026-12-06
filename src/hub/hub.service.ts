import {
  BadRequestException,
  ConflictException,
  Inject,
  Injectable,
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
import { Depot } from '../entities/depot.entity';
import { Zone } from '../entities/zone.entity';
import { User } from '../entities/user.entity';
import type { JwtPayload } from '../auth/interfaces/jwt-payload.interface';
import { QueryHubPendingDto } from './dto/query-hub-pending.dto';
import { ScanInboundDto } from './dto/scan-inbound.dto';
import { SortReadyDto } from './dto/sort-ready.dto';

export type HubLookupActionHint =
  'READY_FOR_INBOUND' | 'READY_FOR_SORT' | 'NOT_HANDED_OVER' | 'ALREADY_SORTED' | 'NOT_ELIGIBLE';

type Position = [number, number];

function isPointInRing(lng: number, lat: number, ring: Position[]): boolean {
  if (!Array.isArray(ring) || ring.length < 3) return false;
  let inside = false;
  for (let i = 0, j = ring.length - 1; i < ring.length; j = i++) {
    const xi = Number(ring[i]?.[0]);
    const yi = Number(ring[i]?.[1]);
    const xj = Number(ring[j]?.[0]);
    const yj = Number(ring[j]?.[1]);
    if (!Number.isFinite(xi) || !Number.isFinite(yi) || !Number.isFinite(xj) || !Number.isFinite(yj)) {
      continue;
    }
    const intersects = yi > lat !== yj > lat && lng < ((xj - xi) * (lat - yi)) / (yj - yi) + xi;
    if (intersects) inside = !inside;
  }
  return inside;
}

function isPointInPolygonCoords(lng: number, lat: number, rings: Position[][]): boolean {
  if (!Array.isArray(rings) || rings.length === 0) return false;
  if (!isPointInRing(lng, lat, rings[0])) return false;
  // Exclude points inside polygon holes
  for (let i = 1; i < rings.length; i++) {
    if (isPointInRing(lng, lat, rings[i])) return false;
  }
  return true;
}

function isPointInGeoJson(lng: number, lat: number, rawGeoJson: string | null | undefined): boolean {
  if (!rawGeoJson) return false;
  try {
    const parsed = JSON.parse(rawGeoJson) as {
      type?: string;
      geometry?: { type?: string; coordinates?: unknown };
      coordinates?: unknown;
    };
    const geom = parsed.type === 'Feature' && parsed.geometry ? parsed.geometry : parsed;
    if (geom.type === 'Polygon' && Array.isArray(geom.coordinates)) {
      return isPointInPolygonCoords(lng, lat, geom.coordinates as Position[][]);
    }
    if (geom.type === 'MultiPolygon' && Array.isArray(geom.coordinates)) {
      return (geom.coordinates as Position[][][]).some((poly) =>
        isPointInPolygonCoords(lng, lat, poly),
      );
    }
    return false;
  } catch {
    return false;
  }
}

@Injectable()
export class HubService {
  constructor(
    private readonly dataSource: DataSource,
    @InjectRepository(Order)
    private readonly orderRepo: Repository<Order>,
    @InjectRepository(PickupTask)
    private readonly pickupTaskRepo: Repository<PickupTask>,
    @InjectRepository(OrderStatusHistory)
    private readonly historyRepo: Repository<OrderStatusHistory>,
    @InjectRepository(Depot)
    private readonly depotRepo: Repository<Depot>,
    @InjectRepository(Zone)
    private readonly zoneRepo: Repository<Zone>,
    @InjectRepository(User)
    private readonly userRepo: Repository<User>,
    @Optional()
    @Inject(CACHE_MANAGER)
    private readonly cacheManager?: Cache,
  ) {}

  private async invalidateDashboardCache(): Promise<void> {
    if (this.cacheManager) {
      await this.cacheManager.del('dashboard_stats').catch(() => undefined);
    }
  }

  private async loadUserMap(userIds: string[]): Promise<Map<string, User>> {
    const unique = Array.from(new Set(userIds.filter(Boolean)));
    if (unique.length === 0) return new Map();
    const users = await this.userRepo.find({ where: { id: In(unique) } });
    return new Map(users.map((u) => [u.id, u]));
  }

  /**
   * GET /api/hub/pending-inbound
   * Returns:
   * - inboundTasks: PickupTasks in HANDOVER_PENDING waiting for Hub confirmation
   * - dropOffOrders: DROP_OFF_AT_HUB orders in CONFIRMED waiting for customer drop-off scan
   * - sortingOrders: Orders in AT_HUB waiting to be sorted into VRP (NEW)
   */
  async getPendingInbound(query: QueryHubPendingDto) {
    const { hubId, search } = query;
    const trimmedSearch = search?.trim();

    // 1. HANDOVER_PENDING pickup tasks
    const taskQb = this.pickupTaskRepo
      .createQueryBuilder('task')
      .leftJoinAndSelect('task.order', 'order')
      .leftJoinAndSelect('task.driver', 'driver')
      .leftJoin('users', 'driverUser', 'driverUser.id = driver.user_id')
      .leftJoinAndSelect('task.targetHub', 'targetHub')
      .where('task.status = :status', { status: PickupTaskStatus.HANDOVER_PENDING });

    if (hubId) {
      taskQb.andWhere('task.targetHubId = :hubId', { hubId });
    }
    if (trimmedSearch) {
      const pattern = `%${trimmedSearch}%`;
      taskQb.andWhere(
        new Brackets((sqb) => {
          sqb
            .where('order.code LIKE :pattern', { pattern })
            .orWhere('order.senderName LIKE :pattern', { pattern })
            .orWhere('order.receiverName LIKE :pattern', { pattern })
            .orWhere('driverUser.fullName LIKE :pattern', { pattern });
        }),
      );
    }
    taskQb.orderBy('task.handedOverAt', 'ASC');

    // 2. DROP_OFF_AT_HUB orders in CONFIRMED
    const dropOffQb = this.orderRepo
      .createQueryBuilder('order')
      .leftJoinAndSelect('order.pickupDepot', 'pickupDepot')
      .leftJoinAndSelect('order.depot', 'depot')
      .where('order.pickupMethod = :method', { method: PickupMethod.DROP_OFF_AT_HUB })
      .andWhere('order.status = :status', { status: OrderStatus.CONFIRMED });

    if (hubId) {
      dropOffQb.andWhere('(order.pickupDepotId = :hubId OR order.pickupDepotId IS NULL)', {
        hubId,
      });
    }
    if (trimmedSearch) {
      const pattern = `%${trimmedSearch}%`;
      dropOffQb.andWhere(
        new Brackets((sqb) => {
          sqb
            .where('order.code LIKE :pattern', { pattern })
            .orWhere('order.senderName LIKE :pattern', { pattern })
            .orWhere('order.receiverName LIKE :pattern', { pattern });
        }),
      );
    }
    dropOffQb.orderBy('order.createdAt', 'ASC');

    // 3. AT_HUB orders waiting to be sorted into VRP pool (NEW)
    const sortingQb = this.orderRepo
      .createQueryBuilder('order')
      .leftJoinAndSelect('order.pickupDepot', 'pickupDepot')
      .leftJoinAndSelect('order.depot', 'depot')
      .where('order.status = :status', { status: OrderStatus.AT_HUB });

    if (hubId) {
      sortingQb.andWhere('order.pickupDepotId = :hubId', { hubId });
    }
    if (trimmedSearch) {
      const pattern = `%${trimmedSearch}%`;
      sortingQb.andWhere(
        new Brackets((sqb) => {
          sqb
            .where('order.code LIKE :pattern', { pattern })
            .orWhere('order.senderName LIKE :pattern', { pattern })
            .orWhere('order.receiverName LIKE :pattern', { pattern })
            .orWhere('order.deliveryAddress LIKE :pattern', { pattern });
        }),
      );
    }
    sortingQb.orderBy('order.hubArrivedAt', 'ASC');

    const [inboundTasks, dropOffOrders, sortingOrders] = await Promise.all([
      taskQb.getMany(),
      dropOffQb.getMany(),
      sortingQb.getMany(),
    ]);

    const driverUserMap = await this.loadUserMap(inboundTasks.map((t) => t.driverId));

    return {
      inboundTasks: inboundTasks.map((t) => {
        const driverUser = driverUserMap.get(t.driverId);
        return {
          taskId: t.id,
          taskStatus: t.status,
          handedOverAt: t.handedOverAt,
          pickedUpAt: t.pickedUpAt,
          targetHubId: t.targetHubId,
          targetHub: t.targetHub
            ? {
                id: t.targetHub.id,
                name: t.targetHub.name,
                regionId: t.targetHub.regionId,
                address: t.targetHub.address,
              }
            : null,
          driver: t.driver
            ? {
                userId: t.driver.userId,
                fullName: driverUser?.fullName ?? 'Tài xế',
                phone: driverUser?.phone ?? '',
                licensePlate: t.driver.licensePlate,
              }
            : null,
          order: t.order
            ? {
                id: t.order.id,
                code: t.order.code,
                status: t.order.status,
                pickupMethod: t.order.pickupMethod,
                serviceType: t.order.serviceType,
                senderName: t.order.senderName,
                senderPhone: t.order.senderPhone,
                receiverName: t.order.receiverName,
                receiverPhone: t.order.receiverPhone,
                deliveryAddress: t.order.deliveryAddress,
                itemName: t.order.itemName,
                weightKg: Number(t.order.weightKg),
                codAmount: Number(t.order.codAmount),
                driverCollectAmount: Number(t.order.driverCollectAmount),
                pickupDepotId: t.order.pickupDepotId,
                depotId: t.order.depotId,
              }
            : null,
        };
      }),
      dropOffOrders: dropOffOrders.map((o) => ({
        id: o.id,
        code: o.code,
        status: o.status,
        pickupMethod: o.pickupMethod,
        serviceType: o.serviceType,
        senderName: o.senderName,
        senderPhone: o.senderPhone,
        receiverName: o.receiverName,
        receiverPhone: o.receiverPhone,
        deliveryAddress: o.deliveryAddress,
        itemName: o.itemName,
        weightKg: Number(o.weightKg),
        codAmount: Number(o.codAmount),
        driverCollectAmount: Number(o.driverCollectAmount),
        pickupDepotId: o.pickupDepotId,
        pickupDepot: o.pickupDepot
          ? { id: o.pickupDepot.id, name: o.pickupDepot.name, regionId: o.pickupDepot.regionId }
          : null,
        createdAt: o.createdAt,
      })),
      sortingOrders: sortingOrders.map((o) => ({
        id: o.id,
        code: o.code,
        status: o.status,
        pickupMethod: o.pickupMethod,
        serviceType: o.serviceType,
        feePayer: o.feePayer,
        senderName: o.senderName,
        senderPhone: o.senderPhone,
        receiverName: o.receiverName,
        receiverPhone: o.receiverPhone,
        deliveryAddress: o.deliveryAddress,
        latitude: Number(o.latitude),
        longitude: Number(o.longitude),
        itemName: o.itemName,
        weightKg: Number(o.weightKg),
        codAmount: Number(o.codAmount),
        deliveryFee: Number(o.deliveryFee),
        insuranceFee: Number(o.insuranceFee),
        driverCollectAmount: Number(o.driverCollectAmount),
        pickupDepotId: o.pickupDepotId,
        pickupDepot: o.pickupDepot
          ? { id: o.pickupDepot.id, name: o.pickupDepot.name, regionId: o.pickupDepot.regionId }
          : null,
        suggestedDeliveryDepotId:
          o.pricingSnapshot?.nearestDeliveryHubId || o.depotId || o.pickupDepotId,
        depotId: o.depotId,
        zoneId: o.zoneId,
        hubArrivedAt: o.hubArrivedAt,
        createdAt: o.createdAt,
      })),
      summary: {
        pendingInboundCount: inboundTasks.length,
        pendingDropOffCount: dropOffOrders.length,
        atHubSortingCount: sortingOrders.length,
      },
    };
  }

  /**
   * GET /api/hub/lookup/:orderCode
   * Fast lookup by waybill code for Hub intake & sorting scanner bar.
   */
  async lookupOrderByCode(orderCode: string) {
    const cleanCode = orderCode?.trim();
    if (!cleanCode) {
      throw new BadRequestException('Vui lòng nhập mã vận đơn cần tra cứu');
    }

    const order = await this.orderRepo.findOne({
      where: { code: cleanCode },
      relations: ['pickupDepot', 'depot'],
    });

    if (!order) {
      throw new NotFoundException(`Không tìm thấy vận đơn với mã "${cleanCode}"`);
    }

    const activeTask = await this.pickupTaskRepo.findOne({
      where: { activeOrderId: order.id },
      relations: ['driver', 'targetHub'],
    });

    const latestTask =
      activeTask ??
      (await this.pickupTaskRepo.findOne({
        where: { orderId: order.id },
        relations: ['driver', 'targetHub'],
        order: { createdAt: 'DESC' },
      }));

    const driverUserMap = latestTask
      ? await this.loadUserMap([latestTask.driverId])
      : new Map<string, User>();
    const latestDriverUser = latestTask ? driverUserMap.get(latestTask.driverId) : null;

    let actionHint: HubLookupActionHint = 'NOT_ELIGIBLE';
    let message = `Đơn hàng đang ở trạng thái ${order.status}.`;

    if (order.status === OrderStatus.AT_HUB) {
      actionHint = 'READY_FOR_SORT';
      message = 'Đơn hàng đã nhập kho Hub và sẵn sàng phân loại đưa vào VRP.';
    } else if (
      order.status === OrderStatus.NEW ||
      order.status === OrderStatus.ASSIGNED ||
      order.status === OrderStatus.IN_TRANSIT ||
      order.status === OrderStatus.DELIVERED
    ) {
      actionHint = 'ALREADY_SORTED';
      message = `Đơn hàng đã qua bước nhập kho/phân loại (hiện tại: ${order.status}).`;
    } else if (activeTask && activeTask.status === PickupTaskStatus.HANDOVER_PENDING) {
      actionHint = 'READY_FOR_INBOUND';
      message = `Sẵn sàng xác nhận nhập kho tại ${activeTask.targetHub?.name ?? 'Hub đích'}.`;
    } else if (
      !activeTask &&
      order.pickupMethod === PickupMethod.DROP_OFF_AT_HUB &&
      order.status === OrderStatus.CONFIRMED
    ) {
      actionHint = 'READY_FOR_INBOUND';
      message = 'Đơn khách tự gửi tại Hub, sẵn sàng quét xác nhận nhập kho.';
    } else if (activeTask) {
      actionHint = 'NOT_HANDED_OVER';
      message = `Tài xế chưa xác nhận bàn giao tại Hub (trạng thái nhiệm vụ: ${activeTask.status}).`;
    }

    return {
      order: {
        id: order.id,
        code: order.code,
        status: order.status,
        pickupMethod: order.pickupMethod,
        serviceType: order.serviceType,
        senderName: order.senderName,
        senderPhone: order.senderPhone,
        receiverName: order.receiverName,
        receiverPhone: order.receiverPhone,
        deliveryAddress: order.deliveryAddress,
        itemName: order.itemName,
        weightKg: Number(order.weightKg),
        codAmount: Number(order.codAmount),
        driverCollectAmount: Number(order.driverCollectAmount),
        pickupDepotId: order.pickupDepotId,
        pickupDepot: order.pickupDepot
          ? {
              id: order.pickupDepot.id,
              name: order.pickupDepot.name,
              regionId: order.pickupDepot.regionId,
            }
          : null,
        depotId: order.depotId,
        suggestedDeliveryDepotId:
          order.pricingSnapshot?.nearestDeliveryHubId || order.depotId || order.pickupDepotId,
        zoneId: order.zoneId,
        hubArrivedAt: order.hubArrivedAt,
      },
      pickupTask: latestTask
        ? {
            id: latestTask.id,
            status: latestTask.status,
            isActive: latestTask.activeOrderId === order.id,
            targetHubId: latestTask.targetHubId,
            targetHubName: latestTask.targetHub?.name ?? null,
            driverName: latestDriverUser?.fullName ?? null,
            driverPhone: latestDriverUser?.phone ?? null,
            handedOverAt: latestTask.handedOverAt,
            completedAt: latestTask.completedAt,
          }
        : null,
      actionHint,
      message,
    };
  }

  /**
   * POST /api/hub/scan-inbound
   * Atomic Hub intake confirmation:
   * - DOOR_PICKUP (HANDOVER_PENDING): PickupTask -> COMPLETED (activeOrderId = NULL) & Order -> AT_HUB.
   * - DROP_OFF_AT_HUB (CONFIRMED): Order -> AT_HUB.
   */
  async scanInbound(dto: ScanInboundDto, user: JwtPayload) {
    const cleanCode = dto.orderCode?.trim();
    if (!cleanCode) {
      throw new BadRequestException('Vui lòng nhập mã vận đơn (orderCode)');
    }

    const queryRunner = this.dataSource.createQueryRunner();
    await queryRunner.connect();
    await queryRunner.startTransaction();

    try {
      const hub = await queryRunner.manager.findOne(Depot, {
        where: { id: dto.hubId },
      });
      if (!hub) {
        throw new NotFoundException(`Không tìm thấy Hub với id=${dto.hubId}`);
      }

      // Canonical lock order: orders -> pickup_tasks
      const order = await queryRunner.manager.findOne(Order, {
        where: { code: cleanCode },
        lock: { mode: 'pessimistic_write' },
      });
      if (!order) {
        throw new NotFoundException(`Không tìm thấy vận đơn với mã "${cleanCode}"`);
      }

      if (
        order.status === OrderStatus.AT_HUB ||
        order.status === OrderStatus.NEW ||
        order.status === OrderStatus.ASSIGNED ||
        order.status === OrderStatus.IN_TRANSIT ||
        order.status === OrderStatus.DELIVERED
      ) {
        throw new ConflictException(
          `Vận đơn ${order.code} đã được nhập kho trước đó (trạng thái hiện tại: ${order.status})`,
        );
      }

      const activeTask = await queryRunner.manager.findOne(PickupTask, {
        where: { activeOrderId: order.id },
        lock: { mode: 'pessimistic_write' },
      });

      const now = new Date();
      let completedTaskId: string | null = null;

      if (activeTask) {
        if (activeTask.status !== PickupTaskStatus.HANDOVER_PENDING) {
          throw new ConflictException(
            `Không thể xác nhận nhập kho: tài xế chưa bàn giao tại Hub (trạng thái nhiệm vụ: ${activeTask.status}, yêu cầu: HANDOVER_PENDING)`,
          );
        }

        if (activeTask.targetHubId !== hub.id) {
          const expectedHub = await queryRunner.manager.findOne(Depot, {
            where: { id: activeTask.targetHubId },
          });
          throw new BadRequestException(
            `Sai Hub nhập kho! Vận đơn ${order.code} được phân công bàn giao về "${expectedHub?.name ?? activeTask.targetHubId}", không phải "${hub.name}"`,
          );
        }

        activeTask.status = PickupTaskStatus.COMPLETED;
        activeTask.activeOrderId = null;
        activeTask.completedAt = now;
        activeTask.updatedAt = now;
        await queryRunner.manager.save(activeTask);
        completedTaskId = activeTask.id;
      } else if (
        order.pickupMethod === PickupMethod.DROP_OFF_AT_HUB &&
        order.status === OrderStatus.CONFIRMED
      ) {
        if (order.pickupDepotId && order.pickupDepotId !== hub.id) {
          const expectedHub = await queryRunner.manager.findOne(Depot, {
            where: { id: order.pickupDepotId },
          });
          throw new BadRequestException(
            `Sai Hub nhập kho! Đơn gửi tại Hub này đăng ký tại "${expectedHub?.name ?? order.pickupDepotId}", không phải "${hub.name}"`,
          );
        }
      } else {
        throw new ConflictException(
          `Vận đơn ${order.code} chưa đủ điều kiện nhập kho Hub (trạng thái đơn: ${order.status}, hình thức: ${order.pickupMethod})`,
        );
      }

      order.status = OrderStatus.AT_HUB;
      order.pickupDepotId = hub.id;
      order.hubArrivedAt = now;
      order.updatedAt = now;
      await queryRunner.manager.save(order);

      const noteText = dto.note?.trim()
        ? `Đã xác nhận nhập kho tại ${hub.name}: ${dto.note.trim()}`
        : `Hàng đã nhập kho ${hub.name} (xác nhận bởi điều phối viên)`;

      await queryRunner.manager.save(
        queryRunner.manager.create(OrderStatusHistory, {
          id: uuidv4(),
          orderId: order.id,
          status: OrderStatus.AT_HUB,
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
          hubName: hub.name,
          hubArrivedAt: order.hubArrivedAt,
        },
        pickupTask: completedTaskId
          ? {
              id: completedTaskId,
              status: PickupTaskStatus.COMPLETED,
              activeOrderId: null,
              completedAt: now,
            }
          : null,
        confirmedBy: user.sub,
      };
    } catch (err) {
      await queryRunner.rollbackTransaction();
      throw err;
    } finally {
      await queryRunner.release();
    }
  }

  /**
   * POST /api/hub/sort-ready
   * Classifies an AT_HUB order to a Delivery Hub (same Region — Intra-Region Q4) and optional Zone,
   * transitioning Order: AT_HUB -> NEW so it immediately enters the VRP optimization pool.
   */
  async sortReady(dto: SortReadyDto, user: JwtPayload) {
    const queryRunner = this.dataSource.createQueryRunner();
    await queryRunner.connect();
    await queryRunner.startTransaction();

    try {
      const order = await queryRunner.manager.findOne(Order, {
        where: { id: dto.orderId },
        lock: { mode: 'pessimistic_write' },
      });
      if (!order) {
        throw new NotFoundException(`Không tìm thấy đơn hàng với id=${dto.orderId}`);
      }

      if (order.status !== OrderStatus.AT_HUB) {
        throw new ConflictException(
          `Chỉ có thể phân loại đưa vào VRP khi đơn ở trạng thái AT_HUB (hiện tại: ${order.status})`,
        );
      }

      // Ensure order has valid coordinates & weight for VRP optimization before entering NEW pool
      if (order.latitude !== undefined || order.longitude !== undefined) {
        const lat = Number(order.latitude);
        const lng = Number(order.longitude);
        if (
          order.latitude === null ||
          order.longitude === null ||
          !Number.isFinite(lat) ||
          !Number.isFinite(lng) ||
          (lat === 0 && lng === 0) ||
          Math.abs(lat) > 90 ||
          Math.abs(lng) > 180
        ) {
          throw new BadRequestException(
            `Đơn hàng ${order.code} thiếu tọa độ giao hàng hợp lệ (lat/lng), cần cập nhật tọa độ trước khi đẩy vào VRP`,
          );
        }
      }
      if (order.weightKg !== undefined) {
        const w = Number(order.weightKg);
        if (order.weightKg === null || !Number.isFinite(w) || w <= 0) {
          throw new BadRequestException(
            `Đơn hàng ${order.code} có khối lượng không hợp lệ (${String(order.weightKg)}), cần > 0 kg trước khi đẩy vào VRP`,
          );
        }
      }

      const deliveryDepot = await queryRunner.manager.findOne(Depot, {
        where: { id: dto.deliveryDepotId },
      });
      if (!deliveryDepot) {
        throw new NotFoundException(`Không tìm thấy Hub giao hàng với id=${dto.deliveryDepotId}`);
      }

      // Intra-Region Multi-Hub check (Q4)
      let pickupDepot: Depot | null = null;
      if (order.pickupDepotId) {
        pickupDepot = await queryRunner.manager.findOne(Depot, {
          where: { id: order.pickupDepotId },
        });
        if (pickupDepot && pickupDepot.regionId !== deliveryDepot.regionId) {
          throw new BadRequestException(
            `Không thể phân loại liên vùng! Hub giao hàng "${deliveryDepot.name}" không thuộc cùng khu vực với Hub lấy hàng "${pickupDepot.name}"`,
          );
        }
      }

      let resolvedZone: Zone | null = null;
      if (dto.zoneId && dto.zoneId.trim()) {
        resolvedZone = await queryRunner.manager.findOne(Zone, {
          where: { id: dto.zoneId.trim() },
        });
        if (!resolvedZone) {
          throw new NotFoundException(`Không tìm thấy khu vực (Zone) với id=${dto.zoneId}`);
        }
      } else if (
        order.latitude !== undefined &&
        order.longitude !== undefined &&
        order.latitude !== null &&
        order.longitude !== null
      ) {
        // Auto-detect Zone from GeoJSON polygon containment so order matches VRP zone filters
        const lat = Number(order.latitude);
        const lng = Number(order.longitude);
        const allZones =
          typeof queryRunner.manager.find === 'function'
            ? await queryRunner.manager.find(Zone)
            : typeof this.zoneRepo?.find === 'function'
              ? await this.zoneRepo.find()
              : [];
        resolvedZone =
          allZones.find((z) => isPointInGeoJson(lng, lat, z.boundaryGeoJson)) ?? null;
      }

      const now = new Date();
      order.depotId = deliveryDepot.id;
      order.zoneId = resolvedZone ? resolvedZone.id : null;
      order.status = OrderStatus.NEW;
      order.dispatcherId = user.sub;
      order.updatedAt = now;
      await queryRunner.manager.save(order);

      const baseNote =
        pickupDepot && pickupDepot.id !== deliveryDepot.id
          ? `Đã phân loại trung chuyển nội vùng từ ${pickupDepot.name} sang ${deliveryDepot.name}${resolvedZone ? ` (Zone: ${resolvedZone.name})` : ''} — sẵn sàng tối ưu VRP`
          : `Đã phân loại tại ${deliveryDepot.name}${resolvedZone ? ` (Zone: ${resolvedZone.name})` : ''} — sẵn sàng tối ưu tuyến giao hàng (VRP)`;
      const noteText = dto.note?.trim() ? `${baseNote}. Ghi chú: ${dto.note.trim()}` : baseNote;

      await queryRunner.manager.save(
        queryRunner.manager.create(OrderStatusHistory, {
          id: uuidv4(),
          orderId: order.id,
          status: OrderStatus.NEW,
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
          depotId: order.depotId,
          deliveryHubName: deliveryDepot.name,
          zoneId: order.zoneId,
          zoneName: resolvedZone?.name ?? null,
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
}
