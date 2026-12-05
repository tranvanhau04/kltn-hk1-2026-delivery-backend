process.env.JWT_SECRET = process.env.JWT_SECRET || 'test-jwt-secret-key-for-e2e-testing-123456';
process.env.JWT_REFRESH_SECRET =
  process.env.JWT_REFRESH_SECRET || 'test-jwt-refresh-secret-for-e2e-testing-123456';

import { Test, TestingModule } from '@nestjs/testing';
import { INestApplication, ValidationPipe } from '@nestjs/common';
import request from 'supertest';
import { App } from 'supertest/types';
import { DataSource, EntityManager } from 'typeorm';
import { JwtService } from '@nestjs/jwt';
import { v4 as uuidv4 } from 'uuid';

import { AppModule } from '../src/app.module';
import { S3Service } from '../src/s3/s3.service';
import { ShopDebtLedgerService } from '../src/settlements/shop-debt-ledger.service';
import { ShopDebtEntryType } from '../src/entities/shop-debt-ledger.entity';
import { UserRole } from '../src/entities/user.entity';
import {
  CodSettlementStatus,
  FeePayer,
  OrderSource,
  OrderStatus,
  PickupMethod,
  ShortfallResolution,
} from '../src/entities/order.entity';
import { ServiceType } from '../src/entities/pricing-rule.entity';
import { ShiftStatus } from '../src/entities/shift.entity';

interface DepotRow {
  id: string;
}

interface UserRow {
  id: string;
  email: string;
}

interface CountRow {
  cnt: string | number;
}

interface BalanceRow {
  bal: string | number | null;
}

interface LedgerListBody {
  success: boolean;
  customer: { id: string; fullName: string };
  currentBalance: number;
  summary: {
    totalAccrued: number;
    totalDeducted: number;
    totalReversed: number;
    totalManualPaid: number;
    entryCount: number;
  };
  items: Array<{
    id: string;
    entryType: string;
    amount: number;
    balanceAfter: number;
    referenceCode: string | null;
    note: string | null;
    createdBy: string | null;
  }>;
  total: number;
  page: number;
  limit: number;
  totalPages: number;
}

interface PaymentResponseBody {
  success: boolean;
  idempotentReplay: boolean;
  previousBalance: number;
  currentBalance: number;
  entry: {
    id: string;
    entryType: string;
    amount: number;
    balanceAfter: number;
    referenceCode: string;
    note: string;
    createdBy: string;
  };
}

describe('Phase 5 Milestone 5.3 — Append-only Shop Debt Ledger (Live MySQL 8.0)', () => {
  let app: INestApplication<App>;
  let dataSource: DataSource;
  let jwtService: JwtService;
  let ledgerService: ShopDebtLedgerService;

  const mockS3Service = {
    uploadFile: jest.fn().mockResolvedValue({ key: 'pod/m53-test.png' }),
    getPresignedUrl: jest.fn().mockResolvedValue('https://s3.local/m53-test.png'),
    deleteFileWithRetry: jest.fn().mockResolvedValue(undefined),
  };

  let depotId = '';
  let adminUserId = '';
  let adminToken = '';
  let dispatcherToken = '';
  let driverUserId = '';
  let driverToken = '';
  let shopAId = '';
  let shopAToken = '';
  let shopBId = '';
  let shopBToken = '';

  const testUserIds: string[] = [];
  const testDriverUserIds: string[] = [];
  const testShiftIds: string[] = [];
  const testRouteIds: string[] = [];
  const testStopIds: string[] = [];
  const testOrderIds: string[] = [];

  async function queryRows<T>(sql: string, params?: unknown[]): Promise<T[]> {
    const rows: unknown = await dataSource.query(sql, params);
    return rows as T[];
  }

  async function createTempUser(
    role: UserRole,
    label: string,
  ): Promise<{ userId: string; token: string }> {
    const userId = uuidv4();
    const uniqueDigits = `${Date.now()}${Math.floor(Math.random() * 10000)}`.slice(-8);
    const email = `m53-${label}-${uniqueDigits}@test.smartexpress.vn`;
    const phone = `06${uniqueDigits}`;

    await dataSource.query(
      `INSERT INTO users (id, email, password_hash, full_name, phone, role, status, created_at, updated_at)
       VALUES (?, ?, '$2b$10$dummyhashfortestonly0000000000000000000000000000000000', ?, ?, ?, 'ACTIVE', NOW(), NOW())`,
      [userId, email, `M53 ${label}`, phone, role],
    );
    testUserIds.push(userId);

    if (role === UserRole.DRIVER) {
      await dataSource.query(
        `INSERT INTO drivers (user_id, depot_id, license_plate, vehicle_type, max_weight_kg, max_volume_m3, current_shift_status)
         VALUES (?, ?, ?, 'MOTORBIKE', 50, 0.5, 'OFFLINE')`,
        [userId, depotId, `59M3-${uniqueDigits.slice(-4)}`],
      );
      testDriverUserIds.push(userId);
    }

    const token = jwtService.sign({ sub: userId, email, role });
    return { userId, token };
  }

  beforeAll(async () => {
    const moduleFixture: TestingModule = await Test.createTestingModule({
      imports: [AppModule],
    })
      .overrideProvider(S3Service)
      .useValue(mockS3Service)
      .compile();

    app = moduleFixture.createNestApplication();
    app.setGlobalPrefix('api');
    app.useGlobalPipes(
      new ValidationPipe({
        whitelist: true,
        forbidNonWhitelisted: true,
        transform: true,
      }),
    );
    await app.init();

    dataSource = moduleFixture.get(DataSource);
    jwtService = moduleFixture.get(JwtService);
    ledgerService = moduleFixture.get(ShopDebtLedgerService);

    const depots = await queryRows<DepotRow>(`SELECT id FROM depots LIMIT 1`);
    depotId = depots[0].id;

    const admins = await queryRows<UserRow>(
      `SELECT id, email FROM users WHERE role = 'ADMIN' LIMIT 1`,
    );
    adminUserId = admins[0].id;
    adminToken = jwtService.sign({
      sub: adminUserId,
      email: admins[0].email,
      role: UserRole.ADMIN,
    });

    const disp = await createTempUser(UserRole.DISPATCHER, 'disp');
    dispatcherToken = disp.token;

    const drv = await createTempUser(UserRole.DRIVER, 'drv');
    driverUserId = drv.userId;
    driverToken = drv.token;

    const sA = await createTempUser(UserRole.CUSTOMER, 'shopA');
    shopAId = sA.userId;
    shopAToken = sA.token;

    const sB = await createTempUser(UserRole.CUSTOMER, 'shopB');
    shopBId = sB.userId;
    shopBToken = sB.token;
  });

  afterAll(async () => {
    if (dataSource && dataSource.isInitialized) {
      if (testUserIds.length > 0) {
        const ph = testUserIds.map(() => '?').join(', ');
        await dataSource.query(
          `DELETE FROM shop_debt_ledgers WHERE customer_id IN (${ph})`,
          testUserIds,
        );
      }
      if (testStopIds.length > 0) {
        const ph = testStopIds.map(() => '?').join(', ');
        await dataSource.query(
          `DELETE FROM proof_of_deliveries WHERE stop_id IN (${ph})`,
          testStopIds,
        );
        await dataSource.query(`DELETE FROM stops WHERE id IN (${ph})`, testStopIds);
      }
      if (testRouteIds.length > 0) {
        const ph = testRouteIds.map(() => '?').join(', ');
        await dataSource.query(`DELETE FROM routes WHERE id IN (${ph})`, testRouteIds);
      }
      if (testOrderIds.length > 0) {
        const ph = testOrderIds.map(() => '?').join(', ');
        await dataSource.query(
          `DELETE FROM order_status_histories WHERE order_id IN (${ph})`,
          testOrderIds,
        );
        await dataSource.query(`DELETE FROM orders WHERE id IN (${ph})`, testOrderIds);
      }
      if (testShiftIds.length > 0) {
        const ph = testShiftIds.map(() => '?').join(', ');
        await dataSource.query(`DELETE FROM shifts WHERE id IN (${ph})`, testShiftIds);
      }
      if (testDriverUserIds.length > 0) {
        const ph = testDriverUserIds.map(() => '?').join(', ');
        await dataSource.query(`DELETE FROM drivers WHERE user_id IN (${ph})`, testDriverUserIds);
      }
      if (testUserIds.length > 0) {
        const ph = testUserIds.map(() => '?').join(', ');
        await dataSource.query(`DELETE FROM users WHERE id IN (${ph})`, testUserIds);
      }
    }
    if (app) {
      await app.close();
    }
  });

  it('TC-01..06 & TC-10 & TC-14: Accrue debt, partial payment, full payoff, validation guards (0/negative/over-balance/404), and append-only immutability', async () => {
    // 1. Accrue initial Shop debt (+100,000) via ShopDebtLedgerService
    const accrued = await ledgerService.appendEntry({
      customerId: shopAId,
      entryType: ShopDebtEntryType.DEBT_ACCRUED,
      amount: 100000,
      referenceCode: 'M53-ACC-001',
      note: 'Công nợ phí hoàn hàng phát sinh từ kỳ trước',
      createdBy: adminUserId,
    });
    expect(accrued.currentBalance).toBe(100000);
    expect(accrued.entry.amount).toBe(100000);

    // 4. Reject amount = 0 and negative amount -> 400
    await request(app.getHttpServer())
      .post(`/api/settlements/shops/${shopAId}/record-debt-payment`)
      .set('Authorization', `Bearer ${adminToken}`)
      .send({ amount: 0, referenceCode: 'FT-ZERO', note: 'Thử nộp 0 đồng' })
      .expect(400);

    await request(app.getHttpServer())
      .post(`/api/settlements/shops/${shopAId}/record-debt-payment`)
      .set('Authorization', `Bearer ${adminToken}`)
      .send({ amount: -10000, referenceCode: 'FT-NEG', note: 'Thử nộp số âm' })
      .expect(400);

    // 5. Reject overpayment (> 100,000) -> 400
    await request(app.getHttpServer())
      .post(`/api/settlements/shops/${shopAId}/record-debt-payment`)
      .set('Authorization', `Bearer ${adminToken}`)
      .send({ amount: 150000, referenceCode: 'FT-OVER', note: 'Thử thanh toán vượt dư nợ' })
      .expect(400);

    // 6. Reject non-existent customer -> 404
    await request(app.getHttpServer())
      .post(`/api/settlements/shops/non-existent-customer/record-debt-payment`)
      .set('Authorization', `Bearer ${adminToken}`)
      .send({ amount: 10000, referenceCode: 'FT-404', note: 'Khách hàng không tồn tại' })
      .expect(404);

    // 2. Partial manual payment (-40,000 -> balance 60,000)
    const pay1Res = await request(app.getHttpServer())
      .post(`/api/settlements/shops/${shopAId}/record-debt-payment`)
      .set('Authorization', `Bearer ${adminToken}`)
      .send({
        amount: 40000,
        referenceCode: 'M53-FT-PARTIAL',
        note: 'Shop A chuyển khoản đợt 1 thanh toán 40k',
      })
      .expect(200);
    const pay1 = pay1Res.body as PaymentResponseBody;
    expect(pay1.idempotentReplay).toBe(false);
    expect(pay1.previousBalance).toBe(100000);
    expect(pay1.currentBalance).toBe(60000);
    expect(pay1.entry.entryType).toBe(ShopDebtEntryType.MANUAL_PAYMENT);
    expect(pay1.entry.amount).toBe(-40000);
    expect(pay1.entry.balanceAfter).toBe(60000);
    expect(pay1.entry.createdBy).toBe(adminUserId);

    // 3. Full remaining payoff (-60,000 -> balance 0)
    const pay2Res = await request(app.getHttpServer())
      .post(`/api/settlements/shops/${shopAId}/record-debt-payment`)
      .set('Authorization', `Bearer ${adminToken}`)
      .send({
        amount: 60000,
        referenceCode: 'M53-FT-FULL',
        note: 'Shop A tất toán phần dư nợ 60k còn lại',
      })
      .expect(200);
    const pay2 = pay2Res.body as PaymentResponseBody;
    expect(pay2.previousBalance).toBe(60000);
    expect(pay2.currentBalance).toBe(0);
    expect(pay2.entry.balanceAfter).toBe(0);

    // Verify ADMIN GET ledger returns consistent balance=0 and all 3 append-only entries
    const getRes = await request(app.getHttpServer())
      .get(`/api/settlements/shops/${shopAId}/debt-ledger?page=1&limit=10`)
      .set('Authorization', `Bearer ${adminToken}`)
      .expect(200);
    const ledger = getRes.body as LedgerListBody;
    expect(ledger.currentBalance).toBe(0);
    expect(ledger.summary.totalAccrued).toBe(100000);
    expect(ledger.summary.totalManualPaid).toBe(100000);
    expect(ledger.summary.entryCount).toBe(3);
    expect(ledger.items).toHaveLength(3);
    expect(ledger.items[0].balanceAfter).toBe(0);

    // 14. Append-only immutability: UPDATE/DELETE routes do not exist (404)
    await request(app.getHttpServer())
      .patch(`/api/settlements/shops/${shopAId}/debt-ledger`)
      .set('Authorization', `Bearer ${adminToken}`)
      .send({ amount: 0 })
      .expect(404);
    await request(app.getHttpServer())
      .delete(`/api/settlements/shops/${shopAId}/debt-ledger`)
      .set('Authorization', `Bearer ${adminToken}`)
      .expect(404);
  });

  it('TC-07..09: RBAC & Anti-IDOR — CUSTOMER owns-only GET (403 on other shop & 403 on POST); DISPATCHER & DRIVER 403', async () => {
    // 7a. CUSTOMER A reads own ledger -> 200
    const ownRes = await request(app.getHttpServer())
      .get(`/api/settlements/shops/${shopAId}/debt-ledger`)
      .set('Authorization', `Bearer ${shopAToken}`)
      .expect(200);
    expect((ownRes.body as LedgerListBody).customer.id).toBe(shopAId);

    // 7b. CUSTOMER A tries to read CUSTOMER B ledger -> 403 Forbidden (and vice-versa)
    await request(app.getHttpServer())
      .get(`/api/settlements/shops/${shopBId}/debt-ledger`)
      .set('Authorization', `Bearer ${shopAToken}`)
      .expect(403);
    await request(app.getHttpServer())
      .get(`/api/settlements/shops/${shopAId}/debt-ledger`)
      .set('Authorization', `Bearer ${shopBToken}`)
      .expect(403);

    // 8. CUSTOMER cannot record debt payment -> 403 Forbidden
    await request(app.getHttpServer())
      .post(`/api/settlements/shops/${shopAId}/record-debt-payment`)
      .set('Authorization', `Bearer ${shopAToken}`)
      .send({ amount: 10000, referenceCode: 'CUST-TRY', note: 'Shop tự ghi thanh toán' })
      .expect(403);

    // 9a. DISPATCHER blocked on both GET and POST -> 403
    await request(app.getHttpServer())
      .get(`/api/settlements/shops/${shopAId}/debt-ledger`)
      .set('Authorization', `Bearer ${dispatcherToken}`)
      .expect(403);
    await request(app.getHttpServer())
      .post(`/api/settlements/shops/${shopAId}/record-debt-payment`)
      .set('Authorization', `Bearer ${dispatcherToken}`)
      .send({ amount: 10000, referenceCode: 'DISP-TRY', note: 'Dispatcher thử ghi nợ' })
      .expect(403);

    // 9b. DRIVER blocked on both GET and POST -> 403
    await request(app.getHttpServer())
      .get(`/api/settlements/shops/${shopAId}/debt-ledger`)
      .set('Authorization', `Bearer ${driverToken}`)
      .expect(403);
    await request(app.getHttpServer())
      .post(`/api/settlements/shops/${shopAId}/record-debt-payment`)
      .set('Authorization', `Bearer ${driverToken}`)
      .send({ amount: 10000, referenceCode: 'DRV-TRY', note: 'Driver thử ghi thanh toán' })
      .expect(403);
  });

  it('TC-11..13: Concurrent payments never create negative balance; retry is idempotent; mid-tx failure rolls back 100%', async () => {
    // Seed Shop B debt = 100,000
    await ledgerService.appendEntry({
      customerId: shopBId,
      entryType: ShopDebtEntryType.DEBT_ACCRUED,
      amount: 100000,
      referenceCode: 'M53-B-ACC-001',
      note: 'Phát sinh nợ 100k cho Shop B để test concurrency',
      createdBy: adminUserId,
    });

    // 11. Two concurrent payments of 70,000 each on 100,000 balance (different referenceCodes)
    //     EXACTLY ONE must succeed (200 -> balance 30,000) and ONE must fail (400 -> overpayment)!
    const [c1, c2] = await Promise.all([
      request(app.getHttpServer())
        .post(`/api/settlements/shops/${shopBId}/record-debt-payment`)
        .set('Authorization', `Bearer ${adminToken}`)
        .send({
          amount: 70000,
          referenceCode: 'M53-CONC-1',
          note: 'Thanh toán song song #1 (70k)',
        }),
      request(app.getHttpServer())
        .post(`/api/settlements/shops/${shopBId}/record-debt-payment`)
        .set('Authorization', `Bearer ${adminToken}`)
        .send({
          amount: 70000,
          referenceCode: 'M53-CONC-2',
          note: 'Thanh toán song song #2 (70k)',
        }),
    ]);

    expect([c1.status, c2.status].sort((a, b) => a - b)).toEqual([200, 400]);

    const [balRow] = await queryRows<BalanceRow>(
      `SELECT COALESCE(SUM(amount), 0) AS bal FROM shop_debt_ledgers WHERE customer_id = ?`,
      [shopBId],
    );
    expect(Number(balRow.bal)).toBe(30000);

    // 12. Idempotent retry (concurrent + sequential) with SAME referenceCode -> zero duplicate entry!
    const [r1, r2] = await Promise.all([
      request(app.getHttpServer())
        .post(`/api/settlements/shops/${shopBId}/record-debt-payment`)
        .set('Authorization', `Bearer ${adminToken}`)
        .send({
          amount: 15000,
          referenceCode: 'M53-IDEMP-001',
          note: 'Thanh toán 15k có khả năng retry mạng',
        }),
      request(app.getHttpServer())
        .post(`/api/settlements/shops/${shopBId}/record-debt-payment`)
        .set('Authorization', `Bearer ${adminToken}`)
        .send({
          amount: 15000,
          referenceCode: 'M53-IDEMP-001',
          note: 'Thanh toán 15k có khả năng retry mạng',
        }),
    ]);
    expect(r1.status).toBe(200);
    expect(r2.status).toBe(200);
    const replays = [
      (r1.body as PaymentResponseBody).idempotentReplay,
      (r2.body as PaymentResponseBody).idempotentReplay,
    ].sort();
    expect(replays).toEqual([false, true]);

    const [idempCnt] = await queryRows<CountRow>(
      `SELECT COUNT(*) AS cnt FROM shop_debt_ledgers WHERE customer_id = ? AND reference_code = 'M53-IDEMP-001'`,
      [shopBId],
    );
    expect(Number(idempCnt.cnt)).toBe(1);

    // Reusing same referenceCode with DIFFERENT amount -> 409 Conflict
    await request(app.getHttpServer())
      .post(`/api/settlements/shops/${shopBId}/record-debt-payment`)
      .set('Authorization', `Bearer ${adminToken}`)
      .send({
        amount: 10000,
        referenceCode: 'M53-IDEMP-001',
        note: 'Thử dùng lại mã tham chiếu với số tiền khác',
      })
      .expect(409);

    // 13. Live MySQL transaction rollback when error happens mid-transaction
    const [beforeRbCount] = await queryRows<CountRow>(
      `SELECT COUNT(*) AS cnt FROM shop_debt_ledgers WHERE customer_id = ?`,
      [shopBId],
    );

    const insertSpy = jest
      .spyOn(EntityManager.prototype, 'insert')
      .mockRejectedValueOnce(new Error('Forced mid-tx ledger insert failure'));

    try {
      await expect(
        ledgerService.recordManualDebtPayment(
          shopBId,
          {
            amount: 10000,
            referenceCode: 'M53-RB-001',
            note: 'Bút toán phải rollback hoàn toàn',
          },
          { sub: adminUserId, email: 'admin@smartexpress.vn', role: UserRole.ADMIN },
        ),
      ).rejects.toThrow('Forced mid-tx ledger insert failure');
    } finally {
      insertSpy.mockRestore();
    }

    const [afterRbCount] = await queryRows<CountRow>(
      `SELECT COUNT(*) AS cnt FROM shop_debt_ledgers WHERE customer_id = ?`,
      [shopBId],
    );
    expect(Number(afterRbCount.cnt)).toBe(Number(beforeRbCount.cnt));

    const [afterRbBal] = await queryRows<BalanceRow>(
      `SELECT COALESCE(SUM(amount), 0) AS bal FROM shop_debt_ledgers WHERE customer_id = ?`,
      [shopBId],
    );
    expect(Number(afterRbBal.bal)).toBe(15000); // 30k - 15k = 15k unchanged
  });

  it('TC-15 & TC-16: Driver Debt from M5.2 NEVER enters shop_debt_ledgers; cannot record Shop payment for Driver; zero payouts/shifts mutated', async () => {
    const shopC = await createTempUser(UserRole.CUSTOMER, 'shopC');
    const shiftId = uuidv4();
    await dataSource.query(
      `INSERT INTO shifts (id, driver_id, start_time, end_time, status, starting_cash_cod, cod_collected, cod_submitted, reconciled_by, reconciled_at, created_at, updated_at)
       VALUES (?, ?, NOW(), NOW(), ?, 0, 300000, 300000, ?, NOW(), NOW(), NOW())`,
      [shiftId, driverUserId, ShiftStatus.CLOSED, adminUserId],
    );
    testShiftIds.push(shiftId);

    const routeId = uuidv4();
    await dataSource.query(
      `INSERT INTO routes (id, depot_id, driver_id, shift_id, route_date, total_distance_km, total_estimated_time_min, status, created_at)
       VALUES (?, ?, ?, ?, CURDATE(), 5.0, 20, 'COMPLETED', NOW())`,
      [routeId, depotId, driverUserId, shiftId],
    );
    testRouteIds.push(routeId);

    const orderId = uuidv4();
    await dataSource.query(
      `INSERT INTO orders (
         id, code, customer_id, depot_id, driver_id, receiver_name, receiver_phone, delivery_address,
         latitude, longitude, weight_kg, volume_m3, cod_amount, delivery_fee, insurance_fee,
         fee_payer, driver_collect_amount, cod_settlement_status, shortfall_amount, driver_debt_amount,
         pickup_method, service_type, source, declared_value, status, created_at, updated_at
       ) VALUES (
         ?, ?, ?, ?, ?, 'Nguoi Nhan M53', '0905556677', '789 Pasteur, Q3, TP.HCM',
         10.78, 106.69, 1.0, 0.01, 300000, 25000, 5000,
         ?, 330000, ?, 30000, 0,
         ?, ?, ?, 0, ?, NOW(), NOW()
       )`,
      [
        orderId,
        `M53-DRVDEBT-${Date.now()}`,
        shopC.userId,
        depotId,
        driverUserId,
        FeePayer.RECEIVER,
        CodSettlementStatus.SHORTFALL_PENDING_REVIEW,
        PickupMethod.DROP_OFF_AT_HUB,
        ServiceType.STANDARD,
        OrderSource.ONLINE,
        OrderStatus.DELIVERED,
      ],
    );
    testOrderIds.push(orderId);

    const stopId = uuidv4();
    await dataSource.query(
      `INSERT INTO stops (id, route_id, order_id, sequence_no, status, arrived_at)
       VALUES (?, ?, ?, 1, 'COMPLETED', NOW())`,
      [stopId, routeId, orderId],
    );
    testStopIds.push(stopId);

    await dataSource.query(
      `INSERT INTO proof_of_deliveries (id, stop_id, photo_url, cod_collected, confirmed_at)
       VALUES (?, ?, 'pod/m53-drvdebt.png', 300000, NOW())`,
      [uuidv4(), stopId],
    );

    // Resolve shortfall with DRIVER_DEBT_CONFIRMED (Milestone 5.2 flow)
    await request(app.getHttpServer())
      .post(`/api/settlements/orders/${orderId}/resolve-shortfall`)
      .set('Authorization', `Bearer ${adminToken}`)
      .send({
        resolution: ShortfallResolution.DRIVER_DEBT_CONFIRMED,
        note: 'Xác nhận nợ tài xế 30k — tuyệt đối không ghi vào Shop Debt Ledger',
      })
      .expect(200);

    // 15a. Shop C MUST have ZERO entries in shop_debt_ledgers
    const [shopCLedgerCnt] = await queryRows<CountRow>(
      `SELECT COUNT(*) AS cnt FROM shop_debt_ledgers WHERE customer_id = ?`,
      [shopC.userId],
    );
    expect(Number(shopCLedgerCnt.cnt)).toBe(0);

    // 15b. Attempting to use record-debt-payment on DRIVER userId MUST be rejected 400
    await request(app.getHttpServer())
      .post(`/api/settlements/shops/${driverUserId}/record-debt-payment`)
      .set('Authorization', `Bearer ${adminToken}`)
      .send({
        amount: 30000,
        referenceCode: 'M53-DRV-REJECT',
        note: 'Thử thu nợ tài xế bằng API Shop Debt Ledger',
      })
      .expect(400);

    // 16. Zero cod_payouts created for any Milestone 5.3 test shops
    const [payoutCnt] = await queryRows<CountRow>(
      `SELECT COUNT(*) AS cnt FROM cod_payouts WHERE customer_id IN (?, ?, ?)`,
      [shopAId, shopBId, shopC.userId],
    );
    expect(Number(payoutCnt.cnt)).toBe(0);
  });
});
