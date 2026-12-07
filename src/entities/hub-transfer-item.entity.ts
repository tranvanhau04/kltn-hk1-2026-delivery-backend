import { Entity, Column, PrimaryColumn, ManyToOne, JoinColumn, Index } from 'typeorm';
import { HubTransfer } from './hub-transfer.entity';
import { Order } from './order.entity';

@Entity('hub_transfer_items')
@Index('idx_hub_transfer_items_transfer', ['transferId'])
@Index('idx_hub_transfer_items_order', ['orderId'])
@Index('uq_hub_transfer_items_active_order', ['activeOrderId'], { unique: true })
export class HubTransferItem {
  @PrimaryColumn({ type: 'varchar', length: 36 })
  id: string;

  @Column({ name: 'transfer_id', type: 'varchar', length: 36 })
  transferId: string;

  @ManyToOne(() => HubTransfer, (transfer) => transfer.items, { onDelete: 'CASCADE' })
  @JoinColumn({ name: 'transfer_id' })
  transfer?: HubTransfer;

  @Column({ name: 'order_id', type: 'varchar', length: 36 })
  orderId: string;

  @ManyToOne(() => Order, { onDelete: 'CASCADE' })
  @JoinColumn({ name: 'order_id' })
  order?: Order;

  /**
   * Populated with orderId while transfer is CREATED or IN_TRANSIT; cleared to NULL upon ARRIVED / CANCELLED.
   * MySQL UNIQUE index allows multiple NULLs, strictly preventing an order from belonging to 2 active transfers.
   */
  @Column({ name: 'active_order_id', type: 'varchar', length: 36, nullable: true })
  activeOrderId: string | null;

  @Column({ name: 'created_at', type: 'timestamp', default: () => 'CURRENT_TIMESTAMP' })
  createdAt: Date;
}
