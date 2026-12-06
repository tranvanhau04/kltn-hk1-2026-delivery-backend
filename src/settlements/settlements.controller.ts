import {
  Body,
  Controller,
  Get,
  HttpCode,
  HttpStatus,
  Inject,
  Optional,
  Param,
  Patch,
  Post,
  Query,
} from '@nestjs/common';
import { CACHE_MANAGER } from '@nestjs/cache-manager';
import type { Cache } from 'cache-manager';
import { Roles } from '../auth/decorators/roles.decorator';
import { CurrentUser } from '../auth/decorators/current-user.decorator';
import type { JwtPayload } from '../auth/interfaces/jwt-payload.interface';
import { UserRole } from '../entities/user.entity';
import { SettlementsService } from './settlements.service';
import { ShopDebtLedgerService } from './shop-debt-ledger.service';
import { CodPayoutsService } from './cod-payouts.service';
import { QueryShortfallsDto } from './dto/query-shortfalls.dto';
import { ResolveShortfallDto } from './dto/resolve-shortfall.dto';
import { QueryDebtsOverviewDto } from './dto/query-debts-overview.dto';
import { QueryShopDebtLedgerDto } from './dto/query-shop-debt-ledger.dto';
import { RecordDebtPaymentDto } from './dto/record-debt-payment.dto';
import { CreatePayoutDto } from './dto/create-payout.dto';
import { QueryPayoutsDto } from './dto/query-payouts.dto';
import { MarkPayoutPaidDto } from './dto/mark-payout-paid.dto';
import { FinalizeOffsetPayoutDto } from './dto/finalize-offset-payout.dto';
import { CancelPayoutDto } from './dto/cancel-payout.dto';

@Controller('settlements')
@Roles(UserRole.ADMIN)
export class SettlementsController {
  constructor(
    private readonly settlementsService: SettlementsService,
    private readonly shopDebtLedgerService: ShopDebtLedgerService,
    private readonly codPayoutsService: CodPayoutsService,
    @Optional()
    @Inject(CACHE_MANAGER)
    private readonly cacheManager?: Cache,
  ) {}

  private async invalidateDashboardCache(): Promise<void> {
    if (this.cacheManager) {
      await this.cacheManager.del('dashboard_stats').catch(() => undefined);
    }
  }

  /**
   * GET /api/settlements/summary
   * ADMIN only — authoritative SQL aggregate KPIs for /dashboard/finance.
   */
  @Get('summary')
  @Roles(UserRole.ADMIN)
  async getFinanceSummary() {
    return this.settlementsService.getFinanceSummary();
  }

  /**
   * GET /api/settlements/debts/overview
   * ADMIN only — paginated cross-shop debt summary & totals (no 100-shop truncation).
   */
  @Get('debts/overview')
  @Roles(UserRole.ADMIN)
  async getDebtsOverview(@Query() query: QueryDebtsOverviewDto) {
    return this.settlementsService.getDebtsOverview(query);
  }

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

  /**
   * GET /api/settlements/shops/:customerId/debt-ledger
   * ADMIN (any customer) or CUSTOMER (own ledger only — anti-IDOR enforced in service).
   */
  @Get('shops/:customerId/debt-ledger')
  @Roles(UserRole.ADMIN, UserRole.CUSTOMER)
  async getShopDebtLedger(
    @Param('customerId') customerId: string,
    @Query() query: QueryShopDebtLedgerDto,
    @CurrentUser() user: JwtPayload,
  ) {
    return this.shopDebtLedgerService.getShopDebtLedger(customerId, query, user);
  }

  /**
   * POST /api/settlements/shops/:customerId/record-debt-payment
   * ADMIN only — append-only MANUAL_PAYMENT reducing Shop debt balance (>= 0).
   */
  @Post('shops/:customerId/record-debt-payment')
  @HttpCode(HttpStatus.OK)
  @Roles(UserRole.ADMIN)
  async recordDebtPayment(
    @Param('customerId') customerId: string,
    @Body() dto: RecordDebtPaymentDto,
    @CurrentUser() user: JwtPayload,
  ) {
    const result = await this.shopDebtLedgerService.recordManualDebtPayment(customerId, dto, user);
    await this.invalidateDashboardCache();
    return result;
  }

  // ─── Phase 5.4: COD Payout & Settlement Finalization ─────────────────────────

  /**
   * GET /api/settlements/shops/:customerId/eligible-orders
   * ADMIN (any Shop) or CUSTOMER (own Shop only) — preview eligible COD orders & net payout estimate.
   */
  @Get('shops/:customerId/eligible-orders')
  @Roles(UserRole.ADMIN, UserRole.CUSTOMER)
  async getEligibleOrdersPreview(
    @Param('customerId') customerId: string,
    @CurrentUser() user: JwtPayload,
  ) {
    return this.codPayoutsService.getEligibleOrdersPreview(customerId, user);
  }

  /**
   * POST /api/settlements/payouts
   * ADMIN only — create a DRAFT COD payout locking eligible orders into PAYOUT_PROCESSING.
   */
  @Post('payouts')
  @HttpCode(HttpStatus.CREATED)
  @Roles(UserRole.ADMIN)
  async createPayout(@Body() dto: CreatePayoutDto, @CurrentUser() user: JwtPayload) {
    const result = await this.codPayoutsService.createPayout(dto, user);
    await this.invalidateDashboardCache();
    return result;
  }

  /**
   * GET /api/settlements/payouts
   * ADMIN only — paginated list of all COD payouts across Shops.
   */
  @Get('payouts')
  @Roles(UserRole.ADMIN)
  async listPayouts(@Query() query: QueryPayoutsDto) {
    return this.codPayoutsService.listPayouts(query);
  }

  /**
   * GET /api/settlements/shops/:customerId/payouts
   * ADMIN (any Shop) or CUSTOMER (own Shop only) — paginated payout history for a Shop.
   */
  @Get('shops/:customerId/payouts')
  @Roles(UserRole.ADMIN, UserRole.CUSTOMER)
  async listShopPayouts(
    @Param('customerId') customerId: string,
    @Query() query: QueryPayoutsDto,
    @CurrentUser() user: JwtPayload,
  ) {
    return this.codPayoutsService.listPayouts(query, customerId, user);
  }

  /**
   * GET /api/settlements/payouts/:id
   * ADMIN or owning CUSTOMER — full payout detail with items and linked Shop Debt Ledger entries.
   */
  @Get('payouts/:id')
  @Roles(UserRole.ADMIN, UserRole.CUSTOMER)
  async getPayoutDetail(@Param('id') payoutId: string, @CurrentUser() user: JwtPayload) {
    return this.codPayoutsService.getPayoutDetail(payoutId, user);
  }

  /**
   * PATCH /api/settlements/payouts/:id/confirm
   * ADMIN only — transition DRAFT -> CONFIRMED.
   */
  @Patch('payouts/:id/confirm')
  @Roles(UserRole.ADMIN)
  async confirmPayout(@Param('id') payoutId: string, @CurrentUser() user: JwtPayload) {
    const result = await this.codPayoutsService.confirmPayout(payoutId, user);
    await this.invalidateDashboardCache();
    return result;
  }

  /**
   * PATCH /api/settlements/payouts/:id/mark-paid
   * ADMIN only — finalize CONFIRMED -> PAID (netPayoutAmount > 0, requires paymentReference).
   */
  @Patch('payouts/:id/mark-paid')
  @Roles(UserRole.ADMIN)
  async markPayoutPaid(
    @Param('id') payoutId: string,
    @Body() dto: MarkPayoutPaidDto,
    @CurrentUser() user: JwtPayload,
  ) {
    const result = await this.codPayoutsService.markPayoutPaid(payoutId, dto, user);
    await this.invalidateDashboardCache();
    return result;
  }

  /**
   * PATCH /api/settlements/payouts/:id/finalize-offset
   * ADMIN only — finalize CONFIRMED -> SETTLED_DEBT_OFFSET | DEBT_CARRIED_FORWARD (netPayoutAmount === 0).
   */
  @Patch('payouts/:id/finalize-offset')
  @Roles(UserRole.ADMIN)
  async finalizeOffsetPayout(
    @Param('id') payoutId: string,
    @Body() dto: FinalizeOffsetPayoutDto,
    @CurrentUser() user: JwtPayload,
  ) {
    const result = await this.codPayoutsService.finalizeOffsetPayout(payoutId, dto, user);
    await this.invalidateDashboardCache();
    return result;
  }

  /**
   * PATCH /api/settlements/payouts/:id/cancel
   * ADMIN only — cancel DRAFT/CONFIRMED payout, preserve history, and restore orders.
   */
  @Patch('payouts/:id/cancel')
  @Roles(UserRole.ADMIN)
  async cancelPayout(
    @Param('id') payoutId: string,
    @Body() dto: CancelPayoutDto,
    @CurrentUser() user: JwtPayload,
  ) {
    const result = await this.codPayoutsService.cancelPayout(payoutId, dto, user);
    await this.invalidateDashboardCache();
    return result;
  }
}
