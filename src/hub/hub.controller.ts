import { Body, Controller, Get, HttpCode, HttpStatus, Param, Post, Query } from '@nestjs/common';
import { Roles } from '../auth/decorators/roles.decorator';
import { CurrentUser } from '../auth/decorators/current-user.decorator';
import { UserRole } from '../entities/user.entity';
import type { JwtPayload } from '../auth/interfaces/jwt-payload.interface';
import { HubService } from './hub.service';
import { QueryHubPendingDto } from './dto/query-hub-pending.dto';
import { ScanInboundDto } from './dto/scan-inbound.dto';
import { SortReadyDto } from './dto/sort-ready.dto';

@Controller('hub')
@Roles(UserRole.ADMIN, UserRole.DISPATCHER)
export class HubController {
  constructor(private readonly hubService: HubService) {}

  /**
   * GET /api/hub/pending-inbound
   * Lists HANDOVER_PENDING pickup tasks, DROP_OFF_AT_HUB confirmed orders, and AT_HUB sorting orders.
   */
  @Get('pending-inbound')
  getPendingInbound(@Query() query: QueryHubPendingDto) {
    return this.hubService.getPendingInbound(query);
  }

  /**
   * GET /api/hub/lookup/:orderCode
   * Fast lookup of a waybill for Hub inbound scan or VRP sorting.
   */
  @Get('lookup/:orderCode')
  lookupOrder(@Param('orderCode') orderCode: string) {
    return this.hubService.lookupOrderByCode(orderCode);
  }

  /**
   * POST /api/hub/scan-inbound
   * Confirms Hub receipt of a parcel: PickupTask -> COMPLETED & Order -> AT_HUB.
   */
  @Post('scan-inbound')
  @HttpCode(HttpStatus.OK)
  scanInbound(@Body() dto: ScanInboundDto, @CurrentUser() user: JwtPayload) {
    return this.hubService.scanInbound(dto, user);
  }

  /**
   * POST /api/hub/sort-ready
   * Classifies AT_HUB order to Delivery Hub (+ optional Zone) and sets status = NEW (VRP pool).
   */
  @Post('sort-ready')
  @HttpCode(HttpStatus.OK)
  sortReady(@Body() dto: SortReadyDto, @CurrentUser() user: JwtPayload) {
    return this.hubService.sortReady(dto, user);
  }
}
