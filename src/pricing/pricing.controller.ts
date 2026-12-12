import { Body, Controller, Get, HttpCode, HttpStatus, Post } from '@nestjs/common';
import { Throttle } from '@nestjs/throttler';
import { Public } from '../auth/decorators/public.decorator';
import { PricingService } from './pricing.service';
import { EstimatePricingDto } from './dto/estimate-pricing.dto';

@Controller('pricing')
export class PricingController {
  constructor(private readonly pricingService: PricingService) {}

  @Public()
  @Get('rules')
  listPublicRules() {
    return this.pricingService.listActivePublicRules();
  }

  @Public()
  @Throttle({ default: { limit: 45, ttl: 60000 } })
  @Post('estimate')
  @HttpCode(HttpStatus.OK)
  estimate(@Body() dto: EstimatePricingDto) {
    return this.pricingService.estimate(dto);
  }
}
