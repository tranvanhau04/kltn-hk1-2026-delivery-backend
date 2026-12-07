import { Entity, Column, PrimaryColumn, Index } from 'typeorm';

export enum ServiceType {
  STANDARD = 'STANDARD',
  EXPRESS = 'EXPRESS',
}

export enum PricingZoneScope {
  INTRA_CITY = 'INTRA_CITY',
  INTER_ZONE = 'INTER_ZONE',
  INTRA_REGION = 'INTRA_REGION',
  INTER_REGION = 'INTER_REGION',
}

@Entity('pricing_rules')
@Index('idx_pricing_rules_lookup', [
  'serviceType',
  'zoneScope',
  'isActive',
  'effectiveFrom',
  'effectiveTo',
])
export class PricingRule {
  @PrimaryColumn({ type: 'varchar', length: 36 })
  id: string;

  @Index('uq_pricing_rule_code', { unique: true })
  @Column({ name: 'code', type: 'varchar', length: 50, unique: true })
  code: string;

  @Column({ name: 'name', type: 'varchar', length: 150 })
  name: string;

  @Column({ name: 'service_type', type: 'varchar', length: 20 })
  serviceType: ServiceType;

  @Column({ name: 'zone_scope', type: 'varchar', length: 20 })
  zoneScope: PricingZoneScope;

  @Column({ name: 'base_weight_kg', type: 'decimal', precision: 8, scale: 2, default: 2.0 })
  baseWeightKg: number;

  @Column({ name: 'base_distance_km', type: 'decimal', precision: 8, scale: 2, default: 5.0 })
  baseDistanceKm: number;

  @Column({ name: 'base_fee', type: 'decimal', precision: 12, scale: 2 })
  baseFee: number;

  @Column({ name: 'extra_per_kg_fee', type: 'decimal', precision: 12, scale: 2, default: 0 })
  extraPerKgFee: number;

  @Column({ name: 'extra_per_km_fee', type: 'decimal', precision: 12, scale: 2, default: 0 })
  extraPerKmFee: number;

  @Column({ name: 'insurance_rate', type: 'decimal', precision: 6, scale: 4, default: 0.005 })
  insuranceRate: number;

  @Column({
    name: 'insurance_threshold',
    type: 'decimal',
    precision: 12,
    scale: 2,
    default: 1000000,
  })
  insuranceThreshold: number;

  @Column({ name: 'return_fee_rate', type: 'decimal', precision: 5, scale: 4, default: 0.5 })
  returnFeeRate: number;

  @Column({ name: 'max_distance_km', type: 'decimal', precision: 8, scale: 2, default: 50.0 })
  maxDistanceKm: number;

  @Column({ name: 'is_active', type: 'boolean', default: true })
  isActive: boolean;

  @Column({ name: 'effective_from', type: 'timestamp', default: () => 'CURRENT_TIMESTAMP' })
  effectiveFrom: Date;

  @Column({ name: 'effective_to', type: 'timestamp', nullable: true })
  effectiveTo: Date | null;

  @Column({ name: 'created_at', type: 'timestamp', default: () => 'CURRENT_TIMESTAMP' })
  createdAt: Date;

  @Column({ name: 'updated_at', type: 'timestamp', default: () => 'CURRENT_TIMESTAMP' })
  updatedAt: Date;
}
