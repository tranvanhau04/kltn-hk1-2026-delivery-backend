import { MigrationInterface, QueryRunner } from 'typeorm';

/**
 * Phase 3 (ETA Prediction):
 * - Adds ETA tracking columns on `stops` and `orders.estimated_delivery_at`.
 * - Creates `eta_model_snapshots` table storing trained Ridge/Weighted regression weights & metrics.
 * Idempotent for MySQL 8.0.
 */
export class AddEtaPredictionSchema1796600000000 implements MigrationInterface {
  name = 'AddEtaPredictionSchema1796600000000';

  private async hasMetadataRow(
    queryRunner: QueryRunner,
    sql: string,
    params: unknown[],
  ): Promise<boolean> {
    const rows = (await queryRunner.query(sql, params)) as unknown[];
    return Array.isArray(rows) && rows.length > 0;
  }

  private tableExists(queryRunner: QueryRunner, table: string): Promise<boolean> {
    return this.hasMetadataRow(
      queryRunner,
      `SELECT 1 FROM information_schema.TABLES
       WHERE TABLE_SCHEMA = DATABASE() AND TABLE_NAME = ? LIMIT 1`,
      [table],
    );
  }

  private columnExists(queryRunner: QueryRunner, table: string, column: string): Promise<boolean> {
    return this.hasMetadataRow(
      queryRunner,
      `SELECT 1 FROM information_schema.COLUMNS
       WHERE TABLE_SCHEMA = DATABASE() AND TABLE_NAME = ? AND COLUMN_NAME = ? LIMIT 1`,
      [table, column],
    );
  }

  public async up(queryRunner: QueryRunner): Promise<void> {
    if (!(await this.columnExists(queryRunner, 'stops', 'planned_eta_min'))) {
      await queryRunner.query(
        `ALTER TABLE \`stops\` ADD COLUMN \`planned_eta_min\` INT NULL AFTER \`arrived_at\``,
      );
    }
    if (!(await this.columnExists(queryRunner, 'stops', 'predicted_eta_at'))) {
      await queryRunner.query(
        `ALTER TABLE \`stops\` ADD COLUMN \`predicted_eta_at\` TIMESTAMP NULL AFTER \`planned_eta_min\``,
      );
    }
    if (!(await this.columnExists(queryRunner, 'stops', 'baseline_duration_min'))) {
      await queryRunner.query(
        `ALTER TABLE \`stops\` ADD COLUMN \`baseline_duration_min\` DECIMAL(8,2) NULL AFTER \`predicted_eta_at\``,
      );
    }
    if (!(await this.columnExists(queryRunner, 'stops', 'eta_model_version'))) {
      await queryRunner.query(
        `ALTER TABLE \`stops\` ADD COLUMN \`eta_model_version\` VARCHAR(50) NULL AFTER \`baseline_duration_min\``,
      );
    }
    if (!(await this.columnExists(queryRunner, 'orders', 'estimated_delivery_at'))) {
      await queryRunner.query(
        `ALTER TABLE \`orders\` ADD COLUMN \`estimated_delivery_at\` TIMESTAMP NULL AFTER \`hub_arrived_at\``,
      );
    }

    if (!(await this.tableExists(queryRunner, 'eta_model_snapshots'))) {
      await queryRunner.query(`
        CREATE TABLE \`eta_model_snapshots\` (
          \`id\` VARCHAR(36) NOT NULL,
          \`model_version\` VARCHAR(50) NOT NULL,
          \`model_type\` VARCHAR(32) NOT NULL,
          \`is_active\` TINYINT(1) NOT NULL DEFAULT 0,
          \`sample_count\` INT NOT NULL DEFAULT 0,
          \`train_samples\` INT NOT NULL DEFAULT 0,
          \`test_samples\` INT NOT NULL DEFAULT 0,
          \`weights_json\` JSON NOT NULL,
          \`mae_min\` DECIMAL(8,2) NULL,
          \`rmse_min\` DECIMAL(8,2) NULL,
          \`mape_pct\` DECIMAL(8,2) NULL,
          \`baseline_mae_min\` DECIMAL(8,2) NULL,
          \`baseline_rmse_min\` DECIMAL(8,2) NULL,
          \`baseline_mape_pct\` DECIMAL(8,2) NULL,
          \`notes\` TEXT NULL,
          \`created_at\` TIMESTAMP NOT NULL DEFAULT CURRENT_TIMESTAMP,
          PRIMARY KEY (\`id\`),
          UNIQUE KEY \`uq_eta_model_version\` (\`model_version\`),
          KEY \`idx_eta_model_active\` (\`is_active\`, \`created_at\`)
        ) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci
      `);
    }
  }

  public async down(queryRunner: QueryRunner): Promise<void> {
    if (await this.tableExists(queryRunner, 'eta_model_snapshots')) {
      await queryRunner.query(`DROP TABLE \`eta_model_snapshots\``);
    }
    for (const col of [
      'eta_model_version',
      'baseline_duration_min',
      'predicted_eta_at',
      'planned_eta_min',
    ]) {
      if (await this.columnExists(queryRunner, 'stops', col)) {
        await queryRunner.query(`ALTER TABLE \`stops\` DROP COLUMN \`${col}\``);
      }
    }
    if (await this.columnExists(queryRunner, 'orders', 'estimated_delivery_at')) {
      await queryRunner.query(`ALTER TABLE \`orders\` DROP COLUMN \`estimated_delivery_at\``);
    }
  }
}
