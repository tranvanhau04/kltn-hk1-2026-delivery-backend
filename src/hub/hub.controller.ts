import { Body, Controller, Get, HttpCode, HttpStatus, Param, Post, Query } from '@nestjs/common';
import { Roles } from '../auth/decorators/roles.decorator';
import { CurrentUser } from '../auth/decorators/current-user.decorator';
import { UserRole } from '../entities/user.entity';
import type { JwtPayload } from '../auth/interfaces/jwt-payload.interface';
import { HubService } from './hub.service';
import { QueryHubPendingDto } from './dto/query-hub-pending.dto';
import { ScanInboundDto } from './dto/scan-inbound.dto';
import { SortReadyDto } from './dto/sort-ready.dto';
import { assertOrderHubAccess, resolveEffectiveDepotId } from '../common/utils/hub-scope.util';

@Controller('hub')
@Roles(UserRole.ADMIN, UserRole.DISPATCHER)
export class HubController {
  constructor(private readonly hubService: HubService) {}

  /**
   * GET /api/hub/pending-inbound
   * Lists HANDOVER_PENDING pickup tasks, DROP_OFF_AT_HUB confirmed orders, and AT_HUB sorting orders.
   */
  @Get('pending-inbound')
  getPendingInbound(@Query() query: QueryHubPendingDto, @CurrentUser() user: JwtPayload) {
    const hubId = resolveEffectiveDepotId(user, query.hubId);
    return this.hubService.getPendingInbound({ ...query, hubId });
  }

  /**
   * GET /api/hub/lookup/:orderCode
   * Fast lookup of a waybill for Hub inbound scan or VRP sorting.
   */
  @Get('lookup/:orderCode')
  async lookupOrder(@Param('orderCode') orderCode: string, @CurrentUser() user: JwtPayload) {
    const result = (await this.hubService.lookupOrderByCode(orderCode)) as {
      order?: {
        currentDepotId?: string | null;
        depotId?: string | null;
        pickupDepotId?: string | null;
      };
    };
    if (result?.order) {
      assertOrderHubAccess(user, result.order, 'READ');
    }
    return result;
  }

  /**
   * POST /api/hub/scan-inbound
   * Confirms Hub receipt of a parcel: PickupTask -> COMPLETED & Order -> AT_HUB.
   */
  @Post('scan-inbound')
  @HttpCode(HttpStatus.OK)
  scanInbound(@Body() dto: ScanInboundDto, @CurrentUser() user: JwtPayload) {
    const hubId = resolveEffectiveDepotId(user, dto.hubId) ?? dto.hubId;
    return this.hubService.scanInbound({ ...dto, hubId }, user);
  }

  /**
   * POST /api/hub/sort-ready
   * Classifies AT_HUB order to Delivery Hub (+ optional Zone) and sets status = NEW (VRP pool).
   */
  @Post('sort-ready')
  @HttpCode(HttpStatus.OK)
  async sortReady(@Body() dto: SortReadyDto, @CurrentUser() user: JwtPayload) {
    // Verify caller has access to the order's current physical Hub before sorting
    resolveEffectiveDepotId(user);
    return this.hubService.sortReady(dto, user);
  }
}
