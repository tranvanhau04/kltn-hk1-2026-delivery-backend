import { Entity, Column, PrimaryColumn, Index } from 'typeorm';

export type EtaModelType = 'BASELINE_FALLBACK' | 'RIDGE_REGRESSION' | 'WEIGHTED_REGRESSION';

export interface EtaModelWeightsJson {
  featureNames: string[];
  means: number[];
  stds: number[];
  coefficients: number[];
  intercept: number;
  lambda: number;
  decayPerDay?: number;
}

@Entity('eta_model_snapshots')
@Index('idx_eta_model_active', ['isActive', 'createdAt'])
export class EtaModelSnapshot {
  @PrimaryColumn({ type: 'varchar', length: 36 })
  id: string;

  @Column({ name: 'model_version', type: 'varchar', length: 50, unique: true })
  modelVersion: string;

  @Column({ name: 'model_type', type: 'varchar', length: 32 })
  modelType: EtaModelType;

  @Column({ name: 'is_active', type: 'boolean', default: false })
  isActive: boolean;

  @Column({ name: 'sample_count', type: 'int', default: 0 })
  sampleCount: number;

  @Column({ name: 'train_samples', type: 'int', default: 0 })
  trainSamples: number;

  @Column({ name: 'test_samples', type: 'int', default: 0 })
  testSamples: number;

  @Column({ name: 'weights_json', type: 'json' })
  weightsJson: EtaModelWeightsJson;

  @Column({ name: 'mae_min', type: 'decimal', precision: 8, scale: 2, nullable: true })
  maeMin: number | null;

  @Column({ name: 'rmse_min', type: 'decimal', precision: 8, scale: 2, nullable: true })
  rmseMin: number | null;

  @Column({ name: 'mape_pct', type: 'decimal', precision: 8, scale: 2, nullable: true })
  mapePct: number | null;

  @Column({ name: 'baseline_mae_min', type: 'decimal', precision: 8, scale: 2, nullable: true })
  baselineMaeMin: number | null;

  @Column({ name: 'baseline_rmse_min', type: 'decimal', precision: 8, scale: 2, nullable: true })
  baselineRmseMin: number | null;

  @Column({ name: 'baseline_mape_pct', type: 'decimal', precision: 8, scale: 2, nullable: true })
  baselineMapePct: number | null;

  @Column({ name: 'notes', type: 'text', nullable: true })
  notes: string | null;

  @Column({ name: 'created_at', type: 'timestamp', default: () => 'CURRENT_TIMESTAMP' })
  createdAt: Date;
}
