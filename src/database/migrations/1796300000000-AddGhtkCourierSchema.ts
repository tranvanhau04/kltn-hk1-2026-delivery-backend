import { MigrationInterface, QueryRunner } from 'typeorm';

export class AddGhtkCourierSchema1796300000000 implements MigrationInterface {
  name = 'AddGhtkCourierSchema1796300000000';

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
    // -------------------------------------------------------------------------
    // 1. Create pricing_rules (referenced by orders.pricing_rule_id)
    // -------------------------------------------------------------------------
    if (!(await this.tableExists(queryRunner, 'pricing_rules'))) {
      await queryRunner.query(`
        CREATE TABLE \`pricing_rules\` (
          \`id\`                  VARCHAR(36)    NOT NULL PRIMARY KEY,
          \`code\`                VARCHAR(50)    NOT NULL,
          \`name\`                VARCHAR(150)   NOT NULL,
          \`service_type\`        VARCHAR(20)    NOT NULL,
          \`zone_scope\`          VARCHAR(20)    NOT NULL,
          \`base_weight_kg\`      DECIMAL(8, 2)  NOT NULL DEFAULT 2.00,
          \`base_distance_km\`    DECIMAL(8, 2)  NOT NULL DEFAULT 5.00,
          \`base_fee\`            DECIMAL(12, 2) NOT NULL,
          \`extra_per_kg_fee\`    DECIMAL(12, 2) NOT NULL DEFAULT 0.00,
          \`extra_per_km_fee\`    DECIMAL(12, 2) NOT NULL DEFAULT 0.00,
          \`insurance_rate\`      DECIMAL(6, 4)  NOT NULL DEFAULT 0.0050,
          \`insurance_threshold\` DECIMAL(12, 2) NOT NULL DEFAULT 1000000.00,
          \`return_fee_rate\`     DECIMAL(5, 4)  NOT NULL DEFAULT 0.5000,
          \`max_distance_km\`     DECIMAL(8, 2)  NOT NULL DEFAULT 50.00,
          \`is_active\`           BOOLEAN        NOT NULL DEFAULT TRUE,
          \`effective_from\`      TIMESTAMP      NOT NULL DEFAULT CURRENT_TIMESTAMP,
          \`effective_to\`        TIMESTAMP      NULL     DEFAULT NULL,
          \`created_at\`          TIMESTAMP      NOT NULL DEFAULT CURRENT_TIMESTAMP,
          \`updated_at\`          TIMESTAMP      NOT NULL DEFAULT CURRENT_TIMESTAMP ON UPDATE CURRENT_TIMESTAMP,
          CONSTRAINT \`uq_pricing_rule_code\` UNIQUE (\`code\`),
          INDEX \`idx_pricing_rules_lookup\` (\`service_type\`, \`zone_scope\`, \`is_active\`, \`effective_from\`, \`effective_to\`),
          CONSTRAINT \`chk_pricing_service_type\` CHECK (\`service_type\` IN ('STANDARD', 'EXPRESS')),
          CONSTRAINT \`chk_pricing_zone_scope\` CHECK (\`zone_scope\` IN ('INTRA_CITY', 'INTER_ZONE', 'INTER_REGION')),
          CONSTRAINT \`chk_pricing_non_neg\` CHECK (
            \`base_weight_kg\` >= 0 AND \`base_distance_km\` >= 0 AND \`base_fee\` >= 0
            AND \`extra_per_kg_fee\` >= 0 AND \`extra_per_km_fee\` >= 0
            AND \`insurance_rate\` >= 0 AND \`insurance_threshold\` >= 0
            AND \`return_fee_rate\` BETWEEN 0 AND 1
            AND \`max_distance_km\` > 0
          )
        ) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci
      `);
    }

    // -------------------------------------------------------------------------
    // 2. Create customer_addresses (Address Book with DB-enforced single default & soft delete)
    // -------------------------------------------------------------------------
    if (!(await this.tableExists(queryRunner, 'customer_addresses'))) {
      await queryRunner.query(`
        CREATE TABLE \`customer_addresses\` (
          \`id\`                         VARCHAR(36)    NOT NULL PRIMARY KEY,
          \`customer_id\`                VARCHAR(36)    NOT NULL,
          \`label\`                      VARCHAR(100)   NOT NULL,
          \`contact_name\`               VARCHAR(100)   NOT NULL,
          \`contact_phone\`              VARCHAR(20)    NOT NULL,
          \`address_line\`               TEXT           NOT NULL,
          \`ward\`                       VARCHAR(100)   NULL,
          \`district\`                   VARCHAR(100)   NULL,
          \`city\`                       VARCHAR(100)   NULL,
          \`latitude\`                   DECIMAL(10, 7) NOT NULL,
          \`longitude\`                  DECIMAL(10, 7) NOT NULL,
          \`type\`                       VARCHAR(20)    NOT NULL DEFAULT 'BOTH',
          \`is_default\`                 BOOLEAN        NOT NULL DEFAULT FALSE,
          \`active_default_customer_id\` VARCHAR(36)    NULL,
          \`deleted_at\`                 TIMESTAMP      NULL     DEFAULT NULL,
          \`created_at\`                 TIMESTAMP      NOT NULL DEFAULT CURRENT_TIMESTAMP,
          \`updated_at\`                 TIMESTAMP      NOT NULL DEFAULT CURRENT_TIMESTAMP ON UPDATE CURRENT_TIMESTAMP,
          CONSTRAINT \`fk_cust_addr_user\` FOREIGN KEY (\`customer_id\`) REFERENCES \`users\` (\`id\`) ON DELETE CASCADE,
          CONSTRAINT \`uq_cust_addr_active_default\` UNIQUE (\`active_default_customer_id\`),
          INDEX \`idx_cust_addr_customer_default\` (\`customer_id\`, \`is_default\`),
          CONSTRAINT \`chk_cust_addr_lat\` CHECK (\`latitude\` BETWEEN -90 AND 90),
          CONSTRAINT \`chk_cust_addr_lng\` CHECK (\`longitude\` BETWEEN -180 AND 180),
          CONSTRAINT \`chk_cust_addr_type\` CHECK (\`type\` IN ('PICKUP', 'DELIVERY', 'BOTH')),
          CONSTRAINT \`chk_cust_addr_active_default\` CHECK (
            (\`is_default\` = 1 AND \`deleted_at\` IS NULL AND \`active_default_customer_id\` IS NOT NULL)
            OR (\`is_default\` = 0 AND \`active_default_customer_id\` IS NULL)
          )
        ) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci
      `);
    }

    // -------------------------------------------------------------------------
    // 3. Extend orders & order_status_histories (preserve 7 legacy statuses + add 8 GHTK statuses)
    // -------------------------------------------------------------------------
    await queryRunner.query(
      `ALTER TABLE \`orders\` MODIFY COLUMN \`status\` VARCHAR(30) NOT NULL DEFAULT 'NEW'`,
    );
    await queryRunner.query(
      `ALTER TABLE \`order_status_histories\` MODIFY COLUMN \`status\` VARCHAR(30) NOT NULL`,
    );

    if (await this.constraintExists(queryRunner, 'orders', 'chk_order_status')) {
      await queryRunner.query(`ALTER TABLE \`orders\` DROP CHECK \`chk_order_status\``);
    }
    await queryRunner.query(`
      ALTER TABLE \`orders\`
      ADD CONSTRAINT \`chk_order_status\` CHECK (\`status\` IN (
        'NEW', 'ASSIGNED', 'IN_TRANSIT', 'DELIVERED', 'FAILED', 'RESCHEDULED', 'CANCELLED',
        'CREATED', 'CONFIRMED', 'PICKUP_ASSIGNED', 'PICKING_UP', 'PICKED_UP', 'AT_HUB', 'RETURNING', 'RETURNED'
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
        'CREATED', 'CONFIRMED', 'PICKUP_ASSIGNED', 'PICKING_UP', 'PICKED_UP', 'AT_HUB', 'RETURNING', 'RETURNED'
      ))
    `);

    // Ensure delivery_fee exists and is non-null with default 25000.00
    if (!(await this.columnExists(queryRunner, 'orders', 'delivery_fee'))) {
      await queryRunner.query(
        `ALTER TABLE \`orders\` ADD COLUMN \`delivery_fee\` DECIMAL(12, 2) NOT NULL DEFAULT 25000.00`,
      );
    } else {
      await queryRunner.query(
        `UPDATE \`orders\` SET \`delivery_fee\` = 25000.00 WHERE \`delivery_fee\` IS NULL`,
      );
      await queryRunner.query(
        `ALTER TABLE \`orders\` MODIFY COLUMN \`delivery_fee\` DECIMAL(12, 2) NOT NULL DEFAULT 25000.00`,
      );
    }

    const orderColumns: Array<[string, string]> = [
      ['pickup_method', `VARCHAR(20) NOT NULL DEFAULT 'DROP_OFF_AT_HUB'`],
      ['pickup_address', `TEXT NULL`],
      ['pickup_latitude', `DECIMAL(10, 7) NULL`],
      ['pickup_longitude', `DECIMAL(10, 7) NULL`],
      ['pickup_depot_id', `VARCHAR(36) NULL`],
      ['pickup_driver_id', `VARCHAR(36) NULL`],
      ['picked_up_at', `TIMESTAMP NULL DEFAULT NULL`],
      ['hub_arrived_at', `TIMESTAMP NULL DEFAULT NULL`],
      ['service_type', `VARCHAR(20) NOT NULL DEFAULT 'STANDARD'`],
      ['fee_payer', `VARCHAR(20) NOT NULL DEFAULT 'SENDER'`],
      ['return_reason', `TEXT NULL`],
      ['pricing_rule_id', `VARCHAR(36) NULL`],
      ['pricing_snapshot', `JSON NULL`],
      ['insurance_fee', `DECIMAL(12, 2) NOT NULL DEFAULT 0.00`],
      ['driver_collect_amount', `DECIMAL(12, 2) NOT NULL DEFAULT 0.00`],
      ['cod_settlement_status', `VARCHAR(32) NOT NULL DEFAULT 'NONE'`],
      ['shortfall_amount', `DECIMAL(12, 2) NOT NULL DEFAULT 0.00`],
      ['shortfall_resolution', `VARCHAR(30) NULL`],
      ['shortfall_resolved_by', `VARCHAR(36) NULL`],
      ['shortfall_resolved_at', `TIMESTAMP NULL DEFAULT NULL`],
      ['shortfall_resolution_note', `TEXT NULL`],
      ['driver_debt_amount', `DECIMAL(12, 2) NOT NULL DEFAULT 0.00`],
      ['settled_shop_cod_amount', `DECIMAL(12, 2) NULL`],
      ['platform_fee_collected', `DECIMAL(12, 2) NULL`],
    ];

    for (const [colName, colDef] of orderColumns) {
      if (!(await this.columnExists(queryRunner, 'orders', colName))) {
        await queryRunner.query(`ALTER TABLE \`orders\` ADD COLUMN \`${colName}\` ${colDef}`);
      }
    }

    // Indexes on orders
    if (!(await this.indexExists(queryRunner, 'orders', 'idx_orders_pickup_depot'))) {
      await queryRunner.query(
        `CREATE INDEX \`idx_orders_pickup_depot\` ON \`orders\` (\`pickup_depot_id\`)`,
      );
    }
    if (!(await this.indexExists(queryRunner, 'orders', 'idx_orders_cod_settlement'))) {
      await queryRunner.query(
        `CREATE INDEX \`idx_orders_cod_settlement\` ON \`orders\` (\`customer_id\`, \`cod_settlement_status\`)`,
      );
    }
    if (!(await this.indexExists(queryRunner, 'orders', 'idx_orders_status_source'))) {
      await queryRunner.query(
        `CREATE INDEX \`idx_orders_status_source\` ON \`orders\` (\`status\`, \`source\`)`,
      );
    }

    // FKs on orders (keep legacy depot_id untouched)
    if (!(await this.constraintExists(queryRunner, 'orders', 'fk_order_pickup_depot'))) {
      await queryRunner.query(`
        ALTER TABLE \`orders\`
        ADD CONSTRAINT \`fk_order_pickup_depot\`
        FOREIGN KEY (\`pickup_depot_id\`) REFERENCES \`depots\` (\`id\`) ON DELETE SET NULL
      `);
    }
    if (!(await this.constraintExists(queryRunner, 'orders', 'fk_order_pickup_driver'))) {
      await queryRunner.query(`
        ALTER TABLE \`orders\`
        ADD CONSTRAINT \`fk_order_pickup_driver\`
        FOREIGN KEY (\`pickup_driver_id\`) REFERENCES \`drivers\` (\`user_id\`) ON DELETE SET NULL
      `);
    }
    if (!(await this.constraintExists(queryRunner, 'orders', 'fk_order_pricing_rule'))) {
      await queryRunner.query(`
        ALTER TABLE \`orders\`
        ADD CONSTRAINT \`fk_order_pricing_rule\`
        FOREIGN KEY (\`pricing_rule_id\`) REFERENCES \`pricing_rules\` (\`id\`) ON DELETE SET NULL
      `);
    }
    if (!(await this.constraintExists(queryRunner, 'orders', 'fk_order_shortfall_resolver'))) {
      await queryRunner.query(`
        ALTER TABLE \`orders\`
        ADD CONSTRAINT \`fk_order_shortfall_resolver\`
        FOREIGN KEY (\`shortfall_resolved_by\`) REFERENCES \`users\` (\`id\`) ON DELETE SET NULL
      `);
    }

    // CHECK constraints on orders
    const orderChecks: Array<[string, string]> = [
      ['chk_order_pickup_method', `\`pickup_method\` IN ('DOOR_PICKUP', 'DROP_OFF_AT_HUB')`],
      ['chk_order_service_type', `\`service_type\` IN ('STANDARD', 'EXPRESS')`],
      ['chk_order_fee_payer', `\`fee_payer\` IN ('SENDER', 'RECEIVER')`],
      [
        'chk_order_cod_settlement_status',
        `\`cod_settlement_status\` IN ('NONE', 'PENDING_COLLECTION', 'COLLECTED_BY_DRIVER', 'SHORTFALL_PENDING_REVIEW', 'RECONCILED_AT_HUB', 'RETURN_FEE_PENDING', 'PAYOUT_PROCESSING', 'PAID_TO_SENDER', 'SETTLED_BY_OFFSET')`,
      ],
      [
        'chk_order_shortfall_resolution',
        `\`shortfall_resolution\` IS NULL OR \`shortfall_resolution\` IN ('DRIVER_DEBT_CONFIRMED', 'ADJUST_SHOP_COD')`,
      ],
      [
        'chk_order_amounts_non_neg',
        `\`delivery_fee\` >= 0 AND \`insurance_fee\` >= 0 AND \`driver_collect_amount\` >= 0 AND \`shortfall_amount\` >= 0 AND \`driver_debt_amount\` >= 0`,
      ],
    ];

    for (const [chkName, chkExpr] of orderChecks) {
      if (!(await this.constraintExists(queryRunner, 'orders', chkName))) {
        await queryRunner.query(
          `ALTER TABLE \`orders\` ADD CONSTRAINT \`${chkName}\` CHECK (${chkExpr})`,
        );
      }
    }

    // -------------------------------------------------------------------------
    // 4. Create pickup_tasks (Canonical 7 PickupTaskStatus + active_order_id UNIQUE)
    // -------------------------------------------------------------------------
    if (!(await this.tableExists(queryRunner, 'pickup_tasks'))) {
      await queryRunner.query(`
        CREATE TABLE \`pickup_tasks\` (
          \`id\`               VARCHAR(36) NOT NULL PRIMARY KEY,
          \`order_id\`         VARCHAR(36) NOT NULL,
          \`active_order_id\`  VARCHAR(36) NULL,
          \`driver_id\`        VARCHAR(36) NOT NULL,
          \`target_hub_id\`    VARCHAR(36) NOT NULL,
          \`assigned_by\`      VARCHAR(36) NULL,
          \`status\`           VARCHAR(30) NOT NULL DEFAULT 'ASSIGNED',
          \`pickup_photo_url\` TEXT        NULL,
          \`failure_reason\`   TEXT        NULL,
          \`assigned_at\`      TIMESTAMP   NOT NULL DEFAULT CURRENT_TIMESTAMP,
          \`started_at\`       TIMESTAMP   NULL     DEFAULT NULL,
          \`picked_up_at\`     TIMESTAMP   NULL     DEFAULT NULL,
          \`handed_over_at\`   TIMESTAMP   NULL     DEFAULT NULL,
          \`completed_at\`     TIMESTAMP   NULL     DEFAULT NULL,
          \`created_at\`       TIMESTAMP   NOT NULL DEFAULT CURRENT_TIMESTAMP,
          \`updated_at\`       TIMESTAMP   NOT NULL DEFAULT CURRENT_TIMESTAMP ON UPDATE CURRENT_TIMESTAMP,
          CONSTRAINT \`fk_pickup_order\` FOREIGN KEY (\`order_id\`) REFERENCES \`orders\` (\`id\`) ON DELETE RESTRICT,
          CONSTRAINT \`fk_pickup_driver\` FOREIGN KEY (\`driver_id\`) REFERENCES \`drivers\` (\`user_id\`) ON DELETE RESTRICT,
          CONSTRAINT \`fk_pickup_hub\` FOREIGN KEY (\`target_hub_id\`) REFERENCES \`depots\` (\`id\`) ON DELETE RESTRICT,
          CONSTRAINT \`fk_pickup_dispatcher\` FOREIGN KEY (\`assigned_by\`) REFERENCES \`users\` (\`id\`) ON DELETE SET NULL,
          CONSTRAINT \`uq_pickup_tasks_active_order\` UNIQUE (\`active_order_id\`),
          INDEX \`idx_pickup_order\` (\`order_id\`),
          INDEX \`idx_pickup_driver_status\` (\`driver_id\`, \`status\`),
          INDEX \`idx_pickup_hub_status\` (\`target_hub_id\`, \`status\`),
          CONSTRAINT \`chk_pickup_task_status\` CHECK (\`status\` IN ('ASSIGNED', 'PICKING_UP', 'PICKED_UP', 'HANDOVER_PENDING', 'COMPLETED', 'FAILED', 'CANCELLED')),
          CONSTRAINT \`chk_pickup_active_order\` CHECK (
            (\`status\` IN ('ASSIGNED', 'PICKING_UP', 'PICKED_UP', 'HANDOVER_PENDING') AND \`active_order_id\` IS NOT NULL AND \`active_order_id\` = \`order_id\`)
            OR (\`status\` IN ('COMPLETED', 'FAILED', 'CANCELLED') AND \`active_order_id\` IS NULL)
          )
        ) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci
      `);
    }

    // -------------------------------------------------------------------------
    // 5. Create cod_payouts (with active_customer_id UNIQUE to prevent double debt deduction)
    // -------------------------------------------------------------------------
    if (!(await this.tableExists(queryRunner, 'cod_payouts'))) {
      await queryRunner.query(`
        CREATE TABLE \`cod_payouts\` (
          \`id\`                            VARCHAR(36)    NOT NULL PRIMARY KEY,
          \`code\`                          VARCHAR(50)    NOT NULL,
          \`customer_id\`                   VARCHAR(36)    NOT NULL,
          \`active_customer_id\`            VARCHAR(36)    NULL,
          \`status\`                        VARCHAR(30)    NOT NULL DEFAULT 'DRAFT',
          \`total_orders\`                  INT            NOT NULL DEFAULT 0,
          \`total_cod_collected\`           DECIMAL(12, 2) NOT NULL DEFAULT 0.00,
          \`total_shipping_fee\`            DECIMAL(12, 2) NOT NULL DEFAULT 0.00,
          \`total_return_fee\`              DECIMAL(12, 2) NOT NULL DEFAULT 0.00,
          \`gross_period_net\`              DECIMAL(12, 2) NOT NULL DEFAULT 0.00,
          \`previous_debt_brought_forward\` DECIMAL(12, 2) NOT NULL DEFAULT 0.00,
          \`debt_deducted_amount\`          DECIMAL(12, 2) NOT NULL DEFAULT 0.00,
          \`new_debt_carried_forward\`      DECIMAL(12, 2) NOT NULL DEFAULT 0.00,
          \`net_payout_amount\`             DECIMAL(12, 2) NOT NULL DEFAULT 0.00,
          \`bank_name\`                     VARCHAR(100)   NULL,
          \`bank_account_no\`               VARCHAR(50)    NULL,
          \`bank_account_holder\`           VARCHAR(100)   NULL,
          \`payment_reference\`             VARCHAR(100)   NULL,
          \`cancelled_reason\`              TEXT           NULL,
          \`created_by\`                    VARCHAR(36)    NULL,
          \`confirmed_by\`                  VARCHAR(36)    NULL,
          \`confirmed_at\`                  TIMESTAMP      NULL     DEFAULT NULL,
          \`paid_at\`                       TIMESTAMP      NULL     DEFAULT NULL,
          \`created_at\`                    TIMESTAMP      NOT NULL DEFAULT CURRENT_TIMESTAMP,
          \`updated_at\`                    TIMESTAMP      NOT NULL DEFAULT CURRENT_TIMESTAMP ON UPDATE CURRENT_TIMESTAMP,
          CONSTRAINT \`fk_cod_payout_customer\` FOREIGN KEY (\`customer_id\`) REFERENCES \`users\` (\`id\`) ON DELETE RESTRICT,
          CONSTRAINT \`fk_cod_payout_creator\` FOREIGN KEY (\`created_by\`) REFERENCES \`users\` (\`id\`) ON DELETE SET NULL,
          CONSTRAINT \`fk_cod_payout_confirmer\` FOREIGN KEY (\`confirmed_by\`) REFERENCES \`users\` (\`id\`) ON DELETE SET NULL,
          CONSTRAINT \`uq_cod_payouts_code\` UNIQUE (\`code\`),
          CONSTRAINT \`uq_cod_payouts_active_customer\` UNIQUE (\`active_customer_id\`),
          INDEX \`idx_cod_payouts_customer_status\` (\`customer_id\`, \`status\`),
          INDEX \`idx_cod_payouts_created_at\` (\`created_at\`),
          CONSTRAINT \`chk_cod_payout_status\` CHECK (\`status\` IN ('DRAFT', 'CONFIRMED', 'PAID', 'SETTLED_DEBT_OFFSET', 'DEBT_CARRIED_FORWARD', 'CANCELLED')),
          CONSTRAINT \`chk_cod_payout_active_customer\` CHECK (
            (\`status\` IN ('DRAFT', 'CONFIRMED') AND \`active_customer_id\` IS NOT NULL AND \`active_customer_id\` = \`customer_id\`)
            OR (\`status\` IN ('PAID', 'SETTLED_DEBT_OFFSET', 'DEBT_CARRIED_FORWARD', 'CANCELLED') AND \`active_customer_id\` IS NULL)
          ),
          CONSTRAINT \`chk_cod_payout_non_neg\` CHECK (
            \`total_orders\` >= 0 AND \`total_cod_collected\` >= 0 AND \`total_shipping_fee\` >= 0
            AND \`total_return_fee\` >= 0 AND \`previous_debt_brought_forward\` >= 0
            AND \`debt_deducted_amount\` >= 0 AND \`new_debt_carried_forward\` >= 0
            AND \`net_payout_amount\` >= 0
          )
        ) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci
      `);
    }

    // -------------------------------------------------------------------------
    // 6. Create cod_payout_items (with active_order_id UNIQUE preserving CANCELLED audit trail)
    // -------------------------------------------------------------------------
    if (!(await this.tableExists(queryRunner, 'cod_payout_items'))) {
      await queryRunner.query(`
        CREATE TABLE \`cod_payout_items\` (
          \`id\`                      VARCHAR(36)    NOT NULL PRIMARY KEY,
          \`payout_id\`               VARCHAR(36)    NOT NULL,
          \`order_id\`                VARCHAR(36)    NOT NULL,
          \`active_order_id\`         VARCHAR(36)    NULL,
          \`order_status_snapshot\`   VARCHAR(30)    NOT NULL,
          \`cod_amount_snapshot\`     DECIMAL(12, 2) NOT NULL DEFAULT 0.00,
          \`settled_shop_cod_amount\` DECIMAL(12, 2) NOT NULL DEFAULT 0.00,
          \`shipping_fee_deducted\`   DECIMAL(12, 2) NOT NULL DEFAULT 0.00,
          \`return_fee_deducted\`     DECIMAL(12, 2) NOT NULL DEFAULT 0.00,
          \`net_item_amount\`         DECIMAL(12, 2) NOT NULL DEFAULT 0.00,
          \`created_at\`              TIMESTAMP      NOT NULL DEFAULT CURRENT_TIMESTAMP,
          CONSTRAINT \`fk_payout_item_payout\` FOREIGN KEY (\`payout_id\`) REFERENCES \`cod_payouts\` (\`id\`) ON DELETE CASCADE,
          CONSTRAINT \`fk_payout_item_order\` FOREIGN KEY (\`order_id\`) REFERENCES \`orders\` (\`id\`) ON DELETE RESTRICT,
          CONSTRAINT \`uq_payout_items_active_order\` UNIQUE (\`active_order_id\`),
          INDEX \`idx_payout_items_payout\` (\`payout_id\`),
          INDEX \`idx_payout_items_order\` (\`order_id\`),
          CONSTRAINT \`chk_payout_item_non_neg\` CHECK (
            \`cod_amount_snapshot\` >= 0 AND \`settled_shop_cod_amount\` >= 0
            AND \`shipping_fee_deducted\` >= 0 AND \`return_fee_deducted\` >= 0
          ),
          CONSTRAINT \`chk_payout_item_active_match\` CHECK (\`active_order_id\` IS NULL OR \`active_order_id\` = \`order_id\`)
        ) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci
      `);
    }

    // -------------------------------------------------------------------------
    // 7. Create shop_debt_ledgers (Immutable append-only Shop debt ledger)
    // -------------------------------------------------------------------------
    if (!(await this.tableExists(queryRunner, 'shop_debt_ledgers'))) {
      await queryRunner.query(`
        CREATE TABLE \`shop_debt_ledgers\` (
          \`id\`             VARCHAR(36)    NOT NULL PRIMARY KEY,
          \`customer_id\`    VARCHAR(36)    NOT NULL,
          \`payout_id\`      VARCHAR(36)    NULL,
          \`entry_type\`     VARCHAR(30)    NOT NULL,
          \`amount\`         DECIMAL(12, 2) NOT NULL,
          \`balance_after\`  DECIMAL(12, 2) NOT NULL,
          \`reference_code\` VARCHAR(100)   NULL,
          \`note\`           TEXT           NULL,
          \`created_by\`     VARCHAR(36)    NULL,
          \`created_at\`     TIMESTAMP      NOT NULL DEFAULT CURRENT_TIMESTAMP,
          CONSTRAINT \`fk_shop_debt_customer\` FOREIGN KEY (\`customer_id\`) REFERENCES \`users\` (\`id\`) ON DELETE RESTRICT,
          CONSTRAINT \`fk_shop_debt_payout\` FOREIGN KEY (\`payout_id\`) REFERENCES \`cod_payouts\` (\`id\`) ON DELETE SET NULL,
          CONSTRAINT \`fk_shop_debt_creator\` FOREIGN KEY (\`created_by\`) REFERENCES \`users\` (\`id\`) ON DELETE SET NULL,
          INDEX \`idx_shop_debt_customer_created\` (\`customer_id\`, \`created_at\`),
          INDEX \`idx_shop_debt_payout\` (\`payout_id\`),
          CONSTRAINT \`chk_shop_debt_entry_type\` CHECK (\`entry_type\` IN ('DEBT_ACCRUED', 'DEBT_DEDUCTED', 'DEBT_REVERSED', 'MANUAL_PAYMENT')),
          CONSTRAINT \`chk_shop_debt_balance\` CHECK (\`balance_after\` >= 0)
        ) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci
      `);
    }

    // -------------------------------------------------------------------------
    // 8. Idempotent Backfill for Legacy Orders (never breaks existing 75 orders)
    // -------------------------------------------------------------------------
    await queryRunner.query(`
      UPDATE \`orders\`
      SET \`driver_collect_amount\` = CASE
        WHEN \`fee_payer\` = 'RECEIVER' THEN COALESCE(\`cod_amount\`, 0) + COALESCE(\`delivery_fee\`, 0) + COALESCE(\`insurance_fee\`, 0)
        ELSE COALESCE(\`cod_amount\`, 0)
      END
      WHERE \`driver_collect_amount\` = 0 AND (COALESCE(\`cod_amount\`, 0) > 0 OR \`fee_payer\` = 'RECEIVER')
    `);

    await queryRunner.query(`
      UPDATE \`orders\`
      SET \`cod_settlement_status\` = CASE
        WHEN COALESCE(\`driver_collect_amount\`, 0) = 0 THEN 'NONE'
        WHEN \`status\` IN ('NEW', 'ASSIGNED', 'IN_TRANSIT', 'RESCHEDULED') THEN 'PENDING_COLLECTION'
        WHEN \`status\` = 'DELIVERED' THEN 'COLLECTED_BY_DRIVER'
        ELSE 'NONE'
      END
      WHERE \`cod_settlement_status\` = 'NONE'
    `);

    // Upgrade legacy DELIVERED orders whose shift is already CLOSED and POD collected >= driver_collect_amount
    await queryRunner.query(`
      UPDATE \`orders\` o
      INNER JOIN \`stops\` st ON st.\`order_id\` = o.\`id\` AND st.\`status\` = 'COMPLETED'
      INNER JOIN \`routes\` r ON r.\`id\` = st.\`route_id\`
      INNER JOIN \`shifts\` sh ON sh.\`id\` = r.\`shift_id\` AND sh.\`status\` = 'CLOSED'
      INNER JOIN \`proof_of_deliveries\` pod ON pod.\`stop_id\` = st.\`id\`
      SET o.\`cod_settlement_status\` = 'RECONCILED_AT_HUB',
          o.\`settled_shop_cod_amount\` = o.\`cod_amount\`
      WHERE o.\`status\` = 'DELIVERED'
        AND o.\`cod_settlement_status\` = 'COLLECTED_BY_DRIVER'
        AND pod.\`cod_collected\` >= o.\`driver_collect_amount\`
    `);

    // -------------------------------------------------------------------------
    // 9. Idempotent Seed for Intra-Region Pricing Rules (INTRA_CITY & INTER_ZONE active only)
    // -------------------------------------------------------------------------
    await queryRunner.query(`
      INSERT IGNORE INTO \`pricing_rules\` (
        \`id\`, \`code\`, \`name\`, \`service_type\`, \`zone_scope\`,
        \`base_weight_kg\`, \`base_distance_km\`, \`base_fee\`,
        \`extra_per_kg_fee\`, \`extra_per_km_fee\`,
        \`insurance_rate\`, \`insurance_threshold\`, \`return_fee_rate\`, \`max_distance_km\`,
        \`is_active\`
      ) VALUES
        ('prule000-0000-0000-0000-000000000001', 'STD_INTRA_CITY', 'Tiêu chuẩn Nội thành (<=15km)', 'STANDARD', 'INTRA_CITY', 2.00, 5.00, 20000.00, 5000.00, 2000.00, 0.0050, 1000000.00, 0.5000, 50.00, TRUE),
        ('prule000-0000-0000-0000-000000000002', 'EXP_INTRA_CITY', 'Hỏa tốc Nội thành (<=15km)', 'EXPRESS', 'INTRA_CITY', 2.00, 5.00, 32000.00, 7000.00, 3000.00, 0.0050, 1000000.00, 0.5000, 50.00, TRUE),
        ('prule000-0000-0000-0000-000000000003', 'STD_INTER_ZONE', 'Tiêu chuẩn Ngoại thành / Liên Hub nội vùng (<=50km)', 'STANDARD', 'INTER_ZONE', 2.00, 10.00, 28000.00, 6000.00, 2500.00, 0.0050, 1000000.00, 0.5000, 50.00, TRUE),
        ('prule000-0000-0000-0000-000000000004', 'EXP_INTER_ZONE', 'Hỏa tốc Ngoại thành / Liên Hub nội vùng (<=50km)', 'EXPRESS', 'INTER_ZONE', 2.00, 10.00, 42000.00, 8000.00, 3500.00, 0.0050, 1000000.00, 0.5000, 50.00, TRUE)
    `);
  }

  public async down(queryRunner: QueryRunner): Promise<void> {
    // -------------------------------------------------------------------------
    // Safe Rollback Guard: refuse silent data loss if non-legacy statuses exist
    // -------------------------------------------------------------------------
    const nonLegacyOrderRows = (await queryRunner.query(`
      SELECT COUNT(*) AS cnt FROM \`orders\`
      WHERE \`status\` NOT IN ('NEW', 'ASSIGNED', 'IN_TRANSIT', 'DELIVERED', 'FAILED', 'RESCHEDULED', 'CANCELLED')
    `)) as Array<{ cnt: number | string }>;
    const nonLegacyOrders = Number(nonLegacyOrderRows?.[0]?.cnt ?? 0);
    if (nonLegacyOrders > 0) {
      throw new Error(
        `Unsafe rollback aborted: ${nonLegacyOrders} order(s) use GHTK statuses outside the 7 legacy values. Migrate or clean up before reverting 1796300000000.`,
      );
    }

    const nonLegacyHistoryRows = (await queryRunner.query(`
      SELECT COUNT(*) AS cnt FROM \`order_status_histories\`
      WHERE \`status\` NOT IN ('NEW', 'ASSIGNED', 'IN_TRANSIT', 'DELIVERED', 'FAILED', 'RESCHEDULED', 'CANCELLED')
    `)) as Array<{ cnt: number | string }>;
    const nonLegacyHistories = Number(nonLegacyHistoryRows?.[0]?.cnt ?? 0);
    if (nonLegacyHistories > 0) {
      throw new Error(
        `Unsafe rollback aborted: ${nonLegacyHistories} order_status_histories row(s) use GHTK statuses outside the 7 legacy values.`,
      );
    }

    // 1. Drop child tables in reverse FK dependency order
    if (await this.tableExists(queryRunner, 'shop_debt_ledgers')) {
      await queryRunner.query(`DROP TABLE \`shop_debt_ledgers\``);
    }
    if (await this.tableExists(queryRunner, 'cod_payout_items')) {
      await queryRunner.query(`DROP TABLE \`cod_payout_items\``);
    }
    if (await this.tableExists(queryRunner, 'cod_payouts')) {
      await queryRunner.query(`DROP TABLE \`cod_payouts\``);
    }
    if (await this.tableExists(queryRunner, 'pickup_tasks')) {
      await queryRunner.query(`DROP TABLE \`pickup_tasks\``);
    }
    if (await this.tableExists(queryRunner, 'customer_addresses')) {
      await queryRunner.query(`DROP TABLE \`customer_addresses\``);
    }

    // 2. Drop new CHECK constraints, FKs, indexes, and columns on orders
    const orderChecksToDrop = [
      'chk_order_pickup_method',
      'chk_order_service_type',
      'chk_order_fee_payer',
      'chk_order_cod_settlement_status',
      'chk_order_shortfall_resolution',
      'chk_order_amounts_non_neg',
    ];
    for (const chkName of orderChecksToDrop) {
      if (await this.constraintExists(queryRunner, 'orders', chkName)) {
        await queryRunner.query(`ALTER TABLE \`orders\` DROP CHECK \`${chkName}\``);
      }
    }

    const orderFksToDrop = [
      'fk_order_shortfall_resolver',
      'fk_order_pricing_rule',
      'fk_order_pickup_driver',
      'fk_order_pickup_depot',
    ];
    for (const fkName of orderFksToDrop) {
      if (await this.constraintExists(queryRunner, 'orders', fkName)) {
        await queryRunner.query(`ALTER TABLE \`orders\` DROP FOREIGN KEY \`${fkName}\``);
      }
    }

    const orderIndexesToDrop = [
      'idx_orders_status_source',
      'idx_orders_cod_settlement',
      'idx_orders_pickup_depot',
    ];
    for (const idxName of orderIndexesToDrop) {
      if (await this.indexExists(queryRunner, 'orders', idxName)) {
        await queryRunner.query(`DROP INDEX \`${idxName}\` ON \`orders\``);
      }
    }

    const orderColsToDrop = [
      'platform_fee_collected',
      'settled_shop_cod_amount',
      'driver_debt_amount',
      'shortfall_resolution_note',
      'shortfall_resolved_at',
      'shortfall_resolved_by',
      'shortfall_resolution',
      'shortfall_amount',
      'cod_settlement_status',
      'driver_collect_amount',
      'insurance_fee',
      'pricing_snapshot',
      'pricing_rule_id',
      'return_reason',
      'fee_payer',
      'service_type',
      'hub_arrived_at',
      'picked_up_at',
      'pickup_driver_id',
      'pickup_depot_id',
      'pickup_longitude',
      'pickup_latitude',
      'pickup_address',
      'pickup_method',
    ];
    for (const colName of orderColsToDrop) {
      if (await this.columnExists(queryRunner, 'orders', colName)) {
        await queryRunner.query(`ALTER TABLE \`orders\` DROP COLUMN \`${colName}\``);
      }
    }

    // 3. Restore 7-status CHECK constraints on orders and order_status_histories
    if (await this.constraintExists(queryRunner, 'orders', 'chk_order_status')) {
      await queryRunner.query(`ALTER TABLE \`orders\` DROP CHECK \`chk_order_status\``);
    }
    await queryRunner.query(`
      ALTER TABLE \`orders\`
      ADD CONSTRAINT \`chk_order_status\` CHECK (\`status\` IN (
        'NEW', 'ASSIGNED', 'IN_TRANSIT', 'DELIVERED', 'FAILED', 'RESCHEDULED', 'CANCELLED'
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
        'NEW', 'ASSIGNED', 'IN_TRANSIT', 'DELIVERED', 'FAILED', 'RESCHEDULED', 'CANCELLED'
      ))
    `);

    // 4. Drop pricing_rules last (after fk_order_pricing_rule removed)
    if (await this.tableExists(queryRunner, 'pricing_rules')) {
      await queryRunner.query(`DROP TABLE \`pricing_rules\``);
    }
  }
}
