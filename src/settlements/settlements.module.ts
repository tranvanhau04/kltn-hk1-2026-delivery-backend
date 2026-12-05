import { Module } from '@nestjs/common';
import { TypeOrmModule } from '@nestjs/typeorm';
import { Order } from '../entities/order.entity';
import { Shift } from '../entities/shift.entity';
import { OrderStatusHistory } from '../entities/order-status-history.entity';
import { S3Module } from '../s3/s3.module';
import { SettlementsController } from './settlements.controller';
import { SettlementsService } from './settlements.service';

@Module({
  imports: [TypeOrmModule.forFeature([Order, Shift, OrderStatusHistory]), S3Module],
  controllers: [SettlementsController],
  providers: [SettlementsService],
  exports: [SettlementsService],
})
export class SettlementsModule {}
