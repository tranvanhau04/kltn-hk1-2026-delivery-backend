import { Entity, Column, PrimaryColumn, ManyToOne, OneToMany, JoinColumn, Index } from 'typeorm';
import { User } from './user.entity';
import { CodPayoutItem } from './cod-payout-item.entity';

export enum CodPayoutStatus {
  DRAFT = 'DRAFT',
  CONFIRMED = 'CONFIRMED',
  PAID = 'PAID',
  SETTLED_DEBT_OFFSET = 'SETTLED_DEBT_OFFSET',
  DEBT_CARRIED_FORWARD = 'DEBT_CARRIED_FORWARD',
  CANCELLED = 'CANCELLED',
}

@Entity('cod_payouts')
@Index('idx_cod_payouts_customer_status', ['customerId', 'status'])
@Index('idx_cod_payouts_created_at', ['createdAt'])
export class CodPayout {
  @PrimaryColumn({ type: 'varchar', length: 36 })
  id: string;

  @Index('uq_cod_payouts_code', { unique: true })
  @Column({ name: 'code', type: 'varchar', length: 50, unique: true })
  code: string;

  @Column({ name: 'customer_id', type: 'varchar', length: 36 })
  customerId: string;

  @ManyToOne(() => User, { onDelete: 'RESTRICT' })
  @JoinColumn({ name: 'customer_id' })
  customer?: User;

  /**
   * Partial-unique enforcement column: equals customerId while status IN ('DRAFT', 'CONFIRMED');
   * NULL on terminal states so at most 1 open payout exists per Shop at any time (prevents double debt deduction).
   */
  @Index('uq_cod_payouts_active_customer', { unique: true })
  @Column({ name: 'active_customer_id', type: 'varchar', length: 36, nullable: true })
  activeCustomerId: string | null;

  @Column({ name: 'status', type: 'varchar', length: 30, default: CodPayoutStatus.DRAFT })
  status: CodPayoutStatus;

  @Column({ name: 'total_orders', type: 'int', default: 0 })
  totalOrders: number;

  @Column({ name: 'total_cod_collected', type: 'decimal', precision: 12, scale: 2, default: 0 })
  totalCodCollected: number;

  @Column({ name: 'total_shipping_fee', type: 'decimal', precision: 12, scale: 2, default: 0 })
  totalShippingFee: number;

  @Column({ name: 'total_return_fee', type: 'decimal', precision: 12, scale: 2, default: 0 })
  totalReturnFee: number;

  @Column({ name: 'gross_period_net', type: 'decimal', precision: 12, scale: 2, default: 0 })
  grossPeriodNet: number;

  @Column({
    name: 'previous_debt_brought_forward',
    type: 'decimal',
    precision: 12,
    scale: 2,
    default: 0,
  })
  previousDebtBroughtForward: number;

  @Column({ name: 'debt_deducted_amount', type: 'decimal', precision: 12, scale: 2, default: 0 })
  debtDeductedAmount: number;

  @Column({
    name: 'new_debt_carried_forward',
    type: 'decimal',
    precision: 12,
    scale: 2,
    default: 0,
  })
  newDebtCarriedForward: number;

  @Column({ name: 'net_payout_amount', type: 'decimal', precision: 12, scale: 2, default: 0 })
  netPayoutAmount: number;

  @Column({ name: 'bank_name', type: 'varchar', length: 100, nullable: true })
  bankName: string | null;

  @Column({ name: 'bank_account_no', type: 'varchar', length: 50, nullable: true })
  bankAccountNo: string | null;

  @Column({ name: 'bank_account_holder', type: 'varchar', length: 100, nullable: true })
  bankAccountHolder: string | null;

  @Column({ name: 'payment_reference', type: 'varchar', length: 100, nullable: true })
  paymentReference: string | null;

  @Column({ name: 'cancelled_reason', type: 'text', nullable: true })
  cancelledReason: string | null;

  @Column({ name: 'created_by', type: 'varchar', length: 36, nullable: true })
  createdBy: string | null;

  @ManyToOne(() => User, { nullable: true, onDelete: 'SET NULL' })
  @JoinColumn({ name: 'created_by' })
  createdByUser?: User | null;

  @Column({ name: 'confirmed_by', type: 'varchar', length: 36, nullable: true })
  confirmedBy: string | null;

  @ManyToOne(() => User, { nullable: true, onDelete: 'SET NULL' })
  @JoinColumn({ name: 'confirmed_by' })
  confirmedByUser?: User | null;

  @Column({ name: 'confirmed_at', type: 'timestamp', nullable: true })
  confirmedAt: Date | null;

  @Column({ name: 'paid_at', type: 'timestamp', nullable: true })
  paidAt: Date | null;

  @Column({ name: 'created_at', type: 'timestamp', default: () => 'CURRENT_TIMESTAMP' })
  createdAt: Date;

  @Column({ name: 'updated_at', type: 'timestamp', default: () => 'CURRENT_TIMESTAMP' })
  updatedAt: Date;

  @OneToMany(() => CodPayoutItem, (item) => item.payout)
  items?: CodPayoutItem[];
}
