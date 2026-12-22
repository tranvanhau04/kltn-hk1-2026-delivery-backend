import {
  Injectable,
  Logger,
  BadRequestException,
  ConflictException,
  NotFoundException,
  Inject,
  Optional,
} from '@nestjs/common';
import { CACHE_MANAGER } from '@nestjs/cache-manager';
import type { Cache } from 'cache-manager';
import { InjectRepository } from '@nestjs/typeorm';
import { DataSource, Repository, In } from 'typeorm';
import * as crypto from 'crypto';
import { Route } from '../entities/route.entity';
import { Stop } from '../entities/stop.entity';
import { Order, OrderStatus } from '../entities/order.entity';
import { Driver, DriverShiftStatus } from '../entities/driver.entity';
import { Depot } from '../entities/depot.entity';
import { User } from '../entities/user.entity';
import { Shift, ShiftStatus } from '../entities/shift.entity';
import { OrderStatusHistory } from '../entities/order-status-history.entity';
import { ProofOfDelivery } from '../entities/proof-of-delivery.entity';
import { HubTransferItem } from '../entities/hub-transfer-item.entity';
import { TrackingGateway } from '../tracking/tracking.gateway';
import { EtaService } from '../eta/eta.service';
import { isVietnamRushHour } from '../eta/eta-regression.model';
import {
  ConfirmRouteDto,
  ConfirmRoutesDto,
  ConfirmStopDto,
  MAX_ROUTES_PAGE_LIMIT,
  QueryRoutesDto,
} from './dto/confirm-routes.dto';

export { ConfirmRouteDto, ConfirmRoutesDto, ConfirmStopDto, QueryRoutesDto };

export interface ConfirmedRouteResult {
  routeId: string;
  routeCode: string;
  driverId: string;
  stopCount: number;
}

export interface ConfirmRoutesResult {
  message: string;
  routeIds: string[];
  routes: ConfirmedRouteResult[];
}

// ─── RoutesService ────────────────────────────────────────────────────────────

@Injectable()
export class RoutesService {
  private readonly logger = new Logger(RoutesService.name);

  constructor(
    private readonly dataSource: DataSource,
    @InjectRepository(Route) private readonly routeRepo: Repository<Route>,
    @InjectRepository(Stop) private readonly stopRepo: Repository<Stop>,
    @InjectRepository(Order) private readonly orderRepo: Repository<Order>,
    @InjectRepository(Driver) private readonly driverRepo: Repository<Driver>,
    @InjectRepository(Depot) private readonly depotRepo: Repository<Depot>,
    @InjectRepository(User) private readonly userRepo: Repository<User>,
    @InjectRepository(OrderStatusHistory)
    private readonly historyRepo: Repository<OrderStatusHistory>,
    @Optional() private readonly trackingGateway?: TrackingGateway,
    @Optional()
    @InjectRepository(ProofOfDelivery)
    private readonly podRepo?: Repository<ProofOfDelivery>,
    @Optional()
    @Inject(CACHE_MANAGER)
    private readonly cacheManager?: Cache,
    @Optional() private readonly etaService?: EtaService,
  ) {}

  private async invalidateDashboardCache(): Promise<void> {
    if (this.cacheManager) {
      await this.cacheManager.del('dashboard_stats').catch(() => undefined);
    }
  }

  /**
   * Confirms a list of VRP-optimized routes in a SINGLE atomic transaction.
   *
   * Transactional flow per route:
   *   1. Validate depot + driver exist
   *   2. Validate all order IDs exist and are in NEW status
   *   3. INSERT into routes
   *   4. INSERT into stops (with sequence_no enforcement)
   *   5. Bulk UPDATE orders.status → ASSIGNED
   *   6. INSERT order_status_histories audit rows
   *   7. UPDATE driver.current_shift_status → BUSY
   *
   * Any failure in any step rolls back the entire transaction.
   *
   * @param dto - The confirm payload
   * @param dispatcherId - JWT sub (user id) of the dispatcher performing the confirm
   */
  async confirmRoutes(dto: ConfirmRoutesDto, dispatcherId?: string): Promise<ConfirmRoutesResult> {
    if (!dto.routes || dto.routes.length === 0) {
      throw new BadRequestException('No routes provided to confirm');
    }

    const today = new Date().toISOString().split('T')[0];
    const confirmedRoutes: ConfirmedRouteResult[] = [];
    const routeIds: string[] = [];

    // ── Pre-validate all input outside the transaction to give clear errors ──

    // Collect all order IDs across all routes and sort ASC for canonical lock ordering
    const allOrderIds = dto.routes.flatMap((r) => r.stops.map((s) => s.orderId));
    const uniqueOrderIds = [...new Set(allOrderIds)].sort();
    const allDriverIds = dto.routes.map((r) => r.driverId);
    const uniqueDriverIds = [...new Set(allDriverIds)].sort();

    if (uniqueDriverIds.length !== allDriverIds.length) {
      throw new ConflictException(
        'Một tài xế không thể được phân công cùng lúc nhiều tuyến giao hàng trong một lần xác nhận',
      );
    }

    if (uniqueOrderIds.length !== allOrderIds.length) {
      const counts: Record<string, number> = {};
      for (const id of allOrderIds) counts[id] = (counts[id] ?? 0) + 1;
      const dups = Object.entries(counts)
        .filter(([, c]) => c > 1)
        .map(([id]) => id);
      throw new ConflictException(`Duplicate order IDs across routes: ${dups.join(', ')}`);
    }

    // Validate depots and drivers
    for (const r of dto.routes) {
      const depot = await this.depotRepo.findOne({ where: { id: r.depotId } });
      if (!depot) throw new NotFoundException(`Depot not found: ${r.depotId}`);

      const driver = await this.driverRepo.findOne({ where: { userId: r.driverId } });
      if (!driver) throw new NotFoundException(`Driver not found: ${r.driverId}`);

      // Enterprise Constraint A: Strict Hub Ownership for Drivers
      if (driver.depotId && driver.depotId !== r.depotId) {
        throw new BadRequestException('Tài xế không thuộc Kho điều phối hiện tại');
      }
    }

    // ── Execute all checks and updates inside a strict atomic transaction with Pessimistic Locking ──

    const queryRunner = this.dataSource.createQueryRunner();
    await queryRunner.connect();
    await queryRunner.startTransaction();

    try {
      // 2. Canonical Lock Order Step A: Lock Orders sorted ASC (SELECT ... FOR UPDATE)
      // to strictly prevent deadlocks and double-assignment across concurrent dispatchers.
      const existingOrders = await queryRunner.manager.find(Order, {
        where: { id: In(uniqueOrderIds) },
        order: { id: 'ASC' },
        lock: { mode: 'pessimistic_write' },
      });
      const orderMap = new Map(existingOrders.map((o) => [o.id, o]));
      let lockedDriverMap = new Map<string, Driver>();

      // Check for missing order IDs
      const missingIds = uniqueOrderIds.filter((id) => !orderMap.has(id));
      if (missingIds.length > 0) {
        throw new NotFoundException(`Order IDs not found: ${missingIds.join(', ')}`);
      }

      // Check for orders already assigned (allow NEW and RESCHEDULED orders to be dispatched)
      const assignableStatuses = new Set<OrderStatus>([OrderStatus.NEW, OrderStatus.RESCHEDULED]);
      const alreadyAssigned = existingOrders.filter((o) => !assignableStatuses.has(o.status));
      if (alreadyAssigned.length > 0) {
        const summary = alreadyAssigned.map((o) => `${o.code} (${o.status})`).join(', ');
        throw new ConflictException(
          `These orders are not in NEW status and cannot be re-assigned: ${summary}`,
        );
      }

      // 2b. Guard against orders locked in an active hub transfer + Canonical Lock Order Step B: Lock Drivers ASC
      if (typeof queryRunner.manager.createQueryBuilder === 'function') {
        const activeTransfers = await queryRunner.manager
          .createQueryBuilder(HubTransferItem, 'hti')
          .where('hti.activeOrderId IN (:...ids)', { ids: uniqueOrderIds })
          .getMany();
        if (activeTransfers.length > 0) {
          const busyOrder = orderMap.get(activeTransfers[0].orderId);
          throw new ConflictException(
            `Đơn hàng ${busyOrder?.code ?? activeTransfers[0].orderId} đang nằm trong chuyến trung chuyển liên kho hoạt động, không thể đưa vào tuyến giao.`,
          );
        }

        const lockedDrivers = await queryRunner.manager
          .createQueryBuilder(Driver, 'driver')
          .setLock('pessimistic_write')
          .where('driver.userId IN (:...ids)', { ids: uniqueDriverIds })
          .orderBy('driver.userId', 'ASC')
          .getMany();
        lockedDriverMap = new Map(lockedDrivers.map((d) => [d.userId, d]));
        for (const driverId of uniqueDriverIds) {
          const drv = lockedDriverMap.get(driverId);
          if (!drv) {
            throw new NotFoundException(`Driver not found: ${driverId}`);
          }
          if (drv.currentShiftStatus === String(DriverShiftStatus.BUSY)) {
            throw new ConflictException(
              `Tài xế (${driverId}) đang bận giao tuyến khác (BUSY), không thể phân công đồng thời.`,
            );
          }
          if (drv.currentShiftStatus === String(DriverShiftStatus.OFFLINE)) {
            throw new ConflictException(
              `Tài xế (${driverId}) đang ngoại tuyến (OFFLINE), chưa mở ca làm việc.`,
            );
          }
        }
      }

      // Enforce physical Hub presence: an order physically sitting at Hub A cannot be dispatched from Hub B
      for (const r of dto.routes) {
        for (const s of r.stops) {
          const ord = orderMap.get(s.orderId);
          const physicalDepotId = ord?.currentDepotId ?? ord?.depotId ?? null;
          if (ord && physicalDepotId && physicalDepotId !== r.depotId) {
            throw new ConflictException(
              `Đơn hàng ${ord.code} hiện không nằm vật lý tại Hub điều phối (${r.depotId}), đang ở Hub ${physicalDepotId}`,
            );
          }
        }
      }
      for (const r of dto.routes) {
        const routeId = crypto.randomUUID();
        const routeCode = this.generateRouteCode();

        // Attach the driver's currently active OPEN shift if one exists
        const activeShift = await queryRunner.manager.findOne(Shift, {
          where: { driverId: r.driverId, status: ShiftStatus.OPEN },
          order: { startTime: 'DESC' },
        });

        // 3. INSERT route
        await queryRunner.manager.insert(Route, {
          id: routeId,
          depotId: r.depotId,
          driverId: r.driverId,
          routeDate: today,
          totalDistanceKm: r.totalDistanceKm,
          totalEstimatedTimeMin: r.totalEstimatedTimeMin,
          status: 'PLANNED',
          dispatcherId: dispatcherId ?? null,
          shiftId: activeShift?.id ?? null,
          polyline: JSON.stringify(r.polyline),
        });

        this.logger.log(
          `Transaction: inserted route ${routeCode} (${routeId}) for driver ${r.driverId}`,
        );

        // Fetch driver user info for audit note
        const driverUser = await queryRunner.manager.findOne(User, {
          where: { id: r.driverId },
        });
        const driverName = driverUser?.fullName ?? r.driverId;

        // 4. Bulk INSERT stops in sequence order (predicting ETA via EtaService + persisting for evaluation)
        const sortedStops = [...r.stops].sort((a, b) => a.sequenceNo - b.sequenceNo);
        const dayStartUtc = new Date(`${today}T00:00:00.000Z`);
        const routeDriver = lockedDriverMap.get(r.driverId);
        const isVanVehicle =
          Boolean(routeDriver) &&
          (Number(routeDriver!.maxWeightKg) >= 500 ||
            (routeDriver!.vehicleType ?? '').toUpperCase().includes('VAN') ||
            (routeDriver!.vehicleType ?? '').toUpperCase().includes('TRUCK'));
        const avgLegDistanceKm =
          sortedStops.length > 0
            ? Math.max(0.5, Number(r.totalDistanceKm || 0) / sortedStops.length)
            : 2;
        const firstStopMin =
          sortedStops[0] &&
          typeof sortedStops[0].estimatedArrivalMin === 'number' &&
          Number.isFinite(sortedStops[0].estimatedArrivalMin)
            ? sortedStops[0].estimatedArrivalMin
            : 8 * 60;
        const routeDepartureAt = new Date(dayStartUtc.getTime() + (firstStopMin - 7 * 60) * 60_000);
        const stopRows: Array<{
          id: string;
          routeId: string;
          orderId: string;
          sequenceNo: number;
          status: string;
          arrivedAt: Date | null;
          plannedEtaMin: number | null;
          baselineDurationMin: number | null;
          predictedEtaAt: Date | null;
          etaModelVersion: string | null;
        }> = [];

        for (const s of sortedStops) {
          const ord = orderMap.get(s.orderId);
          if (ord && ord.depotId && ord.depotId !== r.depotId) {
            throw new BadRequestException('Đơn hàng không thuộc quyền quản lý của Kho hiện tại');
          }
          const plannedEtaMin =
            typeof s.estimatedArrivalMin === 'number' && Number.isFinite(s.estimatedArrivalMin)
              ? Math.round(s.estimatedArrivalMin)
              : null;
          // Baseline duration from route start (minutes) for feature extraction & error tracking
          const baselineDurationMin =
            plannedEtaMin !== null
              ? Math.max(5, Math.round(plannedEtaMin - firstStopMin + 8))
              : null;

          let predictedEtaAt: Date | null =
            plannedEtaMin !== null
              ? new Date(dayStartUtc.getTime() + (plannedEtaMin - 7 * 60) * 60_000)
              : null;
          let etaModelVersion: string | null = plannedEtaMin !== null ? 'vrp-baseline-v1' : null;

          if (this.etaService && baselineDurationMin !== null) {
            const etaPrediction = await this.etaService.predictEta(routeDepartureAt, {
              baselineDurationMin,
              distanceKm: avgLegDistanceKm,
              sequenceNo: s.sequenceNo,
              isRushHour: isVietnamRushHour(routeDepartureAt),
              isWeekend: routeDepartureAt.getUTCDay() === 0 || routeDepartureAt.getUTCDay() === 6,
              isVan: isVanVehicle,
              weightKg: Number(ord?.weightKg ?? 2),
            });
            predictedEtaAt = etaPrediction.etaAt;
            etaModelVersion = etaPrediction.modelVersion;
          }

          stopRows.push({
            id: crypto.randomUUID(),
            routeId,
            orderId: s.orderId,
            sequenceNo: s.sequenceNo,
            status: 'PENDING',
            arrivedAt: null,
            plannedEtaMin,
            baselineDurationMin,
            predictedEtaAt,
            etaModelVersion,
          });
        }
        if (stopRows.length > 0) {
          await queryRunner.manager.insert(Stop, stopRows);
        }

        // Persist estimated_delivery_at on orders from stop predictions
        for (const sr of stopRows) {
          if (sr.predictedEtaAt) {
            await queryRunner.manager.update(
              Order,
              { id: sr.orderId },
              { estimatedDeliveryAt: sr.predictedEtaAt },
            );
          }
        }

        // 5. Bulk UPDATE orders status → ASSIGNED and link driverId
        const routeOrderIds = r.stops.map((s) => s.orderId);
        await queryRunner.manager.update(
          Order,
          { id: In(routeOrderIds) },
          { status: OrderStatus.ASSIGNED, driverId: r.driverId, updatedAt: new Date() },
        );

        // 6. Bulk INSERT audit log per order
        const historyRows = routeOrderIds.map((orderId) => ({
          orderId,
          status: OrderStatus.ASSIGNED,
          note: `Assigned to route ${routeCode} for driver ${driverName}`,
        }));
        if (historyRows.length > 0) {
          await queryRunner.manager.insert(OrderStatusHistory, historyRows);
        }

        // 7. UPDATE driver shift status → BUSY
        await queryRunner.manager.update(
          Driver,
          { userId: r.driverId },
          { currentShiftStatus: 'BUSY' },
        );

        routeIds.push(routeId);
        confirmedRoutes.push({
          routeId,
          routeCode,
          driverId: r.driverId,
          stopCount: r.stops.length,
        });
      }

      await queryRunner.commitTransaction();
      await this.invalidateDashboardCache();
      this.logger.log(
        `Confirmed ${confirmedRoutes.length} routes with ${allOrderIds.length} orders assigned`,
      );

      // 8. Real-time notification: emit new_route_assigned to each assigned driver's private room
      if (this.trackingGateway) {
        for (const cr of confirmedRoutes) {
          const originalRoute = dto.routes.find((r) => r.driverId === cr.driverId);
          const payload = {
            routeId: cr.routeId,
            routeCode: cr.routeCode,
            driverId: cr.driverId,
            stopCount: cr.stopCount,
            totalDistanceKm: originalRoute?.totalDistanceKm,
            totalEstimatedTimeMin: originalRoute?.totalEstimatedTimeMin,
            message: `Bạn vừa nhận được một chuyến đi mới: Tuyến ${cr.routeCode} (${cr.stopCount} điểm dừng)!`,
            assignedAt: new Date().toISOString(),
          };
          this.trackingGateway.notifyRouteAssigned(cr.driverId, payload);
          this.trackingGateway.notifyDriverNewAssignment?.(cr.driverId, payload);
        }
      }
    } catch (err) {
      await queryRunner.rollbackTransaction();
      this.logger.error(`Route confirmation ROLLED BACK: ${(err as Error).message}`);
      throw err;
    } finally {
      await queryRunner.release();
    }

    return {
      message: `${confirmedRoutes.length} route(s) confirmed and dispatched successfully`,
      routeIds,
      routes: confirmedRoutes,
    };
  }

  // ─── GET /routes ────────────────────────────────────────────────────────────

  /**
   * List routes with optional filters: driverId, status, date.
   * Returns route with driver user info (name, phone) and stop count.
   */
  async findAll(query: QueryRoutesDto): Promise<{
    data: object[];
    total: number;
    page: number;
    limit: number;
  }> {
    const { depotId, driverId, status, date } = query;
    const page = Math.max(1, Number(query.page) || 1);
    const limit = Math.min(MAX_ROUTES_PAGE_LIMIT, Math.max(1, Number(query.limit) || 20));

    const qb = this.routeRepo.createQueryBuilder('route');

    if (depotId) qb.andWhere('route.depotId = :depotId', { depotId });
    if (driverId) qb.andWhere('route.driverId = :driverId', { driverId });
    if (status) qb.andWhere('route.status = :status', { status });
    if (date) qb.andWhere('route.routeDate = :date', { date });

    qb.orderBy('route.createdAt', 'DESC')
      .skip((page - 1) * limit)
      .take(limit);

    const [routes, total] = await qb.getManyAndCount();
    if (routes.length === 0) {
      return { data: [], total, page, limit };
    }

    // Batch-enrich driver info and stop counts in 2 queries instead of 2N N+1 queries
    const driverIds = [...new Set(routes.map((r) => r.driverId).filter(Boolean))];
    const routeIds = routes.map((r) => r.id);

    const [users, stopCountMap] = await Promise.all([
      driverIds.length > 0
        ? this.userRepo.find({
            where: { id: In(driverIds) },
            select: ['id', 'fullName', 'phone'],
          })
        : Promise.resolve([]),
      typeof this.stopRepo.createQueryBuilder === 'function'
        ? this.stopRepo
            .createQueryBuilder('stop')
            .select('stop.route_id', 'routeId')
            .addSelect('COUNT(stop.id)', 'stopCount')
            .where('stop.route_id IN (:...routeIds)', { routeIds })
            .groupBy('stop.route_id')
            .getRawMany<{ routeId: string; stopCount: string | number }>()
            .then((rows) => new Map(rows.map((r) => [r.routeId, Number(r.stopCount) || 0])))
        : Promise.all(
            routes.map(
              async (r) => [r.id, await this.stopRepo.count({ where: { routeId: r.id } })] as const,
            ),
          ).then((entries) => new Map(entries)),
    ]);

    const userMap = new Map((users || []).map((u) => [u.id, u]));

    const data = routes.map((route) => {
      const driverUser = userMap.get(route.driverId);
      const stopCount = stopCountMap.get(route.id) ?? 0;

      let polyline: [number, number][] = [];
      if (route.polyline) {
        try {
          polyline = JSON.parse(route.polyline) as [number, number][];
        } catch {
          polyline = [];
        }
      }

      return {
        id: route.id,
        depotId: route.depotId,
        driverId: route.driverId,
        driverName: driverUser?.fullName ?? 'Unknown',
        driverPhone: driverUser?.phone ?? '',
        routeDate: route.routeDate,
        totalDistanceKm: Number(route.totalDistanceKm),
        totalEstimatedTimeMin: Number(route.totalEstimatedTimeMin),
        status: route.status,
        stopCount,
        polyline,
        createdAt: route.createdAt,
      };
    });

    return { data, total, page, limit };
  }

  // ─── GET /routes/:id ────────────────────────────────────────────────────────

  /**
   * Get latest active route (ASSIGNED, IN_PROGRESS, PLANNED) for a driver.
   * Matches mobile app response structure { success, route, stops }.
   */
  async getActiveRouteForDriver(driverId: string): Promise<Record<string, unknown>> {
    const route = await this.routeRepo.findOne({
      where: [
        { driverId, status: 'ASSIGNED' },
        { driverId, status: 'IN_PROGRESS' },
        { driverId, status: 'PLANNED' },
        { driverId, status: 'CONFIRMED' },
      ],
      order: { routeDate: 'DESC', createdAt: 'DESC' },
    });

    if (!route) {
      return {
        success: false,
        message: 'No active route found for this driver',
        route: null,
        stops: [],
      };
    }

    const stops = await this.stopRepo.find({
      where: { routeId: route.id },
      relations: ['order', 'order.customer'],
      order: { sequenceNo: 'ASC' },
    });

    const stopIds = stops.map((s) => s.id);
    let podMap = new Map<string, ProofOfDelivery>();
    if (this.podRepo && stopIds.length > 0) {
      const pods = await this.podRepo.findBy({ stopId: In(stopIds) });
      podMap = new Map(pods.map((p) => [p.stopId, p]));
    }

    let polyline: [number, number][] = [];
    if (route.polyline) {
      try {
        polyline = JSON.parse(route.polyline) as [number, number][];
      } catch {
        polyline = [];
      }
    }

    return {
      success: true,
      route: {
        id: route.id,
        driverId: route.driverId,
        routeDate: route.routeDate,
        totalDistanceKm: Number(route.totalDistanceKm),
        totalEstimatedTimeMin: Number(route.totalEstimatedTimeMin),
        status: route.status,
        polyline,
        createdAt: route.createdAt,
      },
      stops: stops.map((s) => {
        const pod = podMap.get(s.id);
        const rescheduledDate = pod?.rescheduledDate ?? null;
        const failureReason = pod?.failureReason ?? null;
        const confirmedAt = pod?.confirmedAt ?? null;
        return {
          id: s.id,
          routeId: s.routeId,
          orderId: s.orderId,
          sequenceNo: s.sequenceNo,
          status: s.status,
          arrivedAt: s.arrivedAt,
          rescheduledDate,
          failureReason,
          confirmedAt,
          pod: pod
            ? {
                id: pod.id,
                stopId: pod.stopId,
                failureReason: pod.failureReason,
                rescheduledDate: pod.rescheduledDate,
                confirmedAt: pod.confirmedAt,
                photoUrl: pod.photoUrl,
                codCollected: Number(pod.codCollected) || 0,
              }
            : null,
          order: s.order
            ? {
                id: s.order.id,
                code: s.order.code,
                receiverName: s.order.receiverName,
                receiverPhone: s.order.receiverPhone,
                deliveryAddress: s.order.deliveryAddress,
                lat: Number(s.order.latitude),
                lng: Number(s.order.longitude),
                weightKg: Number(s.order.weightKg),
                volumeM3: Number(s.order.volumeM3),
                itemName: s.order.itemName ?? null,
                senderName: s.order.senderName || s.order.customer?.fullName || null,
                senderPhone: s.order.senderPhone || s.order.customer?.phone || null,
                pickupAddress: s.order.pickupAddress ?? null,
                serviceType: s.order.serviceType ?? 'STANDARD',
                pickupMethod: s.order.pickupMethod ?? 'DROP_OFF_AT_HUB',
                declaredValue: Number(s.order.declaredValue ?? 0),
                notes: s.order.notes ?? null,
                customer: s.order.customer
                  ? {
                      fullName: s.order.customer.fullName,
                      phone: s.order.customer.phone ?? null,
                    }
                  : null,
                codAmount: Number(s.order.codAmount),
                deliveryFee: Number(s.order.deliveryFee ?? 0),
                insuranceFee: Number(s.order.insuranceFee ?? 0),
                feePayer: s.order.feePayer ?? 'SENDER',
                driverCollectAmount:
                  s.order.driverCollectAmount !== undefined && s.order.driverCollectAmount !== null
                    ? Number(s.order.driverCollectAmount)
                    : Number(s.order.codAmount ?? 0),
                codSettlementStatus: s.order.codSettlementStatus ?? 'NONE',
                shortfallAmount: Number(s.order.shortfallAmount ?? 0),
                status: s.order.status,
                rescheduledDate,
                failureReason,
                confirmedAt,
              }
            : null,
        };
      }),
    };
  }

  /**
   * Get full route detail: stops in sequence order, driver profile, order details.
   */
  async findById(id: string): Promise<object> {
    const route = await this.routeRepo.findOne({ where: { id } });
    if (!route) throw new NotFoundException(`Route not found: ${id}`);

    const [stops, driverUser, driver, depot] = await Promise.all([
      this.stopRepo.find({
        where: { routeId: id },
        relations: ['order', 'order.customer'],
        order: { sequenceNo: 'ASC' },
      }),
      this.userRepo.findOne({ where: { id: route.driverId } }),
      this.driverRepo.findOne({ where: { userId: route.driverId } }),
      this.depotRepo.findOne({ where: { id: route.depotId } }),
    ]);

    const stopIds = stops.map((s) => s.id);
    let podMap = new Map<string, ProofOfDelivery>();
    if (this.podRepo && stopIds.length > 0) {
      const pods = await this.podRepo.findBy({ stopId: In(stopIds) });
      podMap = new Map(pods.map((p) => [p.stopId, p]));
    }

    let polyline: [number, number][] = [];
    if (route.polyline) {
      try {
        polyline = JSON.parse(route.polyline) as [number, number][];
      } catch {
        polyline = [];
      }
    }

    return {
      id: route.id,
      routeDate: route.routeDate,
      status: route.status,
      totalDistanceKm: Number(route.totalDistanceKm),
      totalEstimatedTimeMin: Number(route.totalEstimatedTimeMin),
      polyline,
      createdAt: route.createdAt,
      depot: depot
        ? {
            id: depot.id,
            name: depot.name,
            address: depot.address,
            latitude: Number(depot.latitude),
            longitude: Number(depot.longitude),
          }
        : null,
      driver: {
        userId: route.driverId,
        fullName: driverUser?.fullName ?? 'Unknown',
        phone: driverUser?.phone ?? '',
        email: driverUser?.email ?? '',
        licensePlate: driver?.licensePlate ?? '',
        vehicleType: driver?.vehicleType ?? '',
        currentShiftStatus: driver?.currentShiftStatus ?? '',
      },
      stops: stops.map((s) => {
        const pod = podMap.get(s.id);
        const rescheduledDate = pod?.rescheduledDate ?? null;
        const failureReason = pod?.failureReason ?? null;
        const confirmedAt = pod?.confirmedAt ?? null;
        return {
          id: s.id,
          sequenceNo: s.sequenceNo,
          orderId: s.orderId,
          status: s.status,
          arrivedAt: s.arrivedAt,
          rescheduledDate,
          failureReason,
          confirmedAt,
          pod: pod
            ? {
                id: pod.id,
                stopId: pod.stopId,
                failureReason: pod.failureReason,
                rescheduledDate: pod.rescheduledDate,
                confirmedAt: pod.confirmedAt,
                photoUrl: pod.photoUrl,
                codCollected: Number(pod.codCollected) || 0,
              }
            : null,
          order: s.order
            ? {
                id: s.order.id,
                code: s.order.code,
                receiverName: s.order.receiverName,
                receiverPhone: s.order.receiverPhone,
                deliveryAddress: s.order.deliveryAddress,
                latitude: Number(s.order.latitude),
                longitude: Number(s.order.longitude),
                weightKg: Number(s.order.weightKg),
                volumeM3: Number(s.order.volumeM3),
                itemName: s.order.itemName ?? null,
                senderName: s.order.senderName || s.order.customer?.fullName || null,
                senderPhone: s.order.senderPhone || s.order.customer?.phone || null,
                pickupAddress: s.order.pickupAddress ?? null,
                serviceType: s.order.serviceType ?? 'STANDARD',
                pickupMethod: s.order.pickupMethod ?? 'DROP_OFF_AT_HUB',
                declaredValue: Number(s.order.declaredValue ?? 0),
                notes: s.order.notes ?? null,
                customer: s.order.customer
                  ? {
                      fullName: s.order.customer.fullName,
                      phone: s.order.customer.phone ?? null,
                    }
                  : null,
                codAmount: Number(s.order.codAmount),
                deliveryFee: Number(s.order.deliveryFee ?? 0),
                insuranceFee: Number(s.order.insuranceFee ?? 0),
                feePayer: s.order.feePayer ?? 'SENDER',
                driverCollectAmount:
                  s.order.driverCollectAmount !== undefined && s.order.driverCollectAmount !== null
                    ? Number(s.order.driverCollectAmount)
                    : Number(s.order.codAmount ?? 0),
                codSettlementStatus: s.order.codSettlementStatus ?? 'NONE',
                shortfallAmount: Number(s.order.shortfallAmount ?? 0),
                status: s.order.status,
                rescheduledDate,
                failureReason,
                confirmedAt,
              }
            : null,
        };
      }),
    };
  }

  // ─── Helpers ─────────────────────────────────────────────────────────────────

  private generateRouteCode(): string {
    const dateStr = new Date().toISOString().split('T')[0].replace(/-/g, '');
    const suffix = crypto.randomBytes(3).toString('hex').toUpperCase();
    return `ROT-${dateStr}-${suffix}`;
  }
}
