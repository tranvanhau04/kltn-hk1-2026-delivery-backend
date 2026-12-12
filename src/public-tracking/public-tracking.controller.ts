import { Controller, Get, Param } from '@nestjs/common';
import { Throttle } from '@nestjs/throttler';
import { Public } from '../auth/decorators/public.decorator';
import { PublicTrackingService } from './public-tracking.service';

@Controller('tracking/public')
export class PublicTrackingController {
  constructor(private readonly publicTrackingService: PublicTrackingService) {}

  /**
   * GET /api/tracking/public/:orderCode
   * Public read-only shipment tracking endpoint (no JWT required, strict PII masking).
   */
  @Public()
  @Throttle({ default: { limit: 45, ttl: 60000 } })
  @Get(':orderCode')
  trackByOrderCode(@Param('orderCode') orderCode: string) {
    return this.publicTrackingService.trackByOrderCode(orderCode);
  }
}
