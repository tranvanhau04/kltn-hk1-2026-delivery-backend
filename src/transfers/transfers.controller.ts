import { Body, Controller, Get, HttpCode, HttpStatus, Param, Post, Query } from '@nestjs/common';
import { Throttle } from '@nestjs/throttler';
import { Roles } from '../auth/decorators/roles.decorator';
import { CurrentUser } from '../auth/decorators/current-user.decorator';
import { UserRole } from '../entities/user.entity';
import type { JwtPayload } from '../auth/interfaces/jwt-payload.interface';
import { TransfersService } from './transfers.service';
import { CreateTransferDto } from './dto/create-transfer.dto';
import { QueryTransfersDto } from './dto/query-transfers.dto';
import { TransferActionDto } from './dto/transfer-action.dto';

@Controller('transfers')
@Roles(UserRole.ADMIN, UserRole.DISPATCHER)
export class TransfersController {
  constructor(private readonly transfersService: TransfersService) {}

  /**
   * GET /api/transfers/pending-groups
   * Groups READY_FOR_TRANSFER / inter-hub RETURNING orders by (fromDepot -> toDepot).
   */
  @Get('pending-groups')
  getPendingGroups(
    @Query('fromDepotId') fromDepotId?: string,
    @Query('toDepotId') toDepotId?: string,
  ) {
    return this.transfersService.getPendingGroups(fromDepotId, toDepotId);
  }

  /**
   * GET /api/transfers
   * List hub transfers with filters and status counts.
   */
  @Get()
  findAll(@Query() query: QueryTransfersDto) {
    return this.transfersService.findAll(query);
  }

  /**
   * GET /api/transfers/:id
   * Detailed hub transfer manifest including orders.
   */
  @Get(':id')
  findOne(@Param('id') id: string) {
    return this.transfersService.findOne(id);
  }

  /**
   * POST /api/transfers
   * Create a new CREATED hub transfer manifest.
   */
  @Post()
  @Throttle({ default: { limit: 20, ttl: 60000 } })
  @HttpCode(HttpStatus.CREATED)
  create(@Body() dto: CreateTransferDto, @CurrentUser() user: JwtPayload) {
    return this.transfersService.create(dto, user);
  }

  /**
   * POST /api/transfers/:id/dispatch
   * Depart hub transfer: CREATED -> IN_TRANSIT (orders -> IN_TRANSFER).
   */
  @Post(':id/dispatch')
  @HttpCode(HttpStatus.OK)
  dispatch(@Param('id') id: string, @Body() dto: TransferActionDto) {
    return this.transfersService.dispatch(id, dto);
  }

  /**
   * POST /api/transfers/:id/arrive
   * Confirm arrival at destination Hub: IN_TRANSIT -> ARRIVED (orders -> AT_HUB at toDepotId).
   */
  @Post(':id/arrive')
  @HttpCode(HttpStatus.OK)
  arrive(@Param('id') id: string, @Body() dto: TransferActionDto) {
    return this.transfersService.arrive(id, dto);
  }

  /**
   * POST /api/transfers/:id/cancel
   * Cancel CREATED hub transfer and return orders to pending pool.
   */
  @Post(':id/cancel')
  @HttpCode(HttpStatus.OK)
  cancel(@Param('id') id: string, @Body() dto: TransferActionDto) {
    return this.transfersService.cancel(id, dto);
  }
}
