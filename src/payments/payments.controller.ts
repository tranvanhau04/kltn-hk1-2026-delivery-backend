import {
  Body,
  Controller,
  Get,
  Headers,
  HttpCode,
  HttpStatus,
  Param,
  Post,
  Query,
  Req,
} from '@nestjs/common';
import { Throttle } from '@nestjs/throttler';
import type { Request } from 'express';
import { Public } from '../auth/decorators/public.decorator';
import { Roles } from '../auth/decorators/roles.decorator';
import { CurrentUser } from '../auth/decorators/current-user.decorator';
import { UserRole } from '../entities/user.entity';
import type { JwtPayload } from '../auth/interfaces/jwt-payload.interface';
import { BankTransactionStatus } from '../entities/bank-transaction.entity';
import { PaymentsService } from './payments.service';
import { SePayWebhookDto, SimulateBankTransferDto } from './dto/sepay-webhook.dto';

@Controller('payments')
export class PaymentsController {
  constructor(private readonly paymentsService: PaymentsService) {}

  /**
   * POST /api/payments/webhook/sepay
   * Public endpoint receiving SePay bank transfer notifications.
   * Strictly authenticated via `Authorization: Apikey <SEPAY_WEBHOOK_SECRET>`
   * or `x-sepay-signature` HMAC-SHA256 header.
   */
  @Public()
  @Post('webhook/sepay')
  @Throttle({ default: { limit: 60, ttl: 60000 } })
  @HttpCode(HttpStatus.OK)
  handleSePayWebhook(
    @Body() dto: SePayWebhookDto,
    @Headers('authorization') authorizationHeader: string | undefined,
    @Headers('x-sepay-signature') signatureHeader: string | undefined,
    @Req() req: Request & { rawBody?: Buffer },
  ) {
    const rawBodyString = req.rawBody ? req.rawBody.toString('utf8') : JSON.stringify(dto);
    return this.paymentsService.handleSePayWebhook({
      dto,
      authorizationHeader,
      signatureHeader,
      rawBodyString,
    });
  }

  /**
   * GET /api/payments/payouts/:id/vietqr
   * Returns VietQR QuickLink URL & standardized transfer memo for a COD payout.
   */
  @Get('payouts/:id/vietqr')
  @Roles(UserRole.ADMIN)
  getPayoutVietQr(@Param('id') payoutId: string) {
    return this.paymentsService.getPayoutVietQr(payoutId);
  }

  /**
   * GET /api/payments/bank-transactions
   * Lists recorded bank webhook transactions for reconciliation & audit.
   */
  @Get('bank-transactions')
  @Roles(UserRole.ADMIN)
  listBankTransactions(
    @Query('status') status?: BankTransactionStatus,
    @Query('limit') limit?: string,
  ) {
    return this.paymentsService.listBankTransactions(status, limit ? Number(limit) : 50);
  }

  /**
   * POST /api/payments/simulator/trigger
   * Demo-only Mock Simulator (hard-blocked when NODE_ENV === 'production' or ENABLE_BANK_SIMULATOR !== 'true').
   */
  @Post('simulator/trigger')
  @Roles(UserRole.ADMIN)
  @HttpCode(HttpStatus.OK)
  simulateTransfer(@Body() dto: SimulateBankTransferDto, @CurrentUser() user: JwtPayload) {
    return this.paymentsService.simulatePayoutTransfer(dto, user);
  }
}
