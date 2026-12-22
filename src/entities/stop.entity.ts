import { Entity, Column, PrimaryColumn, ManyToOne, JoinColumn, Index } from 'typeorm';
import { Order } from './order.entity';

@Entity('stops')
export class Stop {
  @PrimaryColumn({ type: 'varchar', length: 36 })
  id: string;

  @Index()
  @Column({ name: 'route_id', type: 'varchar', length: 36 })
  routeId: string;

  @Column({ name: 'order_id', type: 'varchar', length: 36 })
  orderId: string;

  @Column({ name: 'sequence_no', type: 'int' })
  sequenceNo: number;

  @Column({ name: 'arrived_at', type: 'timestamp', nullable: true })
  arrivedAt: Date | null;

  @Column({ name: 'planned_eta_min', type: 'int', nullable: true })
  plannedEtaMin: number | null;

  @Column({ name: 'predicted_eta_at', type: 'timestamp', nullable: true })
  predictedEtaAt: Date | null;

  @Column({
    name: 'baseline_duration_min',
    type: 'decimal',
    precision: 8,
    scale: 2,
    nullable: true,
  })
  baselineDurationMin: number | null;

  @Column({ name: 'eta_model_version', type: 'varchar', length: 50, nullable: true })
  etaModelVersion: string | null;

  @Column({ name: 'status', type: 'varchar', length: 20, default: 'PENDING' })
  status: string;

  @ManyToOne(() => Order, { eager: true })
  @JoinColumn({ name: 'order_id' })
  order: Order;
}
