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
import { In, Repository, DataSource } from 'typeorm';
import { v4 as uuidv4 } from 'uuid';
import { Shift, ShiftStatus } from '../entities/shift.entity';
import { Driver, DriverShiftStatus } from '../entities/driver.entity';
import { Route } from '../entities/route.entity';
import { Stop } from '../entities/stop.entity';
import { CodSettlementStatus, Order, OrderStatus } from '../entities/order.entity';
import { OrderStatusHistory } from '../entities/order-status-history.entity';
import { Depot } from '../entities/depot.entity';
import { ProofOfDelivery } from '../entities/proof-of-delivery.entity';
import { PickupTask, PickupTaskStatus } from '../entities/pickup-task.entity';
import { User } from '../entities/user.entity';
import { OpenShiftDto } from './dto/open-shift.dto';
import { CloseShiftDto } from './dto/close-shift.dto';
import type { JwtPayload } from '../auth/interfaces/jwt-payload.interface';
import { getExpectedDriverCollectAmount, roundMoney } from '../common/utils/cod-accounting.util';

/**
 * ShiftsService — driver shift lifecycle management and active route retrieval.
 *
 * Key invariant: the `drivers` table uses `user_id` (= user.id) as its PK.
 * Therefore "driverId" in this service == JwtPayload.sub (the user's UUID).
 */
@Injectable()
export class ShiftsService {
  private readonly logger = new Logger(ShiftsService.name);

  constructor(
    @InjectRepository(Shift)
    private readonly shiftRepo: Repository<Shift>,

    @InjectRepository(Driver)
    private readonly driverRepo: Repository<Driver>,

    @InjectRepository(Route)
    private readonly routeRepo: Repository<Route>,

    @InjectRepository(Stop)
    private readonly stopRepo: Repository<Stop>,

    @InjectRepository(Depot)
    private readonly depotRepo: Repository<Depot>,

    private readonly dataSource: DataSource,

    @Optional()
    @InjectRepository(ProofOfDelivery)
    private readonly podRepo?: Repository<ProofOfDelivery>,

    @Optional()
    @InjectRepository(PickupTask)
    private readonly pickupTaskRepo?: Repository<PickupTask>,

    @Optional()
    @Inject(CACHE_MANAGER)
    private readonly cacheManager?: Cache,
  ) {}

  // ─── Helpers ─────────────────────────────────────────────────────────────────

  /**
   * Look up the driver record for the currently authenticated user.
   * Throws NotFoundException if no driver profile exists.
   */
  private async resolveDriver(user: JwtPayload): Promise<Driver> {
    // drivers.user_id = users.id → userId === user.sub
    const driver = await this.driverRepo.findOne({ where: { userId: user.sub } });
    if (!driver) {
      throw new NotFoundException(
        `Không tìm thấy hồ sơ tài xế cho tài khoản hiện tại (userId=${user.sub})`,
      );
    }
    return driver;
  }

  private formatShift(shift: Shift) {
    return {
      id: shift.id,
      driverId: shift.driverId,
      startTime: shift.startTime,
      endTime: shift.endTime ?? null,
      status: shift.status,
      startingCashCod: Number(shift.startingCashCod),
      codCollected: Number(shift.codCollected) || 0,
      codSubmitted: Number(shift.codSubmitted) || 0,
      currentLatitude: shift.currentLatitude !== null ? Number(shift.currentLatitude) : null,
      currentLongitude: shift.currentLongitude !== null ? Number(shift.currentLongitude) : null,
      createdAt: shift.createdAt,
      updatedAt: shift.updatedAt,
    };
  }

  // ─── POST /shifts/open ───────────────────────────────────────────────────────

  /**
   * Open a new shift for the authenticated driver.
   * Idempotent: if an OPEN shift already exists, returns it with HTTP 200.
   */
  async openShift(dto: OpenShiftDto, user: JwtPayload) {
    const preDriver = await this.resolveDriver(user);

    const result = await this.dataSource.transaction(async (manager) => {
      // Lock Driver row first (pessimistic_write) to serialize concurrent openShift calls
      // and prevent creating 2 parallel OPEN shifts or clobbering a BUSY driver status.
      const lockedDriver =
        (await manager.findOne(Driver, {
          where: { userId: preDriver.userId },
          lock: { mode: 'pessimistic_write' },
        })) ?? preDriver;

      const existingShift = await manager.findOne(Shift, {
        where: { driverId: preDriver.userId, status: ShiftStatus.OPEN },
        lock: { mode: 'pessimistic_write' },
      });

      const isDriverBusy = lockedDriver.currentShiftStatus === String(DriverShiftStatus.BUSY);

      if (existingShift) {
        // NEVER downgrade a BUSY driver (actively delivering a route) back to ONLINE_READY
        if (!isDriverBusy) {
          await manager.update(
            Driver,
            { userId: preDriver.userId },
            { currentShiftStatus: DriverShiftStatus.ONLINE_READY },
          );
        }

        this.logger.log(
          `Driver ${preDriver.userId} already has an open shift: ${existingShift.id}`,
        );
        return {
          created: false,
          shift: existingShift,
        };
      }

      // Create new shift
      const shift = this.shiftRepo.create({
        driverId: preDriver.userId,
        startTime: new Date(),
        status: ShiftStatus.OPEN,
        startingCashCod: dto.startingCash ?? 0,
        currentLatitude: dto.latitude ?? null,
        currentLongitude: dto.longitude ?? null,
      });

      const saved = await manager.save(Shift, shift);

      // Update driver status → ONLINE_READY (unless already BUSY on an active route)
      if (!isDriverBusy) {
        await manager.update(
          Driver,
          { userId: preDriver.userId },
          { currentShiftStatus: DriverShiftStatus.ONLINE_READY },
        );
      }

      this.logger.log(`Driver ${preDriver.userId} opened shift ${saved.id}`);
      return {
        created: true,
        shift: saved,
      };
    });

    await this.cacheManager?.del('dashboard_stats').catch(() => undefined);

    if (!result.created) {
      return {
        success: true,
        message: 'Ca làm việc hiện đang mở (đã tồn tại)',
        shift: this.formatShift(result.shift),
      };
    }

    return {
      success: true,
      message: 'Ca làm việc đã mở thành công',
      shift: this.formatShift(result.shift),
    };
  }

  // ─── POST /shifts/:id/close & POST /shifts/close ─────────────────────────────

  /**
   * Task 9.1: Close shift by ID with COD declaration.
   * Business rules:
   *   1. Shift must exist
   *   2. Shift must belong to the authenticated driver
   *   3. Shift must be in OPEN status
   *   4. Check pending/arrived stops on active route (warn, don't block)
   *   5. Update status → PENDING_SETTLEMENT, end_time = now, cod_submitted = dto.codSubmitted
   *   6. Update driver.current_shift_status → OFFLINE
   *   7. Calculate codDifference = codCollected - codSubmitted
   */
  async closeShiftById(shiftId: string, dto: CloseShiftDto, user: JwtPayload) {
    const driver = await this.resolveDriver(user);

    return this.dataSource.transaction(async (manager) => {
      // 1. Tìm ca làm việc theo ID với pessimistic write lock để tránh race conditions
      const shift = await manager.findOne(Shift, {
        where: { id: shiftId },
        lock: { mode: 'pessimistic_write' },
      });

      if (!shift) {
        throw new NotFoundException(`Không tìm thấy ca làm việc với id=${shiftId}`);
      }

      // 2. Xác thực quyền sở hữu
      if (shift.driverId !== driver.userId) {
        throw new ForbiddenException('Bạn không có quyền đóng ca làm việc này');
      }

      // 3. Kiểm tra trạng thái OPEN
      if (shift.status !== ShiftStatus.OPEN) {
        throw new BadRequestException(
          `Ca làm việc đang ở trạng thái ${shift.status}, chỉ có thể đóng ca đang OPEN`,
        );
      }

      // 3b. Chặn đóng ca nếu tài xế đang giữ kiện hàng đã lấy chưa bàn giao về Hub (PICKED_UP)
      if (this.pickupTaskRepo && typeof this.pickupTaskRepo.count === 'function') {
        const heldPickupsCount = await this.pickupTaskRepo.count({
          where: {
            driverId: driver.userId,
            status: PickupTaskStatus.PICKED_UP,
          },
        });
        if (heldPickupsCount > 0) {
          throw new ConflictException(
            `Bạn đang giữ ${heldPickupsCount} kiện hàng đã lấy từ Shop chưa bàn giao về Hub (PICKED_UP). Vui lòng bàn giao về Hub trước khi kết thúc ca.`,
          );
        }
      }

      // 3c. Giải phóng các nhiệm vụ lấy hàng chưa lấy (ASSIGNED / PICKING_UP) về hàng chờ để điều phối gán tài xế khác
      let releasedPickupsCount = 0;
      const pendingPickupTasks =
        typeof manager.find === 'function'
          ? await manager.find(PickupTask, {
              where: {
                driverId: driver.userId,
                status: In([PickupTaskStatus.ASSIGNED, PickupTaskStatus.PICKING_UP]),
              },
            })
          : this.pickupTaskRepo && typeof this.pickupTaskRepo.find === 'function'
            ? await this.pickupTaskRepo.find({
                where: {
                  driverId: driver.userId,
                  status: In([PickupTaskStatus.ASSIGNED, PickupTaskStatus.PICKING_UP]),
                },
              })
            : [];

      if (pendingPickupTasks.length > 0) {
        const now = new Date();
        const taskIds = pendingPickupTasks.map((t) => t.id);
        const orderIds = Array.from(
          new Set(
            pendingPickupTasks.map((t) => t.orderId).filter((id): id is string => Boolean(id)),
          ),
        );

        await manager.update(
          PickupTask,
          { id: In(taskIds) },
          {
            status: PickupTaskStatus.CANCELLED,
            activeOrderId: null,
            failureReason: 'Tài xế đóng ca trước khi lấy hàng',
            updatedAt: now,
          },
        );

        if (orderIds.length > 0) {
          await manager.update(
            Order,
            {
              id: In(orderIds),
              status: In([OrderStatus.PICKUP_ASSIGNED, OrderStatus.PICKING_UP]),
            },
            {
              status: OrderStatus.CONFIRMED,
              pickupDriverId: null,
              updatedAt: now,
            },
          );

          const pickupHistoryEntries = orderIds.map((orderId) => ({
            id: uuidv4(),
            orderId,
            status: OrderStatus.CONFIRMED,
            note: 'Tài xế đóng ca trước khi lấy hàng — hoàn đơn về hàng chờ điều phối lấy hàng',
            createdAt: now,
          }));
          await manager.save(OrderStatusHistory, pickupHistoryEntries);
        }

        releasedPickupsCount = pendingPickupTasks.length;
      }

      // 4. Kiểm tra stops còn pending & hoàn đơn chưa giao về kho điều phối
      let pendingStopsCount = 0;
      const activeRoute = await this.routeRepo
        .createQueryBuilder('route')
        .where('route.driver_id = :driverId', { driverId: driver.userId })
        .andWhere('route.status IN (:...statuses)', {
          statuses: ['ASSIGNED', 'IN_PROGRESS', 'CONFIRMED', 'PLANNED'],
        })
        .orderBy('route.created_at', 'DESC')
        .getOne();

      if (activeRoute) {
        const pendingStops =
          (await this.stopRepo.find({
            where: { routeId: activeRoute.id, status: In(['PENDING', 'ARRIVED']) },
          })) ?? [];

        pendingStopsCount =
          pendingStops.length > 0
            ? pendingStops.length
            : await this.stopRepo.count({
                where: { routeId: activeRoute.id, status: In(['PENDING', 'ARRIVED']) },
              });

        if (pendingStops.length > 0) {
          const now = new Date();
          const pendingStopIds = pendingStops.map((s) => s.id);
          const unfinishedOrderIds = pendingStops
            .map((s) => s.orderId)
            .filter((id): id is string => Boolean(id));

          await manager.update(Stop, { id: In(pendingStopIds) }, { status: 'SKIPPED' });
          await manager.update(Route, { id: activeRoute.id }, { status: 'COMPLETED' });

          if (unfinishedOrderIds.length > 0) {
            await manager.update(
              Order,
              { id: In(unfinishedOrderIds) },
              { status: OrderStatus.NEW, driverId: null, updatedAt: now },
            );

            const historyEntries = unfinishedOrderIds.map((orderId) => ({
              id: uuidv4(),
              orderId,
              status: OrderStatus.NEW,
              note: 'Tài xế đóng ca khi còn điểm chưa giao — hoàn đơn về kho điều phối',
              createdAt: now,
            }));
            await manager.save(OrderStatusHistory, historyEntries);
          }
        }
      }

      // 5. Cập nhật shift
      shift.status = ShiftStatus.PENDING_SETTLEMENT;
      shift.endTime = new Date();
      shift.codSubmitted = dto.codSubmitted;
      if (dto.latitude !== undefined) shift.currentLatitude = dto.latitude;
      if (dto.longitude !== undefined) shift.currentLongitude = dto.longitude;

      const saved = await manager.save(Shift, shift);

      // 6. Chuyển trạng thái tài xế sang OFFLINE
      await manager.update(
        Driver,
        { userId: driver.userId },
        { currentShiftStatus: DriverShiftStatus.OFFLINE },
      );

      // 7. Tính chênh lệch COD
      const codCollected = Number(shift.codCollected) || 0;
      const codSubmitted = Number(dto.codSubmitted) || 0;
      const codDifference = codCollected - codSubmitted;

      this.logger.log(
        `Driver ${driver.userId} closed shift ${saved.id} → PENDING_SETTLEMENT ` +
          `(collected=${codCollected}, submitted=${codSubmitted}, diff=${codDifference})`,
      );

      await this.cacheManager?.del('dashboard_stats').catch(() => undefined);

      return {
        success: true,
        message: 'Đã đóng ca thành công. Chờ thủ quỹ đối soát.',
        shift: this.formatShift(saved),
        summary: {
          codCollected,
          codSubmitted,
          codDifference,
          releasedPickupsCount,
          pendingStopsWarning:
            pendingStopsCount > 0 ? `Còn ${pendingStopsCount} điểm dừng chưa hoàn thành` : null,
        },
      };
    });
  }

  /**
   * Close the currently-open shift for the authenticated driver.
   * Backward-compatible wrapper delegating to closeShiftById.
   */
  async closeShift(dto: CloseShiftDto, user: JwtPayload) {
    const driver = await this.resolveDriver(user);

    const shift = await this.shiftRepo.findOne({
      where: { driverId: driver.userId, status: ShiftStatus.OPEN },
    });

    if (!shift) {
      throw new BadRequestException('Tài xế hiện không có ca làm việc nào đang mở');
    }

    const closeDto: CloseShiftDto = {
      codSubmitted: dto.codSubmitted ?? dto.endingCash ?? 0,
      notes: dto.notes,
      latitude: dto.latitude,
      longitude: dto.longitude,
    };

    return this.closeShiftById(shift.id, closeDto, user);
  }

  // ─── GET /driver/active-route ─────────────────────────────────────────────────

  /**
   * Returns the most recent active route for the authenticated driver.
   * "Active" = status IN ('ASSIGNED', 'IN_PROGRESS', 'CONFIRMED', 'PLANNED').
   * Stops are sorted by sequence_no ASC.
   */
  async getActiveRoute(user: JwtPayload) {
    const driver = await this.resolveDriver(user);

    const activeStatuses = ['ASSIGNED', 'IN_PROGRESS', 'CONFIRMED', 'PLANNED'];

    // Query latest route for this driver in active states
    const route = await this.routeRepo
      .createQueryBuilder('route')
      .where('route.driver_id = :driverId', { driverId: driver.userId })
      .andWhere('route.status IN (:...statuses)', { statuses: activeStatuses })
      .orderBy('route.created_at', 'DESC')
      .getOne();

    if (!route) {
      return {
        hasActiveRoute: false,
        message: 'Không có lộ trình giao hàng hoạt động hôm nay',
        route: null,
      };
    }

    // Load stops sorted by sequence_no ASC, with eager Order relation
    const stops = await this.stopRepo.find({
      where: { routeId: route.id },
      order: { sequenceNo: 'ASC' },
      relations: ['order', 'order.customer'],
    });

    const stopIds = stops.map((s) => s.id);
    let podMap = new Map<string, ProofOfDelivery>();
    if (this.podRepo && stopIds.length > 0) {
      const pods = await this.podRepo.findBy({ stopId: In(stopIds) });
      podMap = new Map(pods.map((p) => [p.stopId, p]));
    }

    // Load depot
    const depot = await this.depotRepo.findOne({ where: { id: route.depotId } });

    // Parse polyline
    let polyline: [number, number][] = [];
    if (route.polyline) {
      try {
        polyline = JSON.parse(route.polyline) as [number, number][];
      } catch {
        polyline = [];
      }
    }

    return {
      hasActiveRoute: true,
      route: {
        id: route.id,
        status: route.status,
        totalDistanceKm: Number(route.totalDistanceKm),
        totalDurationMinutes: Number(route.totalEstimatedTimeMin),
        polyline,
        depot: depot
          ? {
              id: depot.id,
              name: depot.name,
              address: depot.address,
              latitude: Number(depot.latitude),
              longitude: Number(depot.longitude),
            }
          : null,
        stops: stops.map((s) => {
          const pod = podMap.get(s.id);
          const rescheduledDate = pod?.rescheduledDate ?? null;
          const failureReason = pod?.failureReason ?? null;
          const confirmedAt = pod?.confirmedAt ?? null;
          return {
            id: s.id,
            sequenceNo: s.sequenceNo,
            status: s.status,
            arrivedAt: s.arrivedAt ?? null,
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
                  customer: s.order.customer ? { fullName: s.order.customer.fullName } : null,
                  codAmount: Number(s.order.codAmount),
                  deliveryFee: Number(s.order.deliveryFee ?? 0),
                  insuranceFee: Number(s.order.insuranceFee ?? 0),
                  feePayer: s.order.feePayer ?? 'SENDER',
                  driverCollectAmount:
                    s.order.driverCollectAmount !== undefined &&
                    s.order.driverCollectAmount !== null
                      ? Number(s.order.driverCollectAmount)
                      : Number(s.order.codAmount ?? 0),
                  codSettlementStatus: s.order.codSettlementStatus ?? CodSettlementStatus.NONE,
                  shortfallAmount: Number(s.order.shortfallAmount ?? 0),
                  status: s.order.status,
                  rescheduledDate,
                  failureReason,
                  confirmedAt,
                }
              : null,
          };
        }),
      },
    };
  }

  // ─── GET /driver/shift/summary ────────────────────────────────────────────────

  /**
   * Returns a summary dashboard for the authenticated driver.
   * Used by mobile Frame 16: shift status card, order counters, and true POD/shift COD balance.
   */
  async getShiftSummary(user: JwtPayload) {
    const driver = await this.resolveDriver(user);

    // Current open shift (if any)
    const activeShift = await this.shiftRepo.findOne({
      where: { driverId: driver.userId, status: ShiftStatus.OPEN },
    });

    // Refresh driver to get current status
    const freshDriver = await this.driverRepo.findOne({ where: { userId: driver.userId } });

    let assignedOrdersCount = 0;
    let deliveredOrdersCount = 0;
    let failedOrdersCount = 0;
    let expectedCodAmount = 0;
    let collectedFromPods = 0;
    let hasPodData = false;
    let shortfallOrdersCount = 0;

    // Find the latest active route
    const activeStatuses = ['ASSIGNED', 'IN_PROGRESS', 'CONFIRMED', 'PLANNED'];
    const route = await this.routeRepo
      .createQueryBuilder('route')
      .where('route.driver_id = :driverId', { driverId: driver.userId })
      .andWhere('route.status IN (:...statuses)', { statuses: activeStatuses })
      .orderBy('route.created_at', 'DESC')
      .getOne();

    // Inspect active route, or all routes linked to the OPEN shift if active route already completed
    let routeIdsToInspect: string[] = [];
    if (route) {
      routeIdsToInspect = [route.id];
    } else if (activeShift && typeof this.routeRepo.find === 'function') {
      const shiftRoutes = await this.routeRepo.find({
        where: { shiftId: activeShift.id },
        order: { createdAt: 'DESC' },
      });
      if (Array.isArray(shiftRoutes) && shiftRoutes.length > 0) {
        routeIdsToInspect = shiftRoutes.map((r) => r.id);
      }
    }

    if (routeIdsToInspect.length > 0) {
      const stops = await this.stopRepo.find({
        where:
          routeIdsToInspect.length === 1
            ? { routeId: routeIdsToInspect[0] }
            : { routeId: In(routeIdsToInspect) },
        relations: ['order'],
      });

      assignedOrdersCount = stops.length;

      const deliveredStops = stops.filter((s) => s.order?.status === OrderStatus.DELIVERED);
      deliveredOrdersCount = deliveredStops.length;

      failedOrdersCount = stops.filter(
        (s) =>
          s.order?.status === OrderStatus.FAILED ||
          s.order?.status === OrderStatus.RESCHEDULED ||
          s.order?.status === OrderStatus.CANCELLED,
      ).length;

      expectedCodAmount = roundMoney(
        deliveredStops.reduce(
          (sum, s) => sum + (s.order ? getExpectedDriverCollectAmount(s.order) : 0),
          0,
        ),
      );

      const deliveredStopIds = deliveredStops.map((s) => s.id);
      let podMap = new Map<string, ProofOfDelivery>();
      if (this.podRepo && deliveredStopIds.length > 0) {
        const pods = await this.podRepo.findBy({ stopId: In(deliveredStopIds) });
        if (Array.isArray(pods) && pods.length > 0) {
          hasPodData = true;
          podMap = new Map(pods.map((p) => [p.stopId, p]));
        }
      }

      if (hasPodData) {
        let podSum = 0;
        for (const stop of deliveredStops) {
          const expected = stop.order ? getExpectedDriverCollectAmount(stop.order) : 0;
          const pod = podMap.get(stop.id);
          const actual = pod ? roundMoney(Number(pod.codCollected || 0)) : 0;
          podSum += actual;
          if (
            stop.order?.codSettlementStatus === CodSettlementStatus.SHORTFALL_PENDING_REVIEW ||
            (expected > 0 && actual < expected)
          ) {
            shortfallOrdersCount++;
          }
        }
        collectedFromPods = roundMoney(podSum);
      } else {
        for (const stop of deliveredStops) {
          if (stop.order?.codSettlementStatus === CodSettlementStatus.SHORTFALL_PENDING_REVIEW) {
            shortfallOrdersCount++;
          }
        }
      }
    }

    const shiftCodCollected = activeShift ? roundMoney(Number(activeShift.codCollected || 0)) : 0;
    const submittedCodAmount = activeShift ? roundMoney(Number(activeShift.codSubmitted || 0)) : 0;

    let collectedCodAmount: number;
    if (hasPodData) {
      collectedCodAmount =
        activeShift && shiftCodCollected > collectedFromPods
          ? shiftCodCollected
          : collectedFromPods;
    } else if (activeShift && shiftCodCollected > 0) {
      collectedCodAmount = shiftCodCollected;
    } else if (!this.podRepo) {
      collectedCodAmount = expectedCodAmount;
    } else {
      collectedCodAmount = 0;
    }

    const discrepancyAmount = roundMoney(collectedCodAmount - submittedCodAmount);
    const pendingCodAmount = roundMoney(Math.max(0, discrepancyAmount));
    const podShortfallAmount = hasPodData
      ? roundMoney(Math.max(0, expectedCodAmount - collectedFromPods))
      : 0;

    return {
      shiftStatus: freshDriver?.currentShiftStatus ?? DriverShiftStatus.OFFLINE,
      activeShift: activeShift ? this.formatShift(activeShift) : null,
      assignedOrdersCount,
      deliveredOrdersCount,
      failedOrdersCount,
      pendingCodAmount,
      expectedCodAmount,
      collectedCodAmount,
      submittedCodAmount,
      discrepancyAmount,
      podShortfallAmount,
      shortfallOrdersCount,
    };
  }

  // ─── GET /driver/shifts/history ──────────────────────────────────────────────

  /**
   * Returns paginated shift history for the authenticated driver.
   * Includes COD collections, submissions, discrepancy and settlement status.
   */
  async getShiftHistory(user: JwtPayload, page = 1, limit = 20) {
    const driver = await this.resolveDriver(user);
    const skip = (page - 1) * limit;

    const [shifts, total] = await this.shiftRepo.findAndCount({
      where: { driverId: driver.userId },
      order: { startTime: 'DESC' },
      skip,
      take: limit,
    });

    // Lookup reconciling admin names
    const adminMap = new Map<string, string>();
    const adminIds = shifts
      .map((s) => s.reconciledBy)
      .filter((id): id is string => typeof id === 'string' && id.trim().length > 0);

    if (adminIds.length > 0) {
      try {
        const users = await this.dataSource.getRepository(User).find({
          where: { id: In(adminIds) },
          select: ['id', 'fullName'],
        });
        for (const u of users) {
          adminMap.set(u.id, u.fullName);
        }
      } catch (err: unknown) {
        const msg = err instanceof Error ? err.message : String(err);
        this.logger.warn(`Could not load admin names for shift history: ${msg}`);
      }
    }

    const items = shifts.map((shift) => {
      const codCollected = Number(shift.codCollected) || 0;
      const codSubmitted = Number(shift.codSubmitted) || 0;
      const startingCashCod = Number(shift.startingCashCod) || 0;
      const codDifference = codCollected - codSubmitted;

      return {
        id: shift.id,
        driverId: shift.driverId,
        startTime: shift.startTime,
        endTime: shift.endTime ?? null,
        status: shift.status,
        startingCashCod,
        codCollected,
        codSubmitted,
        codDifference,
        currentLatitude: shift.currentLatitude !== null ? Number(shift.currentLatitude) : null,
        currentLongitude: shift.currentLongitude !== null ? Number(shift.currentLongitude) : null,
        reconciledBy: shift.reconciledBy,
        reconciledByName: shift.reconciledBy ? adminMap.get(shift.reconciledBy) || null : null,
        reconciledAt: shift.reconciledAt ?? null,
        createdAt: shift.createdAt,
        updatedAt: shift.updatedAt,
      };
    });

    return {
      success: true,
      items,
      total,
      page,
      limit,
      totalPages: Math.ceil(total / limit) || 1,
    };
  }
}
