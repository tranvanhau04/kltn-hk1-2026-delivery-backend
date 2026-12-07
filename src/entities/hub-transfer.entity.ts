import { Entity, Column, PrimaryColumn, ManyToOne, OneToMany, JoinColumn, Index } from 'typeorm';
import { Depot } from './depot.entity';
import { User } from './user.entity';
import { HubTransferItem } from './hub-transfer-item.entity';

export enum HubTransferDirection {
  FORWARD = 'FORWARD',
  RETURN = 'RETURN',
}

export enum HubTransferStatus {
  CREATED = 'CREATED',
  IN_TRANSIT = 'IN_TRANSIT',
  ARRIVED = 'ARRIVED',
  CANCELLED = 'CANCELLED',
}

@Entity('hub_transfers')
@Index('idx_hub_transfers_status', ['status'])
@Index('idx_hub_transfers_route', ['fromDepotId', 'toDepotId', 'status'])
export class HubTransfer {
  @PrimaryColumn({ type: 'varchar', length: 36 })
  id: string;

  @Index('uq_hub_transfers_code', { unique: true })
  @Column({ name: 'code', type: 'varchar', length: 50, unique: true })
  code: string;

  @Column({ name: 'from_depot_id', type: 'varchar', length: 36 })
  fromDepotId: string;

  @ManyToOne(() => Depot, { onDelete: 'RESTRICT' })
  @JoinColumn({ name: 'from_depot_id' })
  fromDepot?: Depot;

  @Column({ name: 'to_depot_id', type: 'varchar', length: 36 })
  toDepotId: string;

  @ManyToOne(() => Depot, { onDelete: 'RESTRICT' })
  @JoinColumn({ name: 'to_depot_id' })
  toDepot?: Depot;

  @Column({
    name: 'direction',
    type: 'varchar',
    length: 20,
    default: HubTransferDirection.FORWARD,
  })
  direction: HubTransferDirection;

  @Column({ name: 'vehicle_plate', type: 'varchar', length: 30, nullable: true })
  vehiclePlate: string | null;

  @Column({ name: 'driver_name', type: 'varchar', length: 100, nullable: true })
  driverName: string | null;

  @Column({ name: 'driver_phone', type: 'varchar', length: 20, nullable: true })
  driverPhone: string | null;

  @Column({
    name: 'status',
    type: 'varchar',
    length: 20,
    default: HubTransferStatus.CREATED,
  })
  status: HubTransferStatus;

  @Column({ name: 'note', type: 'text', nullable: true })
  note: string | null;

  @Column({ name: 'departed_at', type: 'timestamp', nullable: true })
  departedAt: Date | null;

  @Column({ name: 'arrived_at', type: 'timestamp', nullable: true })
  arrivedAt: Date | null;

  @Column({ name: 'created_by', type: 'varchar', length: 36, nullable: true })
  createdBy: string | null;

  @ManyToOne(() => User, { nullable: true, onDelete: 'SET NULL' })
  @JoinColumn({ name: 'created_by' })
  createdByUser?: User | null;

  @Column({ name: 'created_at', type: 'timestamp', default: () => 'CURRENT_TIMESTAMP' })
  createdAt: Date;

  @Column({ name: 'updated_at', type: 'timestamp', default: () => 'CURRENT_TIMESTAMP' })
  updatedAt: Date;

  @OneToMany(() => HubTransferItem, (item) => item.transfer)
  items?: HubTransferItem[];
}
