import { Body, Controller, Get, HttpCode, HttpStatus, Param, Post, Query } from '@nestjs/common';
import { Roles } from '../auth/decorators/roles.decorator';
import { CurrentUser } from '../auth/decorators/current-user.decorator';
import type { JwtPayload } from '../auth/interfaces/jwt-payload.interface';
import { UserRole } from '../entities/user.entity';
import { SettlementsService } from './settlements.service';
import { QueryShortfallsDto } from './dto/query-shortfalls.dto';
import { ResolveShortfallDto } from './dto/resolve-shortfall.dto';

@Controller('settlements')
@Roles(UserRole.ADMIN)
export class SettlementsController {
  constructor(private readonly settlementsService: SettlementsService) {}

  /**
   * GET /api/settlements/shortfalls
   * ADMIN only — list pending/resolved COD shortfall orders.
   */
  @Get('shortfalls')
  @Roles(UserRole.ADMIN)
  async listShortfalls(@Query() query: QueryShortfallsDto) {
    return this.settlementsService.listShortfalls(query);
  }

  /**
   * GET /api/settlements/shortfalls/:orderId
   * ADMIN only — detailed shortfall view with POD, Shift, classification & preview.
   */
  @Get('shortfalls/:orderId')
  @Roles(UserRole.ADMIN)
  async getShortfallDetail(@Param('orderId') orderId: string) {
    return this.settlementsService.getShortfallDetail(orderId);
  }

  /**
   * POST /api/settlements/orders/:id/resolve-shortfall
   * ADMIN only — resolve POD or Shift shortfall via DRIVER_DEBT_CONFIRMED or ADJUST_SHOP_COD.
   */
  @Post('orders/:id/resolve-shortfall')
  @HttpCode(HttpStatus.OK)
  @Roles(UserRole.ADMIN)
  async resolveShortfall(
    @Param('id') orderId: string,
    @Body() dto: ResolveShortfallDto,
    @CurrentUser() user: JwtPayload,
  ) {
    return this.settlementsService.resolveShortfall(orderId, dto, user);
  }
}
