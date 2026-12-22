import { MigrationInterface, QueryRunner } from 'typeorm';

/**
 * Phase 4 (Automated COD Bank Reconciliation — SePay + VietQR + Gated Simulator):
 * Creates `bank_transactions` table with UNIQUE `external_tx_id` for idempotent webhook processing.
 * Idempotent for MySQL 8.0.
 */
export class AddBankTransactionsTable1796700000000 implements MigrationInterface {
  name = 'AddBankTransactionsTable1796700000000';

  private async tableExists(queryRunner: QueryRunner, table: string): Promise<boolean> {
    const rows = (await queryRunner.query(
      `SELECT 1 FROM information_schema.TABLES
       WHERE TABLE_SCHEMA = DATABASE() AND TABLE_NAME = ? LIMIT 1`,
      [table],
    )) as unknown[];
    return Array.isArray(rows) && rows.length > 0;
  }

  public async up(queryRunner: QueryRunner): Promise<void> {
    if (!(await this.tableExists(queryRunner, 'bank_transactions'))) {
      await queryRunner.query(`
        CREATE TABLE \`bank_transactions\` (
          \`id\` VARCHAR(36) NOT NULL,
          \`provider\` VARCHAR(20) NOT NULL DEFAULT 'SEPAY',
          \`external_tx_id\` VARCHAR(120) NOT NULL,
          \`direction\` VARCHAR(10) NOT NULL,
          \`amount\` DECIMAL(14,2) NOT NULL,
          \`transfer_content\` VARCHAR(500) NOT NULL,
          \`account_no\` VARCHAR(64) NULL,
          \`gateway\` VARCHAR(64) NULL,
          \`transaction_at\` TIMESTAMP NULL,
          \`raw_payload\` JSON NOT NULL,
          \`matched_type\` VARCHAR(32) NULL,
          \`matched_id\` VARCHAR(36) NULL,
          \`status\` VARCHAR(32) NOT NULL DEFAULT 'RECEIVED',
          \`error_note\` TEXT NULL,
          \`created_at\` TIMESTAMP NOT NULL DEFAULT CURRENT_TIMESTAMP,
          PRIMARY KEY (\`id\`),
          UNIQUE KEY \`uq_bank_tx_external_id\` (\`external_tx_id\`),
          KEY \`idx_bank_tx_status_created\` (\`status\`, \`created_at\`),
          KEY \`idx_bank_tx_matched\` (\`matched_type\`, \`matched_id\`)
        ) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci
      `);
    }
  }

  public async down(queryRunner: QueryRunner): Promise<void> {
    if (await this.tableExists(queryRunner, 'bank_transactions')) {
      await queryRunner.query(`DROP TABLE \`bank_transactions\``);
    }
  }
}
