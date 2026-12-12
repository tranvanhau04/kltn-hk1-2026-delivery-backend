import { Module } from '@nestjs/common';
import { TypeOrmModule } from '@nestjs/typeorm';
import { PricingRule } from '../entities/pricing-rule.entity';
import { Depot } from '../entities/depot.entity';
import { GeocodingService } from '../geocoding/geocoding.service';
import { OsrmDistanceStrategy } from '../vrp/strategies/osrm-distance.strategy';
import { PricingController } from './pricing.controller';
import { PricingService } from './pricing.service';

@Module({
  imports: [TypeOrmModule.forFeature([PricingRule, Depot])],
  controllers: [PricingController],
  providers: [PricingService, GeocodingService, OsrmDistanceStrategy],
  exports: [PricingService],
})
export class PricingModule {}
