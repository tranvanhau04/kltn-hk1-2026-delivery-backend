import {
  Controller,
  Post,
  Get,
  Body,
  HttpCode,
  HttpStatus,
  Logger,
  Query,
  Param,
  ParseUUIDPipe,
  BadRequestException,
} from '@nestjs/common';
import { InjectRepository } from '@nestjs/typeorm';
import { Repository, In } from 'typeorm';
import { Throttle } from '@nestjs/throttler';
import { VrpService } from './vrp.service';
import type { VrpSolutionResult } from './vrp.service';
import { RoutesService } from '../routes/routes.service';
import { ConfirmRoutesDto, QueryRoutesDto } from '../routes/dto/confirm-routes.dto';
import { OptimizeVrpDto } from './dto/optimize-vrp.dto';
import { Order, OrderStatus } from '../entities/order.entity';
import { Driver } from '../entities/driver.entity';
import { Depot } from '../entities/depot.entity';
import { User, UserRole } from '../entities/user.entity';
import { ZoneDriver } from '../entities/zone-driver.entity';
import { Roles } from '../auth/decorators/roles.decorator';
import { CurrentUser } from '../auth/decorators/current-user.decorator';
import type { JwtPayload } from '../auth/interfaces/jwt-payload.interface';
import { assertDepotAccess, resolveEffectiveDepotId } from '../common/utils/hub-scope.util';

/**
 * VRP Controller — exposes the VRP optimization + confirmation workflow.
 *
 * POST /vrp/optimize → Run the CVRP+VRPTW solver
 * POST /vrp/confirm  → Confirm & persist optimized routes (atomic transaction)
 * GET  /vrp/routes   → Proxy to RoutesService.findAll
 * GET  /vrp/routes/:id → Proxy to RoutesService.findById
 */
@Controller('vrp')
@Roles(UserRole.DISPATCHER, UserRole.ADMIN)
export class VrpController {
  private readonly logger = new Logger(VrpController.name);

  constructor(
    private readonly vrpService: VrpService,
    private readonly routesService: RoutesService,
    @InjectRepository(Order) private readonly orderRepo: Repository<Order>,
    @InjectRepository(Driver) private readonly driverRepo: Repository<Driver>,
    @InjectRepository(Depot) private readonly depotRepo: Repository<Depot>,
    @InjectRepository(User) private readonly userRepo: Repository<User>,
    @InjectRepository(ZoneDriver) private readonly zoneDriverRepo: Repository<ZoneDriver>,
  ) {}

  /**
   * Resolves the caller's authoritative depot scope from DB (for DISPATCHER)
   * so admin hub reassignments take effect immediately without waiting for JWT refresh.
   */
  private async getScopedUser(user: JwtPayload): Promise<JwtPayload> {
    if (user?.role !== UserRole.DISPATCHER || !user.sub) {
      return user;
    }
    const dbUser = await this.userRepo.findOne({ where: { id: user.sub } });
    return dbUser ? { ...user, depotId: dbUser.depotId ?? null } : user;
  }

  /**
   * POST /vrp/optimize
   * Runs the CVRP + 2-opt + VRPTW solver.
   * Returns proposed routes WITHOUT persisting to the database.
   *
   * Requires: DISPATCHER or ADMIN role.
   */
  @Post('optimize')
  @Throttle({ default: { limit: 15, ttl: 60000 } })
  @HttpCode(HttpStatus.OK)
  @Roles(UserRole.DISPATCHER, UserRole.ADMIN)
  async optimize(
    @Body() dto: OptimizeVrpDto,
    @CurrentUser() user: JwtPayload,
  ): Promise<VrpSolutionResult> {
    const scopedUser = await this.getScopedUser(user);
    const effectiveDepotId = resolveEffectiveDepotId(scopedUser, dto.depotId);
    if (!effectiveDepotId) {
      throw new BadRequestException('depotId (Hub) is required for VRP optimization');
    }

    const depot = await this.depotRepo.findOne({ where: { id: effectiveDepotId } });

    if (!depot) {
      throw new BadRequestException(`Không tìm thấy Hub với ID: ${effectiveDepotId}`);
    }

    // Physical Hub + Status filter: orders must be NEW/RESCHEDULED AND physically present at this depot
    const orderQb = this.orderRepo
      .createQueryBuilder('order')
      .where('order.status IN (:...statuses)', {
        statuses: [OrderStatus.NEW, OrderStatus.RESCHEDULED],
      })
      .andWhere('COALESCE(order.current_depot_id, order.depot_id) = :depotId', {
        depotId: depot.id,
      });

    if (dto.orderIds?.length) {
      orderQb.andWhere('order.id IN (:...orderIds)', { orderIds: dto.orderIds });
    }
    if (dto.zoneId) {
      orderQb.andWhere('order.zone_id = :zoneId', { zoneId: dto.zoneId });
    }

    const orders = await orderQb.getMany();

    // Determine target zone for geographical clustering and driver availability
    const targetZoneId = dto.zoneId;

    // Driver Availability: Only include drivers who have an active shift (status = ONLINE or equivalent) in the selected zone
    const ACTIVE_SHIFT_STATUSES = ['ONLINE', 'ONLINE_READY', 'ON_DUTY'];

    let zoneDriverIds: Set<string> | null = null;
    if (targetZoneId) {
      const zoneDrivers = await this.zoneDriverRepo.find({ where: { zoneId: targetZoneId } });
      if (zoneDrivers.length > 0) {
        zoneDriverIds = new Set(zoneDrivers.map((zd) => zd.driverId));
      }
    }

    const driversRaw = await this.driverRepo.find(
      dto.driverIds?.length
        ? { where: { userId: In(dto.driverIds) } }
        : depot?.id
          ? { where: { depotId: depot.id } }
          : {},
    );

    // Filter drivers by hub ownership, active shift status, and zone assignment
    const eligibleDrivers = driversRaw.filter((d) => {
      if (d.depotId && d.depotId !== depot.id) {
        return false;
      }

      const isActive =
        ACTIVE_SHIFT_STATUSES.includes(d.currentShiftStatus) ||
        (d.currentShiftStatus !== 'OFFLINE' && d.currentShiftStatus !== 'BUSY');
      if (!isActive) return false;

      if (zoneDriverIds && !zoneDriverIds.has(d.userId)) {
        return false;
      }
      return true;
    });

    const userIds = eligibleDrivers.map((d) => d.userId);
    const users = userIds.length ? await this.userRepo.find({ where: { id: In(userIds) } }) : [];
    const userMap = new Map(users.map((u) => [u.id, u]));

    // Map drivers strictly to their designated working zones from zone_drivers
    const allZoneDrivers = await this.zoneDriverRepo.find();
    const driverZoneMap = new Map<string, string[]>();
    for (const zd of allZoneDrivers) {
      const list = driverZoneMap.get(zd.driverId) || [];
      list.push(zd.zoneId);
      driverZoneMap.set(zd.driverId, list);
    }

    // Vehicle Capacity Constraints: Map each available driver to vehicle's maximum payload (Weight/Volume)
    const drivers = eligibleDrivers.map((d) => {
      const u = userMap.get(d.userId);
      return {
        userId: d.userId,
        fullName: u?.fullName ?? 'Unknown Driver',
        phone: u?.phone ?? '',
        licensePlate: d.licensePlate,
        vehicleType: d.vehicleType,
        maxWeightKg: Number(d.maxWeightKg),
        maxVolumeM3: Number(d.maxVolumeM3),
        zoneIds: driverZoneMap.get(d.userId) || [],
      };
    });

    this.logger.log(
      `Optimize request: dispatcher=${user?.sub}, zone=${targetZoneId || 'ALL'}, orders=${orders.length}, drivers=${drivers.length}`,
    );

    return this.vrpService.solve(
      {
        id: depot.id,
        name: depot.name,
        latitude: Number(depot.latitude),
        longitude: Number(depot.longitude),
      },
      orders.map((o) => ({
        id: o.id,
        code: o.code,
        receiverName: o.receiverName,
        receiverPhone: o.receiverPhone,
        deliveryAddress: o.deliveryAddress,
        latitude: Number(o.latitude),
        longitude: Number(o.longitude),
        weightKg: Number(o.weightKg),
        volumeM3: Number(o.volumeM3),
        codAmount: Number(o.codAmount),
        zoneId: o.zoneId,
        timeWindowStart:
          (o as unknown as { timeWindowStart?: number }).timeWindowStart ?? undefined,
        timeWindowEnd: (o as unknown as { timeWindowEnd?: number }).timeWindowEnd ?? undefined,
      })),
      drivers,
      targetZoneId,
    );
  }

  /**
   * POST /vrp/confirm
   * Confirms and persists proposed routes in a single atomic transaction.
   *
   * Requires: DISPATCHER or ADMIN role.
   */
  @Post('confirm')
  @HttpCode(HttpStatus.OK)
  @Roles(UserRole.DISPATCHER, UserRole.ADMIN)
  async confirm(@Body() dto: ConfirmRoutesDto, @CurrentUser() user: JwtPayload) {
    const scopedUser = await this.getScopedUser(user);
    for (const r of dto.routes ?? []) {
      assertDepotAccess(scopedUser, r.depotId, 'tuyến giao hàng');
    }
    this.logger.log(`Confirm request: dispatcher=${user?.sub}, routes=${dto.routes?.length ?? 0}`);
    return this.routesService.confirmRoutes(dto, user?.sub);
  }

  /**
   * GET /vrp/routes
   * List all routes (proxy to RoutesService).
   */
  @Get('routes')
  async listRoutes(@Query() query: QueryRoutesDto, @CurrentUser() user: JwtPayload) {
    const scopedUser = await this.getScopedUser(user);
    const depotId = resolveEffectiveDepotId(scopedUser, query.depotId);
    return this.routesService.findAll({ ...query, depotId });
  }

  /**
   * GET /vrp/routes/:id
   * Get route detail (proxy to RoutesService).
   */
  @Get('routes/:id')
  async getRoute(
    @Param('id', new ParseUUIDPipe({ version: '4', optional: true })) id: string,
    @CurrentUser() user: JwtPayload,
  ) {
    const scopedUser = await this.getScopedUser(user);
    const route = (await this.routesService.findById(id)) as { depotId?: string };
    assertDepotAccess(scopedUser, route?.depotId, 'lộ trình');
    return route;
  }
}
