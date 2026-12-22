import { Entity, Column, PrimaryColumn, ManyToOne, JoinColumn, Index } from 'typeorm';
import { Depot } from './depot.entity';
import { User } from './user.entity';
import { Driver } from './driver.entity';
import { PricingRule, ServiceType } from './pricing-rule.entity';

/**
 * Preserves all 7 legacy OrderStatus values intact and adds the 8 GHTK lifecycle states.
 */
export enum OrderStatus {
  // Legacy 7 statuses (DO NOT rename or remove)
  NEW = 'NEW',
  ASSIGNED = 'ASSIGNED',
  IN_TRANSIT = 'IN_TRANSIT',
  DELIVERED = 'DELIVERED',
  FAILED = 'FAILED',
  RESCHEDULED = 'RESCHEDULED',
  CANCELLED = 'CANCELLED',
  // GHTK First-Mile & Return statuses
  CREATED = 'CREATED',
  CONFIRMED = 'CONFIRMED',
  PICKUP_ASSIGNED = 'PICKUP_ASSIGNED',
  PICKING_UP = 'PICKING_UP',
  PICKED_UP = 'PICKED_UP',
  AT_HUB = 'AT_HUB',
  READY_FOR_TRANSFER = 'READY_FOR_TRANSFER',
  IN_TRANSFER = 'IN_TRANSFER',
  RETURNING = 'RETURNING',
  RETURNED = 'RETURNED',
}

export enum OrderSource {
  ADMIN = 'ADMIN',
  EXCEL = 'EXCEL',
  ONLINE = 'ONLINE',
}

export enum PickupMethod {
  DOOR_PICKUP = 'DOOR_PICKUP',
  DROP_OFF_AT_HUB = 'DROP_OFF_AT_HUB',
}

export enum FeePayer {
  SENDER = 'SENDER',
  RECEIVER = 'RECEIVER',
}

export enum CodSettlementStatus {
  NONE = 'NONE',
  PENDING_COLLECTION = 'PENDING_COLLECTION',
  COLLECTED_BY_DRIVER = 'COLLECTED_BY_DRIVER',
  SHORTFALL_PENDING_REVIEW = 'SHORTFALL_PENDING_REVIEW',
  RECONCILED_AT_HUB = 'RECONCILED_AT_HUB',
  RETURN_FEE_PENDING = 'RETURN_FEE_PENDING',
  PAYOUT_PROCESSING = 'PAYOUT_PROCESSING',
  PAID_TO_SENDER = 'PAID_TO_SENDER',
  SETTLED_BY_OFFSET = 'SETTLED_BY_OFFSET',
}

export enum ShortfallResolution {
  DRIVER_DEBT_CONFIRMED = 'DRIVER_DEBT_CONFIRMED',
  ADJUST_SHOP_COD = 'ADJUST_SHOP_COD',
}

export interface OrderPricingSnapshot {
  ruleId?: string;
  ruleCode?: string;
  serviceType?: string;
  zoneScope?: string;
  distanceKm?: number;
  straightLineKm?: number;
  distanceSource?: string;
  isFallbackDistance?: boolean;
  fallbackReason?: string | null;
  baseFee?: number;
  extraWeightFee?: number;
  extraDistanceFee?: number;
  insuranceFee?: number;
  returnFeeRate?: number;
  estimatedReturnFee?: number;
  maxAllowedKm?: number;
  nearestPickupHubId?: string;
  nearestDeliveryHubId?: string;
  pickupHubStraightKm?: number;
  deliveryHubStraightKm?: number;
  routeScope?: string;
  requiresTransfer?: boolean;
}

export { ServiceType };

@Entity('orders')
@Index('idx_orders_cod_settlement', ['customerId', 'codSettlementStatus'])
@Index('idx_orders_status_source', ['status', 'source'])
export class Order {
  @PrimaryColumn({ type: 'varchar', length: 36 })
  id: string;

  @Column({ name: 'code', type: 'varchar', length: 50 })
  code: string;

  @Index()
  @Column({ name: 'customer_id', type: 'varchar', length: 36, nullable: true })
  customerId: string | null;

  @ManyToOne(() => User, (user) => user.orders, { nullable: true, onDelete: 'SET NULL' })
  @JoinColumn({ name: 'customer_id' })
  customer?: User | null;

  /**
   * Delivery Hub (used by VRP & Last-Mile RoutesService).
   */
  @Index()
  @Column({ name: 'depot_id', type: 'varchar', length: 36, nullable: true })
  depotId: string | null;

  @Index()
  @Column({ name: 'driver_id', type: 'varchar', length: 36, nullable: true })
  driverId: string | null;

  @ManyToOne(() => Depot, { nullable: true, onDelete: 'SET NULL' })
  @JoinColumn({ name: 'depot_id' })
  depot: Depot | null;

  /**
   * Origin / Pickup Hub (First-Mile intake hub).
   */
  @Index('idx_orders_pickup_depot')
  @Column({ name: 'pickup_depot_id', type: 'varchar', length: 36, nullable: true })
  pickupDepotId: string | null;

  @ManyToOne(() => Depot, { nullable: true, onDelete: 'SET NULL' })
  @JoinColumn({ name: 'pickup_depot_id' })
  pickupDepot?: Depot | null;

  /**
   * Physical current Hub where the parcel is presently located (supports Middle-Mile Linehaul).
   */
  @Index('idx_orders_current_depot')
  @Column({ name: 'current_depot_id', type: 'varchar', length: 36, nullable: true })
  currentDepotId: string | null;

  @ManyToOne(() => Depot, { nullable: true, onDelete: 'SET NULL' })
  @JoinColumn({ name: 'current_depot_id' })
  currentDepot?: Depot | null;

  @Column({ name: 'pickup_driver_id', type: 'varchar', length: 36, nullable: true })
  pickupDriverId: string | null;

  @ManyToOne(() => Driver, { nullable: true, onDelete: 'SET NULL' })
  @JoinColumn({ name: 'pickup_driver_id', referencedColumnName: 'userId' })
  pickupDriver?: Driver | null;

  @Column({ name: 'dispatcher_id', type: 'varchar', length: 36, nullable: true })
  dispatcherId: string | null;

  @Column({ name: 'zone_id', type: 'varchar', length: 36, nullable: true })
  zoneId: string | null;

  @Column({ name: 'receiver_name', type: 'varchar', length: 100 })
  receiverName: string;

  @Column({ name: 'receiver_phone', type: 'varchar', length: 20 })
  receiverPhone: string;

  @Column({ name: 'delivery_address', type: 'text' })
  deliveryAddress: string;

  @Column({ name: 'latitude', type: 'decimal', precision: 10, scale: 7 })
  latitude: number;

  @Column({ name: 'longitude', type: 'decimal', precision: 10, scale: 7 })
  longitude: number;

  @Column({ name: 'weight_kg', type: 'decimal', precision: 8, scale: 2 })
  weightKg: number;

  @Column({ name: 'volume_m3', type: 'decimal', precision: 8, scale: 3 })
  volumeM3: number;

  @Column({ name: 'cod_amount', type: 'decimal', precision: 12, scale: 2, default: 0 })
  codAmount: number;

  @Column({ name: 'sender_name', type: 'varchar', length: 100, nullable: true })
  senderName: string | null;

  @Column({ name: 'sender_phone', type: 'varchar', length: 20, nullable: true })
  senderPhone: string | null;

  @Column({
    name: 'pickup_method',
    type: 'varchar',
    length: 20,
    default: PickupMethod.DROP_OFF_AT_HUB,
  })
  pickupMethod: PickupMethod;

  @Column({ name: 'pickup_address', type: 'text', nullable: true })
  pickupAddress: string | null;

  @Column({ name: 'pickup_latitude', type: 'decimal', precision: 10, scale: 7, nullable: true })
  pickupLatitude: number | null;

  @Column({ name: 'pickup_longitude', type: 'decimal', precision: 10, scale: 7, nullable: true })
  pickupLongitude: number | null;

  @Column({ name: 'picked_up_at', type: 'timestamp', nullable: true })
  pickedUpAt: Date | null;

  @Column({ name: 'hub_arrived_at', type: 'timestamp', nullable: true })
  hubArrivedAt: Date | null;

  @Column({ name: 'estimated_delivery_at', type: 'timestamp', nullable: true })
  estimatedDeliveryAt: Date | null;

  @Column({
    name: 'service_type',
    type: 'varchar',
    length: 20,
    default: ServiceType.STANDARD,
  })
  serviceType: ServiceType;

  @Column({
    name: 'fee_payer',
    type: 'varchar',
    length: 20,
    default: FeePayer.SENDER,
  })
  feePayer: FeePayer;

  @Column({ name: 'delivery_fee', type: 'decimal', precision: 12, scale: 2, default: 25000 })
  deliveryFee: number;

  @Column({ name: 'insurance_fee', type: 'decimal', precision: 12, scale: 2, default: 0 })
  insuranceFee: number;

  @Column({ name: 'driver_collect_amount', type: 'decimal', precision: 12, scale: 2, default: 0 })
  driverCollectAmount: number;

  @Column({ name: 'pricing_rule_id', type: 'varchar', length: 36, nullable: true })
  pricingRuleId: string | null;

  @ManyToOne(() => PricingRule, { nullable: true, onDelete: 'SET NULL' })
  @JoinColumn({ name: 'pricing_rule_id' })
  pricingRule?: PricingRule | null;

  @Column({ name: 'pricing_snapshot', type: 'json', nullable: true })
  pricingSnapshot: OrderPricingSnapshot | null;

  @Column({
    name: 'cod_settlement_status',
    type: 'varchar',
    length: 32,
    default: CodSettlementStatus.NONE,
  })
  codSettlementStatus: CodSettlementStatus;

  @Column({ name: 'shortfall_amount', type: 'decimal', precision: 12, scale: 2, default: 0 })
  shortfallAmount: number;

  @Column({ name: 'shortfall_resolution', type: 'varchar', length: 30, nullable: true })
  shortfallResolution: ShortfallResolution | null;

  @Column({ name: 'shortfall_resolved_by', type: 'varchar', length: 36, nullable: true })
  shortfallResolvedBy: string | null;

  @ManyToOne(() => User, { nullable: true, onDelete: 'SET NULL' })
  @JoinColumn({ name: 'shortfall_resolved_by' })
  shortfallResolvedByUser?: User | null;

  @Column({ name: 'shortfall_resolved_at', type: 'timestamp', nullable: true })
  shortfallResolvedAt: Date | null;

  @Column({ name: 'shortfall_resolution_note', type: 'text', nullable: true })
  shortfallResolutionNote: string | null;

  @Column({ name: 'driver_debt_amount', type: 'decimal', precision: 12, scale: 2, default: 0 })
  driverDebtAmount: number;

  @Column({
    name: 'settled_shop_cod_amount',
    type: 'decimal',
    precision: 12,
    scale: 2,
    nullable: true,
  })
  settledShopCodAmount: number | null;

  @Column({
    name: 'platform_fee_collected',
    type: 'decimal',
    precision: 12,
    scale: 2,
    nullable: true,
  })
  platformFeeCollected: number | null;

  @Column({ name: 'return_reason', type: 'text', nullable: true })
  returnReason: string | null;

  @Column({ name: 'item_name', type: 'varchar', length: 255, nullable: true })
  itemName: string | null;

  @Column({ name: 'declared_value', type: 'decimal', precision: 12, scale: 2, default: 0 })
  declaredValue: number;

  @Index()
  @Column({ name: 'source', type: 'varchar', length: 20, default: OrderSource.ADMIN })
  source: OrderSource;

  @Column({ name: 'notes', type: 'text', nullable: true })
  notes: string | null;

  @Index()
  @Column({ name: 'status', type: 'varchar', length: 30, default: OrderStatus.NEW })
  status: OrderStatus;

  @Column({ name: 'created_at', type: 'timestamp', default: () => 'CURRENT_TIMESTAMP' })
  createdAt: Date;

  @Column({ name: 'updated_at', type: 'timestamp', default: () => 'CURRENT_TIMESTAMP' })
  updatedAt: Date;
}
