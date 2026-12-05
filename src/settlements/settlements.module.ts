import { Module } from '@nestjs/common';
import { TypeOrmModule } from '@nestjs/typeorm';
import { Order } from '../entities/order.entity';
import { Shift } from '../entities/shift.entity';
import { OrderStatusHistory } from '../entities/order-status-history.entity';
import { ShopDebtLedger } from '../entities/shop-debt-ledger.entity';
import { User } from '../entities/user.entity';
import { S3Module } from '../s3/s3.module';
import { SettlementsController } from './settlements.controller';
import { SettlementsService } from './settlements.service';
import { ShopDebtLedgerService } from './shop-debt-ledger.service';

@Module({
  imports: [
    TypeOrmModule.forFeature([Order, Shift, OrderStatusHistory, ShopDebtLedger, User]),
    S3Module,
  ],
  controllers: [SettlementsController],
  providers: [SettlementsService, ShopDebtLedgerService],
  exports: [SettlementsService, ShopDebtLedgerService],
})
export class SettlementsModule {}
