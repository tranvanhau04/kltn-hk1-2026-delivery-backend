import { Module } from '@nestjs/common';
import { TypeOrmModule } from '@nestjs/typeorm';
import { BankTransaction } from '../entities/bank-transaction.entity';
import { CodPayout } from '../entities/cod-payout.entity';
import { SettlementsModule } from '../settlements/settlements.module';
import { TrackingModule } from '../tracking/tracking.module';
import { PaymentsController } from './payments.controller';
import { PaymentsService } from './payments.service';

@Module({
  imports: [
    TypeOrmModule.forFeature([BankTransaction, CodPayout]),
    SettlementsModule,
    TrackingModule,
  ],
  controllers: [PaymentsController],
  providers: [PaymentsService],
  exports: [PaymentsService],
})
export class PaymentsModule {}
