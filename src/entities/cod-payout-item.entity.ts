import { Entity, Column, PrimaryColumn, ManyToOne, JoinColumn, Index } from 'typeorm';
import { CodPayout } from './cod-payout.entity';
import { Order } from './order.entity';

@Entity('cod_payout_items')
@Index('idx_payout_items_payout', ['payoutId'])
@Index('idx_payout_items_order', ['orderId'])
export class CodPayoutItem {
  @PrimaryColumn({ type: 'varchar', length: 36 })
  id: string;

  @Column({ name: 'payout_id', type: 'varchar', length: 36 })
  payoutId: string;

  @ManyToOne(() => CodPayout, (payout) => payout.items, { onDelete: 'CASCADE' })
  @JoinColumn({ name: 'payout_id' })
  payout?: CodPayout;

  @Column({ name: 'order_id', type: 'varchar', length: 36 })
  orderId: string;

  @ManyToOne(() => Order, { onDelete: 'RESTRICT' })
  @JoinColumn({ name: 'order_id' })
  order?: Order;

  /**
   * Partial-unique enforcement column: equals orderId when parent payout is active/settled;
   * set to NULL when parent payout is CANCELLED so the order can enter a new payout while keeping audit history.
   */
  @Index('uq_payout_items_active_order', { unique: true })
  @Column({ name: 'active_order_id', type: 'varchar', length: 36, nullable: true })
  activeOrderId: string | null;

  @Column({ name: 'order_status_snapshot', type: 'varchar', length: 30 })
  orderStatusSnapshot: string;

  @Column({ name: 'cod_amount_snapshot', type: 'decimal', precision: 12, scale: 2, default: 0 })
  codAmountSnapshot: number;

  @Column({ name: 'settled_shop_cod_amount', type: 'decimal', precision: 12, scale: 2, default: 0 })
  settledShopCodAmount: number;

  @Column({ name: 'shipping_fee_deducted', type: 'decimal', precision: 12, scale: 2, default: 0 })
  shippingFeeDeducted: number;

  @Column({ name: 'return_fee_deducted', type: 'decimal', precision: 12, scale: 2, default: 0 })
  returnFeeDeducted: number;

  @Column({ name: 'net_item_amount', type: 'decimal', precision: 12, scale: 2, default: 0 })
  netItemAmount: number;

  @Column({ name: 'created_at', type: 'timestamp', default: () => 'CURRENT_TIMESTAMP' })
  createdAt: Date;
}
