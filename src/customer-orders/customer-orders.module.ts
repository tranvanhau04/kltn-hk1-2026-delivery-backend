import { Module } from '@nestjs/common';
import { TypeOrmModule } from '@nestjs/typeorm';
import { Order } from '../entities/order.entity';
import { OrderStatusHistory } from '../entities/order-status-history.entity';
import { CustomerAddress } from '../entities/customer-address.entity';
import { Stop } from '../entities/stop.entity';
import { ProofOfDelivery } from '../entities/proof-of-delivery.entity';
import { PricingModule } from '../pricing/pricing.module';
import { S3Module } from '../s3/s3.module';
import { GeocodingService } from '../geocoding/geocoding.service';
import { CustomerOrdersController } from './customer-orders.controller';
import { CustomerOrdersService } from './customer-orders.service';

@Module({
  imports: [
    TypeOrmModule.forFeature([Order, OrderStatusHistory, CustomerAddress, Stop, ProofOfDelivery]),
    PricingModule,
    S3Module,
  ],
  controllers: [CustomerOrdersController],
  providers: [CustomerOrdersService, GeocodingService],
  exports: [CustomerOrdersService],
})
export class CustomerOrdersModule {}
