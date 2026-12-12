import { MigrationInterface, QueryRunner } from 'typeorm';

export class AddNationwideMultiHubTransfer1796400000000 implements MigrationInterface {
  name = 'AddNationwideMultiHubTransfer1796400000000';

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
       WHERE TABLE_SCHEMA = DATABASE() AND TABLE_NAME = ?
       LIMIT 1`,
      [table],
    );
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
    // 1. Add orders.current_depot_id + index + FK + backfill
    if (!(await this.columnExists(queryRunner, 'orders', 'current_depot_id'))) {
      await queryRunner.query(
        `ALTER TABLE \`orders\` ADD COLUMN \`current_depot_id\` VARCHAR(36) NULL AFTER \`pickup_depot_id\``,
      );
    }

    if (!(await this.indexExists(queryRunner, 'orders', 'idx_orders_current_depot'))) {
      await queryRunner.query(
        `CREATE INDEX \`idx_orders_current_depot\` ON \`orders\` (\`current_depot_id\`)`,
      );
    }

    if (!(await this.constraintExists(queryRunner, 'orders', 'fk_order_current_depot'))) {
      await queryRunner.query(`
        ALTER TABLE \`orders\`
        ADD CONSTRAINT \`fk_order_current_depot\`
        FOREIGN KEY (\`current_depot_id\`) REFERENCES \`depots\` (\`id\`) ON DELETE SET NULL
      `);
    }

    // Backfill existing in-hub / last-mile orders with their physical depot
    await queryRunner.query(`
      UPDATE \`orders\`
      SET \`current_depot_id\` = COALESCE(\`depot_id\`, \`pickup_depot_id\`)
      WHERE \`current_depot_id\` IS NULL
        AND \`status\` IN (
          'AT_HUB', 'NEW', 'ASSIGNED', 'IN_TRANSIT', 'RESCHEDULED',
          'DELIVERED', 'FAILED', 'RETURNING', 'RETURNED'
        )
    `);

    // 2. Extend orders.status & order_status_histories.status CHECK constraints
    if (await this.constraintExists(queryRunner, 'orders', 'chk_order_status')) {
      await queryRunner.query(`ALTER TABLE \`orders\` DROP CHECK \`chk_order_status\``);
    }
    await queryRunner.query(`
      ALTER TABLE \`orders\`
      ADD CONSTRAINT \`chk_order_status\` CHECK (\`status\` IN (
        'NEW', 'ASSIGNED', 'IN_TRANSIT', 'DELIVERED', 'FAILED', 'RESCHEDULED', 'CANCELLED',
        'CREATED', 'CONFIRMED', 'PICKUP_ASSIGNED', 'PICKING_UP', 'PICKED_UP', 'AT_HUB',
        'READY_FOR_TRANSFER', 'IN_TRANSFER', 'RETURNING', 'RETURNED'
      ))
    `);

    if (await this.constraintExists(queryRunner, 'order_status_histories', 'chk_history_status')) {
      await queryRunner.query(
        `ALTER TABLE \`order_status_histories\` DROP CHECK \`chk_history_status\``,
      );
    }
    await queryRunner.query(`
      ALTER TABLE \`order_status_histories\`
      ADD CONSTRAINT \`chk_history_status\` CHECK (\`status\` IN (
        'NEW', 'ASSIGNED', 'IN_TRANSIT', 'DELIVERED', 'FAILED', 'RESCHEDULED', 'CANCELLED',
        'CREATED', 'CONFIRMED', 'PICKUP_ASSIGNED', 'PICKING_UP', 'PICKED_UP', 'AT_HUB',
        'READY_FOR_TRANSFER', 'IN_TRANSFER', 'RETURNING', 'RETURNED'
      ))
    `);

    // 3. Create hub_transfers table
    if (!(await this.tableExists(queryRunner, 'hub_transfers'))) {
      await queryRunner.query(`
        CREATE TABLE \`hub_transfers\` (
          \`id\`            VARCHAR(36)  NOT NULL PRIMARY KEY,
          \`code\`          VARCHAR(50)  NOT NULL,
          \`from_depot_id\` VARCHAR(36)  NOT NULL,
          \`to_depot_id\`   VARCHAR(36)  NOT NULL,
          \`direction\`     VARCHAR(20)  NOT NULL DEFAULT 'FORWARD',
          \`vehicle_plate\` VARCHAR(30)  NULL,
          \`driver_name\`   VARCHAR(100) NULL,
          \`driver_phone\`  VARCHAR(20)  NULL,
          \`status\`        VARCHAR(20)  NOT NULL DEFAULT 'CREATED',
          \`note\`          TEXT         NULL,
          \`departed_at\`   TIMESTAMP    NULL     DEFAULT NULL,
          \`arrived_at\`    TIMESTAMP    NULL     DEFAULT NULL,
          \`created_by\`    VARCHAR(36)  NULL,
          \`created_at\`    TIMESTAMP    NOT NULL DEFAULT CURRENT_TIMESTAMP,
          \`updated_at\`    TIMESTAMP    NOT NULL DEFAULT CURRENT_TIMESTAMP ON UPDATE CURRENT_TIMESTAMP,
          CONSTRAINT \`uq_hub_transfers_code\` UNIQUE (\`code\`),
          INDEX \`idx_hub_transfers_status\` (\`status\`),
          INDEX \`idx_hub_transfers_route\` (\`from_depot_id\`, \`to_depot_id\`, \`status\`),
          CONSTRAINT \`fk_hub_transfer_from_depot\` FOREIGN KEY (\`from_depot_id\`) REFERENCES \`depots\` (\`id\`) ON DELETE RESTRICT,
          CONSTRAINT \`fk_hub_transfer_to_depot\`   FOREIGN KEY (\`to_depot_id\`)   REFERENCES \`depots\` (\`id\`) ON DELETE RESTRICT,
          CONSTRAINT \`fk_hub_transfer_created_by\` FOREIGN KEY (\`created_by\`)    REFERENCES \`users\`  (\`id\`) ON DELETE SET NULL,
          CONSTRAINT \`chk_hub_transfer_diff_hubs\` CHECK (\`from_depot_id\` <> \`to_depot_id\`),
          CONSTRAINT \`chk_hub_transfer_direction\` CHECK (\`direction\` IN ('FORWARD', 'RETURN')),
          CONSTRAINT \`chk_hub_transfer_status\`    CHECK (\`status\` IN ('CREATED', 'IN_TRANSIT', 'ARRIVED', 'CANCELLED'))
        ) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci
      `);
    }

    // 4. Create hub_transfer_items table (with partial-unique active_order_id guard)
    if (!(await this.tableExists(queryRunner, 'hub_transfer_items'))) {
      await queryRunner.query(`
        CREATE TABLE \`hub_transfer_items\` (
          \`id\`              VARCHAR(36) NOT NULL PRIMARY KEY,
          \`transfer_id\`     VARCHAR(36) NOT NULL,
          \`order_id\`        VARCHAR(36) NOT NULL,
          \`active_order_id\` VARCHAR(36) NULL,
          \`created_at\`      TIMESTAMP   NOT NULL DEFAULT CURRENT_TIMESTAMP,
          INDEX \`idx_hub_transfer_items_transfer\` (\`transfer_id\`),
          INDEX \`idx_hub_transfer_items_order\` (\`order_id\`),
          CONSTRAINT \`uq_hub_transfer_items_active_order\` UNIQUE (\`active_order_id\`),
          CONSTRAINT \`fk_hub_transfer_item_transfer\` FOREIGN KEY (\`transfer_id\`) REFERENCES \`hub_transfers\` (\`id\`) ON DELETE CASCADE,
          CONSTRAINT \`fk_hub_transfer_item_order\`    FOREIGN KEY (\`order_id\`)    REFERENCES \`orders\`        (\`id\`) ON DELETE CASCADE
        ) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci
      `);
    }

    // 5. Extend pricing_rules.zone_scope CHECK & seed 4 nationwide rules
    if (await this.constraintExists(queryRunner, 'pricing_rules', 'chk_pricing_zone_scope')) {
      await queryRunner.query(
        `ALTER TABLE \`pricing_rules\` DROP CHECK \`chk_pricing_zone_scope\``,
      );
    }
    await queryRunner.query(`
      ALTER TABLE \`pricing_rules\`
      ADD CONSTRAINT \`chk_pricing_zone_scope\` CHECK (
        \`zone_scope\` IN ('INTRA_CITY', 'INTER_ZONE', 'INTRA_REGION', 'INTER_REGION')
      )
    `);

    await queryRunner.query(`
      INSERT IGNORE INTO \`pricing_rules\` (
        \`id\`, \`code\`, \`name\`, \`service_type\`, \`zone_scope\`,
        \`base_weight_kg\`, \`base_distance_km\`, \`base_fee\`,
        \`extra_per_kg_fee\`, \`extra_per_km_fee\`,
        \`insurance_rate\`, \`insurance_threshold\`, \`return_fee_rate\`,
        \`max_distance_km\`, \`is_active\`
      ) VALUES
        ('prule000-0000-0000-0000-000000000005', 'STD_INTRA_REGION', 'Tiêu chuẩn Nội miền (Liên tỉnh cùng Miền)', 'STANDARD', 'INTRA_REGION', 2.00, 100.00, 32000.00, 6000.00, 50.00, 0.0050, 1000000.00, 0.5000, 5000.00, TRUE),
        ('prule000-0000-0000-0000-000000000006', 'EXP_INTRA_REGION', 'Hỏa tốc Nội miền (Liên tỉnh cùng Miền)', 'EXPRESS', 'INTRA_REGION', 2.00, 100.00, 45000.00, 9000.00, 80.00, 0.0050, 1000000.00, 0.5000, 5000.00, TRUE),
        ('prule000-0000-0000-0000-000000000007', 'STD_INTER_REGION', 'Tiêu chuẩn Liên miền (Bắc - Trung - Nam)', 'STANDARD', 'INTER_REGION', 2.00, 500.00, 42000.00, 8000.00, 30.00, 0.0050, 1000000.00, 0.5000, 5000.00, TRUE),
        ('prule000-0000-0000-0000-000000000008', 'EXP_INTER_REGION', 'Hỏa tốc Liên miền (Bắc - Trung - Nam)', 'EXPRESS', 'INTER_REGION', 2.00, 500.00, 62000.00, 12000.00, 50.00, 0.0050, 1000000.00, 0.5000, 5000.00, TRUE)
    `);

    // 6. Ensure 3 regions (North, Central, South) & nationwide depots exist idempotently
    await queryRunner.query(`
      INSERT IGNORE INTO \`regions\` (\`id\`, \`code\`, \`name\`, \`description\`) VALUES
        ('region00-0000-0000-0000-000000000001', 'SOUTH',   'Miền Nam',   'Vùng vận hành Miền Nam (TP.HCM, Cần Thơ & các tỉnh phía Nam)'),
        ('region00-0000-0000-0000-000000000002', 'CENTRAL', 'Miền Trung', 'Vùng vận hành Miền Trung & Tây Nguyên (Đà Nẵng, Nha Trang, Gia Lai)'),
        ('region00-0000-0000-0000-000000000003', 'NORTH',   'Miền Bắc',   'Vùng vận hành Miền Bắc (Hà Nội & các tỉnh phía Bắc)')
    `);

    await queryRunner.query(`
      INSERT IGNORE INTO \`depots\` (\`id\`, \`region_id\`, \`name\`, \`address\`, \`latitude\`, \`longitude\`, \`capacity\`, \`contact_phone\`) VALUES
        ('depot000-0000-0000-0000-000000000006', 'region00-0000-0000-0000-000000000003', 'Hub Hà Nội - Cầu Giấy',    '120 Xuân Thủy, Quận Cầu Giấy, TP. Hà Nội',         21.0368000, 105.7826000, 2000, '02438000106'),
        ('depot000-0000-0000-0000-000000000007', 'region00-0000-0000-0000-000000000002', 'Hub Đà Nẵng - Hải Châu',   '88 Nguyễn Văn Linh, Quận Hải Châu, TP. Đà Nẵng',   16.0604000, 108.2165000, 1500, '02368000107'),
        ('depot000-0000-0000-0000-000000000008', 'region00-0000-0000-0000-000000000002', 'Hub Nha Trang - Khánh Hòa','42 Thái Nguyên, TP. Nha Trang, Khánh Hòa',         12.2451000, 109.1886000, 1000, '02588000108'),
        ('depot000-0000-0000-0000-000000000009', 'region00-0000-0000-0000-000000000002', 'Hub Gia Lai - Pleiku',     '156 Hùng Vương, TP. Pleiku, Gia Lai',              13.9833000, 108.0000000, 1000, '02698000109'),
        ('depot000-0000-0000-0000-000000000010', 'region00-0000-0000-0000-000000000001', 'Hub Cần Thơ - Ninh Kiều',  '209 Đường 30/4, Quận Ninh Kiều, TP. Cần Thơ',      10.0299000, 105.7706000, 1200, '02928000110')
    `);

    // 7. Composite performance indexes for nationwide multi-hub filtering & timeline queries
    if (!(await this.indexExists(queryRunner, 'orders', 'idx_orders_current_depot_status'))) {
      await queryRunner.query(
        `CREATE INDEX \`idx_orders_current_depot_status\` ON \`orders\` (\`current_depot_id\`, \`status\`)`,
      );
    }
    if (!(await this.indexExists(queryRunner, 'orders', 'idx_orders_pickup_depot_status'))) {
      await queryRunner.query(
        `CREATE INDEX \`idx_orders_pickup_depot_status\` ON \`orders\` (\`pickup_depot_id\`, \`status\`)`,
      );
    }
    if (!(await this.indexExists(queryRunner, 'orders', 'idx_orders_depot_status'))) {
      await queryRunner.query(
        `CREATE INDEX \`idx_orders_depot_status\` ON \`orders\` (\`depot_id\`, \`status\`)`,
      );
    }
    if (!(await this.indexExists(queryRunner, 'hub_transfers', 'idx_hub_transfers_status_route'))) {
      await queryRunner.query(
        `CREATE INDEX \`idx_hub_transfers_status_route\` ON \`hub_transfers\` (\`status\`, \`from_depot_id\`, \`to_depot_id\`)`,
      );
    }
    if (!(await this.indexExists(queryRunner, 'order_status_histories', 'idx_osh_order_created'))) {
      await queryRunner.query(
        `CREATE INDEX \`idx_osh_order_created\` ON \`order_status_histories\` (\`order_id\`, \`timestamp\`)`,
      );
    }
  }

  public async down(queryRunner: QueryRunner): Promise<void> {
    if (await this.indexExists(queryRunner, 'order_status_histories', 'idx_osh_order_created')) {
      await queryRunner.query(`DROP INDEX \`idx_osh_order_created\` ON \`order_status_histories\``);
    }
    if (await this.indexExists(queryRunner, 'orders', 'idx_orders_depot_status')) {
      await queryRunner.query(`DROP INDEX \`idx_orders_depot_status\` ON \`orders\``);
    }
    if (await this.indexExists(queryRunner, 'orders', 'idx_orders_pickup_depot_status')) {
      await queryRunner.query(`DROP INDEX \`idx_orders_pickup_depot_status\` ON \`orders\``);
    }
    if (await this.indexExists(queryRunner, 'orders', 'idx_orders_current_depot_status')) {
      await queryRunner.query(`DROP INDEX \`idx_orders_current_depot_status\` ON \`orders\``);
    }
    if (await this.indexExists(queryRunner, 'hub_transfers', 'idx_hub_transfers_status_route')) {
      await queryRunner.query(`DROP INDEX \`idx_hub_transfers_status_route\` ON \`hub_transfers\``);
    }

    if (await this.tableExists(queryRunner, 'hub_transfer_items')) {
      await queryRunner.query(`DROP TABLE \`hub_transfer_items\``);
    }
    if (await this.tableExists(queryRunner, 'hub_transfers')) {
      await queryRunner.query(`DROP TABLE \`hub_transfers\``);
    }

    await queryRunner.query(`
      DELETE FROM \`pricing_rules\`
      WHERE \`code\` IN ('STD_INTRA_REGION', 'EXP_INTRA_REGION', 'STD_INTER_REGION', 'EXP_INTER_REGION')
    `);

    if (await this.constraintExists(queryRunner, 'pricing_rules', 'chk_pricing_zone_scope')) {
      await queryRunner.query(
        `ALTER TABLE \`pricing_rules\` DROP CHECK \`chk_pricing_zone_scope\``,
      );
      await queryRunner.query(`
        ALTER TABLE \`pricing_rules\`
        ADD CONSTRAINT \`chk_pricing_zone_scope\` CHECK (
          \`zone_scope\` IN ('INTRA_CITY', 'INTER_ZONE', 'INTER_REGION')
        )
      `);
    }

    await queryRunner.query(`
      UPDATE \`orders\`
      SET \`status\` = 'AT_HUB'
      WHERE \`status\` IN ('READY_FOR_TRANSFER', 'IN_TRANSFER')
    `);
    await queryRunner.query(`
      DELETE FROM \`order_status_histories\`
      WHERE \`status\` IN ('READY_FOR_TRANSFER', 'IN_TRANSFER')
    `);

    if (await this.constraintExists(queryRunner, 'orders', 'chk_order_status')) {
      await queryRunner.query(`ALTER TABLE \`orders\` DROP CHECK \`chk_order_status\``);
      await queryRunner.query(`
        ALTER TABLE \`orders\`
        ADD CONSTRAINT \`chk_order_status\` CHECK (\`status\` IN (
          'NEW', 'ASSIGNED', 'IN_TRANSIT', 'DELIVERED', 'FAILED', 'RESCHEDULED', 'CANCELLED',
          'CREATED', 'CONFIRMED', 'PICKUP_ASSIGNED', 'PICKING_UP', 'PICKED_UP', 'AT_HUB', 'RETURNING', 'RETURNED'
        ))
      `);
    }

    if (await this.constraintExists(queryRunner, 'order_status_histories', 'chk_history_status')) {
      await queryRunner.query(
        `ALTER TABLE \`order_status_histories\` DROP CHECK \`chk_history_status\``,
      );
      await queryRunner.query(`
        ALTER TABLE \`order_status_histories\`
        ADD CONSTRAINT \`chk_history_status\` CHECK (\`status\` IN (
          'NEW', 'ASSIGNED', 'IN_TRANSIT', 'DELIVERED', 'FAILED', 'RESCHEDULED', 'CANCELLED',
          'CREATED', 'CONFIRMED', 'PICKUP_ASSIGNED', 'PICKING_UP', 'PICKED_UP', 'AT_HUB', 'RETURNING', 'RETURNED'
        ))
      `);
    }

    if (await this.constraintExists(queryRunner, 'orders', 'fk_order_current_depot')) {
      await queryRunner.query(`ALTER TABLE \`orders\` DROP FOREIGN KEY \`fk_order_current_depot\``);
    }
    if (await this.indexExists(queryRunner, 'orders', 'idx_orders_current_depot')) {
      await queryRunner.query(`DROP INDEX \`idx_orders_current_depot\` ON \`orders\``);
    }
    if (await this.columnExists(queryRunner, 'orders', 'current_depot_id')) {
      await queryRunner.query(`ALTER TABLE \`orders\` DROP COLUMN \`current_depot_id\``);
    }
  }
}
