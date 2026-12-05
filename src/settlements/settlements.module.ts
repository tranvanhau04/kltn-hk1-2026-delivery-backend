import { Module } from '@nestjs/common';
import { TypeOrmModule } from '@nestjs/typeorm';
import { Order } from '../entities/order.entity';
import { Shift } from '../entities/shift.entity';
import { OrderStatusHistory } from '../entities/order-status-history.entity';
import { ShopDebtLedger } from '../entities/shop-debt-ledger.entity';
import { CodPayout } from '../entities/cod-payout.entity';
import { CodPayoutItem } from '../entities/cod-payout-item.entity';
import { User } from '../entities/user.entity';
import { S3Module } from '../s3/s3.module';
import { SettlementsController } from './settlements.controller';
import { SettlementsService } from './settlements.service';
import { ShopDebtLedgerService } from './shop-debt-ledger.service';
import { CodPayoutsService } from './cod-payouts.service';

@Module({
  imports: [
    TypeOrmModule.forFeature([
      Order,
      Shift,
      OrderStatusHistory,
      ShopDebtLedger,
      CodPayout,
      CodPayoutItem,
      User,
    ]),
    S3Module,
  ],
  controllers: [SettlementsController],
  providers: [SettlementsService, ShopDebtLedgerService, CodPayoutsService],
  exports: [SettlementsService, ShopDebtLedgerService, CodPayoutsService],
})
export class SettlementsModule {}
