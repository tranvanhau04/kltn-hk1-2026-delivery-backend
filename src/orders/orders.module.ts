import { Module } from '@nestjs/common';
import { TypeOrmModule } from '@nestjs/typeorm';
import { OrdersController } from './orders.controller';
import { OrdersService } from './orders.service';
import { Order } from '../entities/order.entity';
import { Depot } from '../entities/depot.entity';
import { OrderStatusHistory } from '../entities/order-status-history.entity';
import { Stop } from '../entities/stop.entity';
import { ProofOfDelivery } from '../entities/proof-of-delivery.entity';
import { PickupTask } from '../entities/pickup-task.entity';
import { CodPayoutItem } from '../entities/cod-payout-item.entity';
import { HubTransferItem } from '../entities/hub-transfer-item.entity';
import { GeocodingService } from '../geocoding/geocoding.service';
import { TrackingModule } from '../tracking/tracking.module';

@Module({
  imports: [
    TypeOrmModule.forFeature([
      Order,
      Depot,
      OrderStatusHistory,
      Stop,
      ProofOfDelivery,
      PickupTask,
      CodPayoutItem,
      HubTransferItem,
    ]),
    TrackingModule,
  ],
  controllers: [OrdersController],
  providers: [OrdersService, GeocodingService],
  exports: [OrdersService, GeocodingService],
})
export class OrdersModule {}
