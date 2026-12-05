import { Module } from '@nestjs/common';
import { TypeOrmModule } from '@nestjs/typeorm';
import { Order } from '../entities/order.entity';
import { PickupTask } from '../entities/pickup-task.entity';
import { OrderStatusHistory } from '../entities/order-status-history.entity';
import { Depot } from '../entities/depot.entity';
import { Zone } from '../entities/zone.entity';
import { User } from '../entities/user.entity';
import { HubService } from './hub.service';
import { HubController } from './hub.controller';

@Module({
  imports: [TypeOrmModule.forFeature([Order, PickupTask, OrderStatusHistory, Depot, Zone, User])],
  controllers: [HubController],
  providers: [HubService],
  exports: [HubService],
})
export class HubModule {}
