import { MigrationInterface, QueryRunner } from 'typeorm';

/**
 * Phase 1 (Hub-based Authorization):
 * Adds `users.depot_id` (1 Dispatcher = 1 Hub fixed scope), index, and FK to `depots(id)`.
 * Idempotent for MySQL 8.0.
 */
export class AddUserDepotScope1796500000000 implements MigrationInterface {
  name = 'AddUserDepotScope1796500000000';

  private async hasMetadataRow(
    queryRunner: QueryRunner,
    sql: string,
    params: unknown[],
  ): Promise<boolean> {
    const rows = (await queryRunner.query(sql, params)) as unknown[];
    return Array.isArray(rows) && rows.length > 0;
  }

  private columnExists(queryRunner: QueryRunner, table: string, column: string): Promise<boolean> {
    return this.hasMetadataRow(
      queryRunner,
      `SELECT 1 FROM information_schema.COLUMNS
       WHERE TABLE_SCHEMA = DATABASE() AND TABLE_NAME = ? AND COLUMN_NAME = ?
       LIMIT 1`,
      [table, column],
    );
  }

  private indexExists(
    queryRunner: QueryRunner,
    table: string,
    indexName: string,
  ): Promise<boolean> {
    return this.hasMetadataRow(
      queryRunner,
      `SELECT 1 FROM information_schema.STATISTICS
       WHERE TABLE_SCHEMA = DATABASE() AND TABLE_NAME = ? AND INDEX_NAME = ?
       LIMIT 1`,
      [table, indexName],
    );
  }

  private constraintExists(
    queryRunner: QueryRunner,
    table: string,
    constraintName: string,
  ): Promise<boolean> {
    return this.hasMetadataRow(
      queryRunner,
      `SELECT 1 FROM information_schema.TABLE_CONSTRAINTS
       WHERE TABLE_SCHEMA = DATABASE() AND TABLE_NAME = ? AND CONSTRAINT_NAME = ?
       LIMIT 1`,
      [table, constraintName],
    );
  }

  public async up(queryRunner: QueryRunner): Promise<void> {
    if (!(await this.columnExists(queryRunner, 'users', 'depot_id'))) {
      await queryRunner.query(
        `ALTER TABLE \`users\` ADD COLUMN \`depot_id\` VARCHAR(36) NULL AFTER \`role\``,
      );
    }

    if (!(await this.indexExists(queryRunner, 'users', 'idx_users_depot_id'))) {
      await queryRunner.query(`CREATE INDEX \`idx_users_depot_id\` ON \`users\` (\`depot_id\`)`);
    }

    if (!(await this.constraintExists(queryRunner, 'users', 'fk_users_depot'))) {
      await queryRunner.query(`
        ALTER TABLE \`users\`
        ADD CONSTRAINT \`fk_users_depot\`
        FOREIGN KEY (\`depot_id\`) REFERENCES \`depots\`(\`id\`)
        ON DELETE SET NULL
      `);
    }
  }

  public async down(queryRunner: QueryRunner): Promise<void> {
    if (await this.constraintExists(queryRunner, 'users', 'fk_users_depot')) {
      await queryRunner.query(`ALTER TABLE \`users\` DROP FOREIGN KEY \`fk_users_depot\``);
    }

    if (await this.indexExists(queryRunner, 'users', 'idx_users_depot_id')) {
      await queryRunner.query(`DROP INDEX \`idx_users_depot_id\` ON \`users\``);
    }

    if (await this.columnExists(queryRunner, 'users', 'depot_id')) {
      await queryRunner.query(`ALTER TABLE \`users\` DROP COLUMN \`depot_id\``);
    }
  }
}
