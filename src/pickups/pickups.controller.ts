import {
  Body,
  Controller,
  Get,
  HttpCode,
  HttpStatus,
  Param,
  Patch,
  Post,
  Query,
} from '@nestjs/common';
import { Throttle } from '@nestjs/throttler';
import { Roles } from '../auth/decorators/roles.decorator';
import { CurrentUser } from '../auth/decorators/current-user.decorator';
import { UserRole } from '../entities/user.entity';
import type { JwtPayload } from '../auth/interfaces/jwt-payload.interface';
import { PickupsService } from './pickups.service';
import { ConfirmOrderDto } from './dto/confirm-order.dto';
import { AssignPickupDto } from './dto/assign-pickup.dto';
import { CancelPickupDto } from './dto/cancel-pickup.dto';
import { QueryPendingOrdersDto, QueryPickupsDto } from './dto/query-pickups.dto';
import { QueryAvailableDriversDto } from './dto/query-available-drivers.dto';
import { AutoAssignPreviewDto } from './dto/auto-assign-preview.dto';
import { AutoAssignCommitDto } from './dto/auto-assign-commit.dto';

@Controller('pickups')
@Roles(UserRole.ADMIN, UserRole.DISPATCHER)
export class PickupsController {
  constructor(private readonly pickupsService: PickupsService) {}

  /**
   * GET /api/pickups/pending-orders
   * Orders in CREATED or CONFIRMED waiting for dispatcher approval or driver pickup assignment.
   */
  @Get('pending-orders')
  findPendingOrders(@Query() query: QueryPendingOrdersDto) {
    return this.pickupsService.findPendingOrders(query);
  }

  /**
   * GET /api/pickups/available-drivers
   * Drivers available for first-mile pickup with real-time remaining weight/volume capacity and zone matching.
   */
  @Get('available-drivers')
  findAvailableDrivers(@Query() query: QueryAvailableDriversDto) {
    return this.pickupsService.findAvailableDrivers(query);
  }

  /**
   * POST /api/pickups/auto-assign/preview
   * Read-only VRP calculation for first-mile pickup auto-dispatch (does NOT mutate DB).
   */
  @Post('auto-assign/preview')
  @Throttle({ default: { limit: 20, ttl: 60000 } })
  @HttpCode(HttpStatus.OK)
  autoAssignPreview(@Body() dto: AutoAssignPreviewDto) {
    return this.pickupsService.autoAssignPreview(dto);
  }

  /**
   * POST /api/pickups/auto-assign/commit
   * Atomically persists confirmed auto-dispatch assignments into pickup_tasks & orders.
   */
  @Post('auto-assign/commit')
  @Throttle({ default: { limit: 20, ttl: 60000 } })
  @HttpCode(HttpStatus.CREATED)
  autoAssignCommit(@Body() dto: AutoAssignCommitDto, @CurrentUser() user: JwtPayload) {
    return this.pickupsService.autoAssignCommit(dto, user);
  }

  /**
   * GET /api/pickups
   * Paginated list of PickupTasks with filters and status counts.
   */
  @Get()
  findAll(@Query() query: QueryPickupsDto) {
    return this.pickupsService.findAll(query);
  }

  /**
   * GET /api/pickups/:id
   * Detailed PickupTask with order info, timeline, and past attempt history.
   */
  @Get(':id')
  findOne(@Param('id') id: string) {
    return this.pickupsService.findOne(id);
  }

  /**
   * POST /api/pickups/orders/:orderId/confirm
   * Dispatcher confirms CREATED order -> CONFIRMED and sets pickupDepotId.
   */
  @Post('orders/:orderId/confirm')
  @HttpCode(HttpStatus.OK)
  confirmOrder(
    @Param('orderId') orderId: string,
    @Body() dto: ConfirmOrderDto,
    @CurrentUser() user: JwtPayload,
  ) {
    return this.pickupsService.confirmOrder(orderId, dto, user);
  }

  /**
   * POST /api/pickups/assign
   * Assigns a driver to pick up a CONFIRMED DOOR_PICKUP order.
   */
  @Post('assign')
  @HttpCode(HttpStatus.CREATED)
  assignPickup(@Body() dto: AssignPickupDto, @CurrentUser() user: JwtPayload) {
    return this.pickupsService.assignPickup(dto, user);
  }

  /**
   * PATCH /api/pickups/:id/cancel
   * Cancels an ASSIGNED pickup task and returns Order to CONFIRMED.
   */
  @Patch(':id/cancel')
  cancelPickup(@Param('id') id: string, @Body() dto: CancelPickupDto) {
    return this.pickupsService.cancelPickup(id, dto);
  }
}
