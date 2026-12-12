import { Entity, Column, PrimaryColumn, ManyToOne, JoinColumn, Index } from 'typeorm';
import { User } from './user.entity';
import { CodPayout } from './cod-payout.entity';

export enum ShopDebtEntryType {
  DEBT_ACCRUED = 'DEBT_ACCRUED',
  DEBT_DEDUCTED = 'DEBT_DEDUCTED',
  DEBT_REVERSED = 'DEBT_REVERSED',
  MANUAL_PAYMENT = 'MANUAL_PAYMENT',
}

@Entity('shop_debt_ledgers')
@Index('idx_shop_debt_customer_created', ['customerId', 'createdAt'])
@Index('idx_shop_debt_payout', ['payoutId'])
export class ShopDebtLedger {
  @PrimaryColumn({ type: 'varchar', length: 36 })
  id: string;

  @Column({ name: 'customer_id', type: 'varchar', length: 36 })
  customerId: string;

  @ManyToOne(() => User, { onDelete: 'RESTRICT' })
  @JoinColumn({ name: 'customer_id' })
  customer?: User;

  @Column({ name: 'payout_id', type: 'varchar', length: 36, nullable: true })
  payoutId: string | null;

  @ManyToOne(() => CodPayout, { nullable: true, onDelete: 'SET NULL' })
  @JoinColumn({ name: 'payout_id' })
  payout?: CodPayout | null;

  @Column({ name: 'entry_type', type: 'varchar', length: 30 })
  entryType: ShopDebtEntryType;

  /**
   * Positive amount increases Shop debt owed to SmartExpress; negative amount decreases debt.
   */
  @Column({ name: 'amount', type: 'decimal', precision: 12, scale: 2 })
  amount: number;

  /**
   * Cumulative debt balance owed by Shop right after this entry (always >= 0).
   */
  @Column({ name: 'balance_after', type: 'decimal', precision: 12, scale: 2 })
  balanceAfter: number;

  @Column({ name: 'reference_code', type: 'varchar', length: 100, nullable: true })
  referenceCode: string | null;

  @Column({ name: 'note', type: 'text', nullable: true })
  note: string | null;

  @Column({ name: 'created_by', type: 'varchar', length: 36, nullable: true })
  createdBy: string | null;

  @ManyToOne(() => User, { nullable: true, onDelete: 'SET NULL' })
  @JoinColumn({ name: 'created_by' })
  createdByUser?: User | null;

  @Column({ name: 'created_at', type: 'timestamp', default: () => 'CURRENT_TIMESTAMP' })
  createdAt: Date;
}
