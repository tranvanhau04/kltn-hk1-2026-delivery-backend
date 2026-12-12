import { Entity, Column, PrimaryColumn, ManyToOne, JoinColumn, Index } from 'typeorm';
import { Order } from './order.entity';
import { Driver } from './driver.entity';
import { Depot } from './depot.entity';
import { User } from './user.entity';

/**
 * Canonical 7-value PickupTaskStatus enum frozen across DB, Backend, Web, and Mobile.
 */
export enum PickupTaskStatus {
  ASSIGNED = 'ASSIGNED',
  PICKING_UP = 'PICKING_UP',
  PICKED_UP = 'PICKED_UP',
  HANDOVER_PENDING = 'HANDOVER_PENDING',
  COMPLETED = 'COMPLETED',
  FAILED = 'FAILED',
  CANCELLED = 'CANCELLED',
}

@Entity('pickup_tasks')
@Index('idx_pickup_order', ['orderId'])
@Index('idx_pickup_driver_status', ['driverId', 'status'])
@Index('idx_pickup_hub_status', ['targetHubId', 'status'])
export class PickupTask {
  @PrimaryColumn({ type: 'varchar', length: 36 })
  id: string;

  @Column({ name: 'order_id', type: 'varchar', length: 36 })
  orderId: string;

  @ManyToOne(() => Order, { onDelete: 'RESTRICT' })
  @JoinColumn({ name: 'order_id' })
  order?: Order;

  /**
   * Partial-unique enforcement column: equals orderId while status is active
   * (ASSIGNED | PICKING_UP | PICKED_UP | HANDOVER_PENDING); NULL on terminal states.
   */
  @Index('uq_pickup_tasks_active_order', { unique: true })
  @Column({ name: 'active_order_id', type: 'varchar', length: 36, nullable: true })
  activeOrderId: string | null;

  @Column({ name: 'driver_id', type: 'varchar', length: 36 })
  driverId: string;

  @ManyToOne(() => Driver, { onDelete: 'RESTRICT' })
  @JoinColumn({ name: 'driver_id', referencedColumnName: 'userId' })
  driver?: Driver;

  @Column({ name: 'target_hub_id', type: 'varchar', length: 36 })
  targetHubId: string;

  @ManyToOne(() => Depot, { onDelete: 'RESTRICT' })
  @JoinColumn({ name: 'target_hub_id' })
  targetHub?: Depot;

  @Column({ name: 'assigned_by', type: 'varchar', length: 36, nullable: true })
  assignedBy: string | null;

  @ManyToOne(() => User, { nullable: true, onDelete: 'SET NULL' })
  @JoinColumn({ name: 'assigned_by' })
  assignedByUser?: User | null;

  @Column({ name: 'status', type: 'varchar', length: 30, default: PickupTaskStatus.ASSIGNED })
  status: PickupTaskStatus;

  @Column({ name: 'pickup_photo_url', type: 'text', nullable: true })
  pickupPhotoUrl: string | null;

  @Column({ name: 'failure_reason', type: 'text', nullable: true })
  failureReason: string | null;

  @Column({ name: 'assigned_at', type: 'timestamp', default: () => 'CURRENT_TIMESTAMP' })
  assignedAt: Date;

  @Column({ name: 'started_at', type: 'timestamp', nullable: true })
  startedAt: Date | null;

  @Column({ name: 'picked_up_at', type: 'timestamp', nullable: true })
  pickedUpAt: Date | null;

  @Column({ name: 'handed_over_at', type: 'timestamp', nullable: true })
  handedOverAt: Date | null;

  @Column({ name: 'completed_at', type: 'timestamp', nullable: true })
  completedAt: Date | null;

  @Column({ name: 'created_at', type: 'timestamp', default: () => 'CURRENT_TIMESTAMP' })
  createdAt: Date;

  @Column({ name: 'updated_at', type: 'timestamp', default: () => 'CURRENT_TIMESTAMP' })
  updatedAt: Date;
}
