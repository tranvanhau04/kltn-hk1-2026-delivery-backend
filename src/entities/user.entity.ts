import { Entity, Column, PrimaryColumn, Index, OneToMany, ManyToOne, JoinColumn } from 'typeorm';
import { Order } from './order.entity';
import { CustomerAddress } from './customer-address.entity';
import { Depot } from './depot.entity';

export enum UserRole {
  ADMIN = 'ADMIN',
  DISPATCHER = 'DISPATCHER',
  DRIVER = 'DRIVER',
  CUSTOMER = 'CUSTOMER',
}

export enum UserStatus {
  ACTIVE = 'ACTIVE',
  INACTIVE = 'INACTIVE',
  LOCKED = 'LOCKED',
}

/**
 * Users table — used to get driver/customer profile via JOIN, and for authentication / authorization.
 */
@Entity('users')
export class User {
  @PrimaryColumn({ type: 'varchar', length: 36 })
  id: string;

  @Column({ name: 'full_name', type: 'varchar', length: 100 })
  fullName: string;

  @Index({ unique: true })
  @Column({ name: 'email', type: 'varchar', length: 150, unique: true, nullable: true })
  email: string | null;

  @Index({ unique: true })
  @Column({ name: 'phone', type: 'varchar', length: 20, unique: true })
  phone: string;

  @Column({ name: 'password_hash', type: 'varchar', length: 255, select: false })
  passwordHash: string;

  @Column({ name: 'role', type: 'varchar', length: 20 })
  role: UserRole;

  /**
   * Assigned Hub (Depot) for hub-scoped DISPATCHER accounts (1 Dispatcher = 1 Hub).
   * NULL for ADMIN (global access), DRIVER (uses drivers.depot_id), and CUSTOMER.
   */
  @Index('idx_users_depot_id')
  @Column({ name: 'depot_id', type: 'varchar', length: 36, nullable: true })
  depotId: string | null;

  @ManyToOne(() => Depot, { nullable: true, onDelete: 'SET NULL' })
  @JoinColumn({ name: 'depot_id' })
  depot?: Depot | null;

  @Column({ name: 'status', type: 'varchar', length: 20, default: UserStatus.ACTIVE })
  status: UserStatus;

  @Column({ name: 'created_at', type: 'timestamp', default: () => 'CURRENT_TIMESTAMP' })
  createdAt: Date;

  @Column({ name: 'updated_at', type: 'timestamp', default: () => 'CURRENT_TIMESTAMP' })
  updatedAt: Date;

  @OneToMany(() => Order, (order) => order.customer)
  orders?: Order[];

  @OneToMany(() => CustomerAddress, (address) => address.customer)
  addresses?: CustomerAddress[];
}
