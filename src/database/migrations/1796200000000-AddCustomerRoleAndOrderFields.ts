import { MigrationInterface, QueryRunner } from 'typeorm';

export class AddCustomerRoleAndOrderFields1796200000000 implements MigrationInterface {
  name = 'AddCustomerRoleAndOrderFields1796200000000';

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
    // 1. Allow nullable email on users for phone-registered CUSTOMER accounts
    await queryRunner.query(`ALTER TABLE \`users\` MODIFY COLUMN \`email\` VARCHAR(150) NULL`);

    // 2. Update chk_user_role CHECK constraint to include CUSTOMER
    if (await this.constraintExists(queryRunner, 'users', 'chk_user_role')) {
      await queryRunner.query(`ALTER TABLE \`users\` DROP CHECK \`chk_user_role\``);
    }
    await queryRunner.query(
      `ALTER TABLE \`users\` ADD CONSTRAINT \`chk_user_role\` CHECK (\`role\` IN ('ADMIN', 'DISPATCHER', 'DRIVER', 'CUSTOMER'))`,
    );

    // 3. Extend orders table without breaking existing orders
    if (!(await this.columnExists(queryRunner, 'orders', 'customer_id'))) {
      await queryRunner.query(`ALTER TABLE \`orders\` ADD COLUMN \`customer_id\` VARCHAR(36) NULL`);
    }
    if (!(await this.columnExists(queryRunner, 'orders', 'source'))) {
      await queryRunner.query(
        `ALTER TABLE \`orders\` ADD COLUMN \`source\` VARCHAR(20) NOT NULL DEFAULT 'ADMIN'`,
      );
    }
    if (!(await this.columnExists(queryRunner, 'orders', 'item_name'))) {
      await queryRunner.query(`ALTER TABLE \`orders\` ADD COLUMN \`item_name\` VARCHAR(255) NULL`);
    }
    if (!(await this.columnExists(queryRunner, 'orders', 'declared_value'))) {
      await queryRunner.query(
        `ALTER TABLE \`orders\` ADD COLUMN \`declared_value\` DECIMAL(12, 2) NOT NULL DEFAULT 0.00`,
      );
    }

    // 4. Indexes & FK for orders -> users (customer)
    if (!(await this.indexExists(queryRunner, 'orders', 'idx_orders_customer_id'))) {
      await queryRunner.query(
        `CREATE INDEX \`idx_orders_customer_id\` ON \`orders\` (\`customer_id\`)`,
      );
    }
    if (!(await this.indexExists(queryRunner, 'orders', 'idx_orders_source'))) {
      await queryRunner.query(`CREATE INDEX \`idx_orders_source\` ON \`orders\` (\`source\`)`);
    }
    if (!(await this.constraintExists(queryRunner, 'orders', 'fk_order_customer'))) {
      await queryRunner.query(
        `ALTER TABLE \`orders\` ADD CONSTRAINT \`fk_order_customer\` FOREIGN KEY (\`customer_id\`) REFERENCES \`users\` (\`id\`) ON DELETE SET NULL`,
      );
    }
  }

  public async down(queryRunner: QueryRunner): Promise<void> {
    // Safe rollback guard: refuse to revert chk_user_role if CUSTOMER accounts exist
    const customerCountRows = (await queryRunner.query(
      `SELECT COUNT(*) AS cnt FROM \`users\` WHERE \`role\` = 'CUSTOMER'`,
    )) as Array<{ cnt: number | string }>;
    const customerCount = Number(customerCountRows?.[0]?.cnt ?? 0);
    if (customerCount > 0) {
      throw new Error(
        `Unsafe rollback aborted: ${customerCount} CUSTOMER user(s) exist in 'users'. Clean up or reassign them before reverting 1796200000000.`,
      );
    }

    if (await this.constraintExists(queryRunner, 'orders', 'fk_order_customer')) {
      await queryRunner.query(`ALTER TABLE \`orders\` DROP FOREIGN KEY \`fk_order_customer\``);
    }
    if (await this.indexExists(queryRunner, 'orders', 'idx_orders_source')) {
      await queryRunner.query(`DROP INDEX \`idx_orders_source\` ON \`orders\``);
    }
    if (await this.indexExists(queryRunner, 'orders', 'idx_orders_customer_id')) {
      await queryRunner.query(`DROP INDEX \`idx_orders_customer_id\` ON \`orders\``);
    }
    if (await this.columnExists(queryRunner, 'orders', 'declared_value')) {
      await queryRunner.query(`ALTER TABLE \`orders\` DROP COLUMN \`declared_value\``);
    }
    if (await this.columnExists(queryRunner, 'orders', 'item_name')) {
      await queryRunner.query(`ALTER TABLE \`orders\` DROP COLUMN \`item_name\``);
    }
    if (await this.columnExists(queryRunner, 'orders', 'source')) {
      await queryRunner.query(`ALTER TABLE \`orders\` DROP COLUMN \`source\``);
    }
    if (await this.columnExists(queryRunner, 'orders', 'customer_id')) {
      await queryRunner.query(`ALTER TABLE \`orders\` DROP COLUMN \`customer_id\``);
    }

    if (await this.constraintExists(queryRunner, 'users', 'chk_user_role')) {
      await queryRunner.query(`ALTER TABLE \`users\` DROP CHECK \`chk_user_role\``);
    }
    await queryRunner.query(
      `ALTER TABLE \`users\` ADD CONSTRAINT \`chk_user_role\` CHECK (\`role\` IN ('ADMIN', 'DISPATCHER', 'DRIVER'))`,
    );
  }
}
