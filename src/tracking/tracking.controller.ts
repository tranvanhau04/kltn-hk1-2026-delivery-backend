import {
  Controller,
  Get,
  Post,
  Body,
  Param,
  HttpException,
  HttpStatus,
  Inject,
  Optional,
  ForbiddenException,
} from '@nestjs/common';
import { CACHE_MANAGER } from '@nestjs/cache-manager';
import type { Cache } from 'cache-manager';
import { InjectRepository } from '@nestjs/typeorm';
import { Repository, In, Not } from 'typeorm';
import { TrackingLog } from '../entities/tracking-log.entity';
import { Driver } from '../entities/driver.entity';
import { Route } from '../entities/route.entity';
import { Stop } from '../entities/stop.entity';
import { User, UserRole } from '../entities/user.entity';
import { ProofOfDelivery } from '../entities/proof-of-delivery.entity';
import { SimulationService } from './simulation.service';
import { S3Service } from '../s3/s3.service';
import { Roles } from '../auth/decorators/roles.decorator';
import { CurrentUser } from '../auth/decorators/current-user.decorator';
import type { JwtPayload } from '../auth/interfaces/jwt-payload.interface';
import { UpdateLocationDto } from './dto/update-location.dto';
import { v4 as uuidv4 } from 'uuid';

@Controller()
@Roles(UserRole.ADMIN, UserRole.DISPATCHER, UserRole.DRIVER)
export class TrackingController {
  constructor(
    @InjectRepository(TrackingLog) private readonly logRepo: Repository<TrackingLog>,
    @InjectRepository(Driver) private readonly driverRepo: Repository<Driver>,
    @InjectRepository(Route) private readonly routeRepo: Repository<Route>,
    @InjectRepository(Stop) private readonly stopRepo: Repository<Stop>,
    @InjectRepository(User) private readonly userRepo: Repository<User>,
    private readonly simulationService: SimulationService,
    @Optional()
    @InjectRepository(ProofOfDelivery)
    private readonly podRepo?: Repository<ProofOfDelivery>,
    @Optional()
    private readonly s3Service?: S3Service,
    @Optional()
    @Inject(CACHE_MANAGER)
    private readonly cacheManager?: Cache,
  ) {}

  /**
   * POST /api/tracking/simulate/start
   * Starts background GPS simulation for driver Văn Hậu Trần
   */
  @Post('tracking/simulate/start')
  @Roles(UserRole.ADMIN, UserRole.DISPATCHER)
  startSimulation() {
    return this.simulationService.startSimulation();
  }

  /**
   * POST /api/tracking/simulate/stop
   * Stops background GPS simulation
   */
  @Post('tracking/simulate/stop')
  @Roles(UserRole.ADMIN, UserRole.DISPATCHER)
  stopSimulation() {
    return this.simulationService.stopSimulation();
  }

  /**
   * GET /api/tracking/simulate/status
   */
  @Get('tracking/simulate/status')
  @Roles(UserRole.ADMIN, UserRole.DISPATCHER)
  getSimulationStatus() {
    return { isRunning: this.simulationService.isRunning() };
  }

  /**
   * GET /api/tracking/live
   * Returns each active driver's latest real GPS position + active route polyline.
   * If no GPS log exists for a driver, returns positionUnknown: true with null coordinates.
   * Never emits random/generated coordinates.
   */
  @Get('tracking/live')
  @Roles(UserRole.ADMIN, UserRole.DISPATCHER)
  async liveTracking() {
    // 1. Fetch only non-offline drivers directly in SQL
    const activeDrivers = await this.driverRepo.find({
      where: { currentShiftStatus: Not('OFFLINE') },
    });

    if (activeDrivers.length === 0) {
      return [];
    }

    const driverIds = activeDrivers.map((d) => d.userId);

    // 2. Batch-fetch users, latest GPS ping per driver, and active routes in parallel (4 queries total instead of 1 + 3N)
    const [users, latestLogs, activeRoutes] = await Promise.all([
      this.userRepo.find({
        where: { id: In(driverIds) },
        select: ['id', 'fullName', 'phone'],
      }),
      this.logRepo
        .createQueryBuilder('log')
        .innerJoin(
          (sub) =>
            sub
              .select('tl.driver_id', 'driverId')
              .addSelect('MAX(tl.timestamp)', 'maxTs')
              .from(TrackingLog, 'tl')
              .where('tl.driver_id IN (:...driverIds)', { driverIds })
              .groupBy('tl.driver_id'),
          'latest',
          'latest.driverId = log.driver_id AND latest.maxTs = log.timestamp',
        )
        .where('log.driver_id IN (:...driverIds)', { driverIds })
        .orderBy('log.timestamp', 'DESC')
        .getMany(),
      this.routeRepo.find({
        where: {
          driverId: In(driverIds),
          status: In(['ASSIGNED', 'IN_PROGRESS', 'PLANNED', 'CONFIRMED']),
        },
        order: { routeDate: 'DESC', createdAt: 'DESC' },
      }),
    ]);

    const userMap = new Map(users.map((u) => [u.id, u]));

    const latestLogMap = new Map<string, TrackingLog>();
    for (const log of latestLogs) {
      if (!latestLogMap.has(log.driverId)) {
        latestLogMap.set(log.driverId, log);
      }
    }

    const activeRouteMap = new Map<string, Route>();
    for (const r of activeRoutes) {
      if (!activeRouteMap.has(r.driverId)) {
        activeRouteMap.set(r.driverId, r);
      }
    }

    return activeDrivers.map((driver) => {
      const user = userMap.get(driver.userId);
      const latestLog = latestLogMap.get(driver.userId);
      const activeRoute = activeRouteMap.get(driver.userId);

      let polyline: [number, number][] = [];
      if (activeRoute?.polyline) {
        try {
          polyline = JSON.parse(activeRoute.polyline) as [number, number][];
        } catch {
          polyline = [];
        }
      }

      // Determine real GPS position — NEVER use Math.random() or generated coordinates.
      const hasRealGps =
        latestLog &&
        latestLog.latitude != null &&
        latestLog.longitude != null &&
        Number(latestLog.latitude) !== 0 &&
        Number(latestLog.longitude) !== 0;

      const currentLat: number | null = hasRealGps ? Number(latestLog.latitude) : null;
      const currentLng: number | null = hasRealGps ? Number(latestLog.longitude) : null;
      const positionUnknown = !hasRealGps;

      return {
        driverId: driver.userId,
        fullName: user?.fullName ?? 'Unknown',
        phone: user?.phone ?? '',
        licensePlate: driver.licensePlate,
        vehicleType: driver.vehicleType,
        currentShiftStatus: driver.currentShiftStatus,
        currentLat,
        currentLng,
        positionUnknown,
        lastUpdated: latestLog?.timestamp ?? null,
        activeRoute: activeRoute
          ? {
              routeId: activeRoute.id,
              totalDistanceKm: Number(activeRoute.totalDistanceKm),
              totalEstimatedTimeMin: Number(activeRoute.totalEstimatedTimeMin),
              status: activeRoute.status,
              polyline,
            }
          : null,
      };
    });
  }

  /**
   * POST /api/driver/location
   * Receives real GPS coordinates from the mobile driver app and stores in tracking_logs.
   * Accepts optional speed and heading for richer telemetry.
   */
  @Post('driver/location')
  @Roles(UserRole.DRIVER, UserRole.ADMIN, UserRole.DISPATCHER)
  async postLocation(@Body() dto: UpdateLocationDto, @CurrentUser() user: JwtPayload) {
    if (user?.role === UserRole.DRIVER && user.sub !== dto.driverId) {
      throw new ForbiddenException('Bạn chỉ có thể cập nhật vị trí của chính mình');
    }
    if (!dto.driverId || dto.lat == null || dto.lng == null) {
      throw new HttpException('driverId, lat and lng are required', HttpStatus.BAD_REQUEST);
    }

    const log = this.logRepo.create({
      id: uuidv4(),
      driverId: dto.driverId,
      shiftId: null,
      latitude: dto.lat,
      longitude: dto.lng,
    });
    await this.logRepo.save(log);
    return { success: true, timestamp: log.timestamp };
  }

  /**
   * GET /api/tracking/driver/:driverId/route-today
   * Alias: GET /api/driver/:driverId/route
   * Returns the active route + ordered stops with full order details for the driver's mobile app & web admin.
   * Returns a clean 404-style response when no route is assigned for today — never returns mock data.
   */
  @Get('tracking/driver/:driverId/route-today')
  @Roles(UserRole.ADMIN, UserRole.DISPATCHER, UserRole.DRIVER)
  async getDriverRouteToday(@Param('driverId') driverId: string, @CurrentUser() user: JwtPayload) {
    if (user?.role === UserRole.DRIVER && user.sub !== driverId) {
      throw new ForbiddenException('Bạn chỉ có thể xem lộ trình của chính mình');
    }
    return this.findDriverRoute(driverId);
  }

  @Get('driver/:driverId/route')
  @Roles(UserRole.ADMIN, UserRole.DISPATCHER, UserRole.DRIVER)
  async getDriverRouteAlias(@Param('driverId') driverId: string, @CurrentUser() user: JwtPayload) {
    if (user?.role === UserRole.DRIVER && user.sub !== driverId) {
      throw new ForbiddenException('Bạn chỉ có thể xem lộ trình của chính mình');
    }
    return this.findDriverRoute(driverId);
  }

  private async findDriverRoute(driverId: string) {
    const driver = await this.driverRepo.findOne({ where: { userId: driverId } });
    if (!driver) {
      return {
        success: false,
        message: 'Driver not found',
        route: null,
        stops: [],
      };
    }

    // Get most recent active route for this driver (ignoring date for testing)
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
      // No active route today — return clear response, NO mock data
      return {
        success: false,
        message: 'No active route assigned for today. Please contact your dispatcher.',
        route: null,
        stops: [],
      };
    }

    // Load stops with order data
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
      },
      stops: await Promise.all(
        stops.map(async (s) => {
          const pod = podMap.get(s.id);
          const rescheduledDate = pod?.rescheduledDate ?? null;
          const failureReason = pod?.failureReason ?? null;
          const confirmedAt = pod?.confirmedAt ?? null;
          const presignedPhotoUrl =
            pod?.photoUrl && this.s3Service
              ? await this.s3Service.getPresignedUrl(pod.photoUrl).catch(() => pod.photoUrl)
              : (pod?.photoUrl ?? null);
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
                  photoUrl: presignedPhotoUrl,
                  codCollected: Number(pod.codCollected) || 0,
                }
              : null,
            order: s.order
              ? {
                  id: s.order.id,
                  code: s.order.code,
                  senderName: s.order.senderName ?? null,
                  senderPhone: s.order.senderPhone ?? null,
                  pickupAddress: s.order.pickupAddress ?? null,
                  receiverName: s.order.receiverName,
                  receiverPhone: s.order.receiverPhone,
                  deliveryAddress: s.order.deliveryAddress,
                  latitude: Number(s.order.latitude),
                  longitude: Number(s.order.longitude),
                  lat: Number(s.order.latitude),
                  lng: Number(s.order.longitude),
                  weightKg: Number(s.order.weightKg ?? 0),
                  volumeM3: Number(s.order.volumeM3 ?? 0),
                  itemName: s.order.itemName ?? null,
                  serviceType: s.order.serviceType ?? null,
                  pickupMethod: s.order.pickupMethod ?? null,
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
                    s.order.driverCollectAmount !== undefined &&
                    s.order.driverCollectAmount !== null
                      ? Number(s.order.driverCollectAmount)
                      : Number(s.order.codAmount ?? 0),
                  codSettlementStatus: s.order.codSettlementStatus ?? 'NONE',
                  shortfallAmount: Number(s.order.shortfallAmount ?? 0),
                  status: s.order.status,
                  rescheduledDate,
                  failureReason,
                  confirmedAt,
                  createdAt: s.order.createdAt,
                }
              : null,
          };
        }),
      ),
      orders: stops
        .filter((s) => s.order)
        .map((s) => {
          const pod = podMap.get(s.id);
          const rescheduledDate = pod?.rescheduledDate ?? null;
          const failureReason = pod?.failureReason ?? null;
          const confirmedAt = pod?.confirmedAt ?? null;
          return {
            id: s.order.id,
            code: s.order.code,
            receiverName: s.order.receiverName,
            receiverPhone: s.order.receiverPhone,
            deliveryAddress: s.order.deliveryAddress,
            latitude: Number(s.order.latitude),
            longitude: Number(s.order.longitude),
            codAmount: Number(s.order.codAmount),
            deliveryFee: Number(s.order.deliveryFee ?? 0),
            insuranceFee: Number(s.order.insuranceFee ?? 0),
            feePayer: s.order.feePayer ?? 'SENDER',
            driverCollectAmount:
              s.order.driverCollectAmount !== undefined && s.order.driverCollectAmount !== null
                ? Number(s.order.driverCollectAmount)
                : Number(s.order.codAmount ?? 0),
            status: s.order.status,
            stopStatus: s.status,
            sequenceNo: s.sequenceNo,
            rescheduledDate,
            failureReason,
            confirmedAt,
            createdAt: s.order.createdAt,
          };
        }),
    };
  }

  /**
   * POST /api/driver/:driverId/shift/end
   * Ends the driver's shift by setting their status to OFFLINE.
   */
  @Post('driver/:driverId/shift/end')
  @Roles(UserRole.ADMIN, UserRole.DISPATCHER, UserRole.DRIVER)
  async endDriverShift(@Param('driverId') driverId: string, @CurrentUser() user: JwtPayload) {
    if (user?.role === UserRole.DRIVER && user.sub !== driverId) {
      throw new ForbiddenException('Bạn chỉ có thể kết thúc ca của chính mình');
    }
    const driver = await this.driverRepo.findOne({ where: { userId: driverId } });
    if (!driver) {
      throw new HttpException('Driver not found', HttpStatus.NOT_FOUND);
    }

    driver.currentShiftStatus = 'OFFLINE';
    await this.driverRepo.save(driver);
    await this.cacheManager?.del('dashboard_stats').catch(() => undefined);

    return { success: true };
  }

  /**
   * POST /api/driver/:driverId/shift/start
   * Starts the driver's shift by setting their status to ONLINE_READY.
   */
  @Post('driver/:driverId/shift/start')
  @Roles(UserRole.ADMIN, UserRole.DISPATCHER, UserRole.DRIVER)
  async startDriverShift(@Param('driverId') driverId: string, @CurrentUser() user: JwtPayload) {
    if (user?.role === UserRole.DRIVER && user.sub !== driverId) {
      throw new ForbiddenException('Bạn chỉ có thể bắt đầu ca của chính mình');
    }
    const driver = await this.driverRepo.findOne({ where: { userId: driverId } });
    if (!driver) {
      throw new HttpException('Driver not found', HttpStatus.NOT_FOUND);
    }

    if (driver.currentShiftStatus !== 'BUSY') {
      driver.currentShiftStatus = 'ONLINE_READY';
      await this.driverRepo.save(driver);
    }
    await this.cacheManager?.del('dashboard_stats').catch(() => undefined);

    return { success: true };
  }
}
