import { Module } from '@nestjs/common';
import { TypeOrmModule } from '@nestjs/typeorm';
import { PickupTask } from '../entities/pickup-task.entity';
import { Order } from '../entities/order.entity';
import { OrderStatusHistory } from '../entities/order-status-history.entity';
import { Driver } from '../entities/driver.entity';
import { Depot } from '../entities/depot.entity';
import { User } from '../entities/user.entity';
import { Zone } from '../entities/zone.entity';
import { ZoneDriver } from '../entities/zone-driver.entity';
import { S3Module } from '../s3/s3.module';
import { VrpModule } from '../vrp/vrp.module';
import { PickupsService } from './pickups.service';
import { PickupsController } from './pickups.controller';
import { DriverPickupsController } from './driver-pickups.controller';

@Module({
  imports: [
    TypeOrmModule.forFeature([
      PickupTask,
      Order,
      OrderStatusHistory,
      Driver,
      Depot,
      User,
      Zone,
      ZoneDriver,
    ]),
    S3Module,
    VrpModule,
  ],
  controllers: [PickupsController, DriverPickupsController],
  providers: [PickupsService],
  exports: [PickupsService],
})
export class PickupsModule {}
