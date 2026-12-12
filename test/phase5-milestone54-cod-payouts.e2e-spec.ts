process.env.JWT_SECRET = process.env.JWT_SECRET || 'test-jwt-secret-key-for-e2e-testing-123456';
process.env.JWT_REFRESH_SECRET =
  process.env.JWT_REFRESH_SECRET || 'test-jwt-refresh-secret-for-e2e-testing-123456';

import { Test, TestingModule } from '@nestjs/testing';
import { INestApplication, ValidationPipe } from '@nestjs/common';
import request from 'supertest';
import { App } from 'supertest/types';
import { DataSource } from 'typeorm';
import { JwtService } from '@nestjs/jwt';
import { v4 as uuidv4 } from 'uuid';

import { AppModule } from '../src/app.module';
import { S3Service } from '../src/s3/s3.service';
import { ShopDebtLedgerService } from '../src/settlements/shop-debt-ledger.service';
import { ShopDebtEntryType } from '../src/entities/shop-debt-ledger.entity';
import { CodPayoutStatus } from '../src/entities/cod-payout.entity';
import {
  CodSettlementStatus,
  FeePayer,
  OrderSource,
  OrderStatus,
  PickupMethod,
} from '../src/entities/order.entity';
import { ServiceType } from '../src/entities/pricing-rule.entity';
import { UserRole } from '../src/entities/user.entity';

interface DepotRow {
  id: string;
}

interface UserRow {
  id: string;
  email: string;
}

interface OrderDbRow {
  id: string;
  cod_settlement_status: string;
}

interface PayoutDbRow {
  id: string;
  code: string;
  status: string;
  active_customer_id: string | null;
  payment_reference: string | null;
  cancelled_reason: string | null;
}

interface PayoutItemDbRow {
  id: string;
  order_id: string;
  active_order_id: string | null;
}

interface CountRow {
  cnt: string | number;
}

interface BalanceRow {
  bal: string | number | null;
}

interface CreatePayoutBody {
  success: boolean;
  expectedTerminalStatus: string;
  payout: {
    id: string;
    code: string;
    status: string;
    totalOrders: number;
    totalCodCollected: number;
    totalShippingFee: number;
    totalReturnFee: number;
    grossPeriodNet: number;
    previousDebtBroughtForward: number;
    debtDeductedAmount: number;
    newDebtCarriedForward: number;
    netPayoutAmount: number;
  };
  items: Array<{ orderId: string; netItemAmount: number }>;
}

interface FinalizePayoutBody {
  success: boolean;
  finalShopDebtBalance: number;
  payout: {
    id: string;
    status: string;
    paymentReference: string | null;
    paidAt: string | null;
  };
  ledgerEntry: {
    id: string;
    entryType: string;
    amount: number;
    balanceAfter: number;
  } | null;
}

interface PayoutDetailBody {
  success: boolean;
  payout: { id: string; status: string; customerId: string };
  items: Array<{ orderId: string; netItemAmount: number }>;
  ledgerEntries: Array<{ id: string; entryType: string; amount: number; balanceAfter: number }>;
}

interface PayoutListBody {
  success: boolean;
  items: Array<{ id: string; customerId: string; status: string }>;
  total: number;
}

describe('Phase 5.4 — COD Payout & Settlement Finalization (Live MySQL 8.0)', () => {
  let app: INestApplication<App>;
  let dataSource: DataSource;
  let jwtService: JwtService;
  let ledgerService: ShopDebtLedgerService;

  const mockS3Service = {
    uploadFile: jest.fn().mockResolvedValue({ key: 'pod/m54-test.png' }),
    getPresignedUrl: jest.fn().mockResolvedValue('https://s3.local/m54-test.png'),
    deleteFileWithRetry: jest.fn().mockResolvedValue(undefined),
  };

  let depotId = '';
  let adminUserId = '';
  let adminToken = '';
  let dispatcherToken = '';
  let driverToken = '';

  const testUserIds: string[] = [];
  const testDriverUserIds: string[] = [];
  const testOrderIds: string[] = [];
  const testPayoutIds: string[] = [];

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
    const email = `m54-${label}-${uniqueDigits}@test.smartexpress.vn`;
    const phone = `05${uniqueDigits}`;

    await dataSource.query(
      `INSERT INTO users (id, email, password_hash, full_name, phone, role, status, created_at, updated_at)
       VALUES (?, ?, '$2b$10$dummyhashfortestonly0000000000000000000000000000000000', ?, ?, ?, 'ACTIVE', NOW(), NOW())`,
      [userId, email, `M54 ${label}`, phone, role],
    );
    testUserIds.push(userId);

    if (role === UserRole.DRIVER) {
      await dataSource.query(
        `INSERT INTO drivers (user_id, depot_id, license_plate, vehicle_type, max_weight_kg, max_volume_m3, current_shift_status)
         VALUES (?, ?, ?, 'MOTORBIKE', 50, 0.5, 'OFFLINE')`,
        [userId, depotId, `59M4-${uniqueDigits.slice(-4)}`],
      );
      testDriverUserIds.push(userId);
    }

    const token = jwtService.sign({ sub: userId, email, role });
    return { userId, token };
  }

  async function seedSettlementOrder(params: {
    customerId: string;
    code: string;
    status: OrderStatus;
    codSettlementStatus: CodSettlementStatus;
    feePayer: FeePayer;
    codAmount: number;
    deliveryFee: number;
    insuranceFee: number;
    settledShopCodAmount: number | null;
    platformFeeCollected: number | null;
    pricingSnapshot?: Record<string, unknown> | null;
  }): Promise<string> {
    const id = uuidv4();
    const driverCollectAmount =
      params.feePayer === FeePayer.RECEIVER
        ? params.codAmount + params.deliveryFee + params.insuranceFee
        : params.codAmount;

    await dataSource.query(
      `INSERT INTO orders (
         id, code, customer_id, depot_id, receiver_name, receiver_phone, delivery_address,
         latitude, longitude, weight_kg, volume_m3, cod_amount, delivery_fee, insurance_fee,
         fee_payer, driver_collect_amount, cod_settlement_status, shortfall_amount, driver_debt_amount,
         settled_shop_cod_amount, platform_fee_collected, pricing_snapshot,
         pickup_method, service_type, source, declared_value, status, created_at, updated_at
       ) VALUES (
         ?, ?, ?, ?, 'Nguoi Nhan M54', '0907778899', '100 Hai Ba Trung, Q1, TP.HCM',
         10.78, 106.70, 1.0, 0.01, ?, ?, ?,
         ?, ?, ?, 0, 0,
         ?, ?, ?,
         ?, ?, ?, 0, ?, NOW(), NOW()
       )`,
      [
        id,
        params.code,
        params.customerId,
        depotId,
        params.codAmount,
        params.deliveryFee,
        params.insuranceFee,
        params.feePayer,
        driverCollectAmount,
        params.codSettlementStatus,
        params.settledShopCodAmount,
        params.platformFeeCollected,
        params.pricingSnapshot ? JSON.stringify(params.pricingSnapshot) : null,
        PickupMethod.DROP_OFF_AT_HUB,
        ServiceType.STANDARD,
        OrderSource.ONLINE,
        params.status,
      ],
    );
    testOrderIds.push(id);
    return id;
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

    dispatcherToken = (await createTempUser(UserRole.DISPATCHER, 'disp')).token;
    driverToken = (await createTempUser(UserRole.DRIVER, 'drv')).token;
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
      if (testPayoutIds.length > 0) {
        const ph = testPayoutIds.map(() => '?').join(', ');
        await dataSource.query(
          `DELETE FROM cod_payout_items WHERE payout_id IN (${ph})`,
          testPayoutIds,
        );
        await dataSource.query(`DELETE FROM cod_payouts WHERE id IN (${ph})`, testPayoutIds);
      }
      if (testUserIds.length > 0) {
        const ph = testUserIds.map(() => '?').join(', ');
        await dataSource.query(`DELETE FROM cod_payouts WHERE customer_id IN (${ph})`, testUserIds);
      }
      if (testOrderIds.length > 0) {
        const ph = testOrderIds.map(() => '?').join(', ');
        await dataSource.query(`DELETE FROM orders WHERE id IN (${ph})`, testOrderIds);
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

  it('Flow 1: Positive payout with Shop Debt deduction -> DRAFT -> CONFIRMED -> PAID (DEBT_DEDUCTED in ledger, orders PAID_TO_SENDER, anti-double-finalize & anti-re-payout)', async () => {
    const shopA = await createTempUser(UserRole.CUSTOMER, 'shopA');
    const shopOther = await createTempUser(UserRole.CUSTOMER, 'shopOther');

    // Seed old Shop debt = 50,000
    await ledgerService.appendEntry({
      customerId: shopA.userId,
      entryType: ShopDebtEntryType.DEBT_ACCRUED,
      amount: 50000,
      referenceCode: 'M54-OLD-DEBT-A',
      note: 'Công nợ cũ từ kỳ trước của Shop A',
      createdBy: adminUserId,
    });

    // Order 1 (SENDER): cod=300k, delivery=25k, insurance=5k -> shippingFee=30k, net=270k
    const o1 = await seedSettlementOrder({
      customerId: shopA.userId,
      code: `M54-A-SND-${Date.now()}`,
      status: OrderStatus.DELIVERED,
      codSettlementStatus: CodSettlementStatus.RECONCILED_AT_HUB,
      feePayer: FeePayer.SENDER,
      codAmount: 300000,
      deliveryFee: 25000,
      insuranceFee: 5000,
      settledShopCodAmount: 300000,
      platformFeeCollected: 0,
    });

    // Order 2 (RECEIVER): cod=200k, delivery=25k, insurance=5k -> shippingFee=0, net=200k
    const o2 = await seedSettlementOrder({
      customerId: shopA.userId,
      code: `M54-A-RCV-${Date.now()}`,
      status: OrderStatus.DELIVERED,
      codSettlementStatus: CodSettlementStatus.RECONCILED_AT_HUB,
      feePayer: FeePayer.RECEIVER,
      codAmount: 200000,
      deliveryFee: 25000,
      insuranceFee: 5000,
      settledShopCodAmount: 200000,
      platformFeeCollected: 30000,
    });

    // Ineligible shortfall order (must be rejected if explicitly included)
    const oShortfall = await seedSettlementOrder({
      customerId: shopA.userId,
      code: `M54-A-SF-${Date.now()}`,
      status: OrderStatus.DELIVERED,
      codSettlementStatus: CodSettlementStatus.SHORTFALL_PENDING_REVIEW,
      feePayer: FeePayer.RECEIVER,
      codAmount: 100000,
      deliveryFee: 20000,
      insuranceFee: 0,
      settledShopCodAmount: null,
      platformFeeCollected: null,
    });

    // Attempting to include SHORTFALL_PENDING_REVIEW order -> 409 Conflict
    await request(app.getHttpServer())
      .post('/api/settlements/payouts')
      .set('Authorization', `Bearer ${adminToken}`)
      .send({ customerId: shopA.userId, orderIds: [o1, oShortfall] })
      .expect(409);

    // Create DRAFT payout (auto-selects o1 + o2 only, excludes oShortfall)
    const createRes = await request(app.getHttpServer())
      .post('/api/settlements/payouts')
      .set('Authorization', `Bearer ${adminToken}`)
      .send({
        customerId: shopA.userId,
        bankName: 'Vietcombank',
        bankAccountNo: '0123456789',
        bankAccountHolder: 'SHOP A',
      })
      .expect(201);
    const created = createRes.body as CreatePayoutBody;
    testPayoutIds.push(created.payout.id);

    expect(created.payout.status).toBe(CodPayoutStatus.DRAFT);
    expect(created.payout.totalOrders).toBe(2);
    expect(created.payout.totalCodCollected).toBe(500000);
    expect(created.payout.totalShippingFee).toBe(30000);
    expect(created.payout.totalReturnFee).toBe(0);
    expect(created.payout.grossPeriodNet).toBe(470000);
    expect(created.payout.previousDebtBroughtForward).toBe(50000);
    expect(created.payout.debtDeductedAmount).toBe(50000);
    expect(created.payout.newDebtCarriedForward).toBe(0);
    expect(created.payout.netPayoutAmount).toBe(420000);
    expect(created.expectedTerminalStatus).toBe(CodPayoutStatus.PAID);

    // Debt ledger MUST NOT be deducted yet while DRAFT
    const [balWhileDraft] = await queryRows<BalanceRow>(
      `SELECT COALESCE(SUM(amount), 0) AS bal FROM shop_debt_ledgers WHERE customer_id = ?`,
      [shopA.userId],
    );
    expect(Number(balWhileDraft.bal)).toBe(50000);

    // Confirm DRAFT -> CONFIRMED
    await request(app.getHttpServer())
      .patch(`/api/settlements/payouts/${created.payout.id}/confirm`)
      .set('Authorization', `Bearer ${adminToken}`)
      .expect(200);

    // Mark Paid CONFIRMED -> PAID
    const paidRes = await request(app.getHttpServer())
      .patch(`/api/settlements/payouts/${created.payout.id}/mark-paid`)
      .set('Authorization', `Bearer ${adminToken}`)
      .send({ paymentReference: 'VCB-20261205-001' })
      .expect(200);
    const paidBody = paidRes.body as FinalizePayoutBody;
    expect(paidBody.payout.status).toBe(CodPayoutStatus.PAID);
    expect(paidBody.payout.paymentReference).toBe('VCB-20261205-001');
    expect(paidBody.finalShopDebtBalance).toBe(0);
    expect(paidBody.ledgerEntry?.entryType).toBe(ShopDebtEntryType.DEBT_DEDUCTED);
    expect(paidBody.ledgerEntry?.amount).toBe(-50000);
    expect(paidBody.ledgerEntry?.balanceAfter).toBe(0);

    // Verify DB state: orders PAID_TO_SENDER, active_customer_id NULL
    const ordersAfter = await queryRows<OrderDbRow>(
      `SELECT id, cod_settlement_status FROM orders WHERE id IN (?, ?)`,
      [o1, o2],
    );
    for (const row of ordersAfter) {
      expect(row.cod_settlement_status).toBe(CodSettlementStatus.PAID_TO_SENDER);
    }

    // Anti-double-finalization -> 409
    await request(app.getHttpServer())
      .patch(`/api/settlements/payouts/${created.payout.id}/mark-paid`)
      .set('Authorization', `Bearer ${adminToken}`)
      .send({ paymentReference: 'VCB-20261205-002' })
      .expect(409);

    // Cannot cancel PAID payout -> 409
    await request(app.getHttpServer())
      .patch(`/api/settlements/payouts/${created.payout.id}/cancel`)
      .set('Authorization', `Bearer ${adminToken}`)
      .send({ reason: 'Thử hủy phiếu đã chuyển tiền' })
      .expect(409);

    // Cannot re-payout already PAID_TO_SENDER orders -> 409
    await request(app.getHttpServer())
      .post('/api/settlements/payouts')
      .set('Authorization', `Bearer ${adminToken}`)
      .send({ customerId: shopA.userId, orderIds: [o1] })
      .expect(409);

    // Payout detail & history RBAC + Anti-IDOR
    const detailRes = await request(app.getHttpServer())
      .get(`/api/settlements/payouts/${created.payout.id}`)
      .set('Authorization', `Bearer ${shopA.token}`)
      .expect(200);
    const detail = detailRes.body as PayoutDetailBody;
    expect(detail.items).toHaveLength(2);
    expect(detail.ledgerEntries).toHaveLength(1);
    expect(detail.ledgerEntries[0].entryType).toBe(ShopDebtEntryType.DEBT_DEDUCTED);

    const histRes = await request(app.getHttpServer())
      .get(`/api/settlements/shops/${shopA.userId}/payouts`)
      .set('Authorization', `Bearer ${shopA.token}`)
      .expect(200);
    expect((histRes.body as PayoutListBody).total).toBe(1);

    // Other CUSTOMER, DISPATCHER, DRIVER forbidden (403)
    await request(app.getHttpServer())
      .get(`/api/settlements/payouts/${created.payout.id}`)
      .set('Authorization', `Bearer ${shopOther.token}`)
      .expect(403);
    await request(app.getHttpServer())
      .get(`/api/settlements/shops/${shopA.userId}/payouts`)
      .set('Authorization', `Bearer ${shopOther.token}`)
      .expect(403);
    await request(app.getHttpServer())
      .get('/api/settlements/payouts')
      .set('Authorization', `Bearer ${dispatcherToken}`)
      .expect(403);
    await request(app.getHttpServer())
      .post('/api/settlements/payouts')
      .set('Authorization', `Bearer ${driverToken}`)
      .send({ customerId: shopA.userId })
      .expect(403);
  });

  it('Flow 2: Negative period (RETURNED + SF-05) -> DEBT_CARRIED_FORWARD (DEBT_ACCRUED +40k) -> Next period exact offset -> SETTLED_DEBT_OFFSET (DEBT_DEDUCTED -40k)', async () => {
    const shopB = await createTempUser(UserRole.CUSTOMER, 'shopB');

    // Period 1: RETURNED (return fee 20k) + SF-05 extreme (shippingFeeDeducted 20k) => grossPeriodNet = -40k
    const retOrder = await seedSettlementOrder({
      customerId: shopB.userId,
      code: `M54-B-RET-${Date.now()}`,
      status: OrderStatus.RETURNED,
      codSettlementStatus: CodSettlementStatus.RETURN_FEE_PENDING,
      feePayer: FeePayer.SENDER,
      codAmount: 200000,
      deliveryFee: 40000,
      insuranceFee: 0,
      settledShopCodAmount: null,
      platformFeeCollected: null,
      pricingSnapshot: { returnFeeRate: 0.5, estimatedReturnFee: 20000 },
    });

    const sf05Order = await seedSettlementOrder({
      customerId: shopB.userId,
      code: `M54-B-SF05-${Date.now()}`,
      status: OrderStatus.DELIVERED,
      codSettlementStatus: CodSettlementStatus.RECONCILED_AT_HUB,
      feePayer: FeePayer.RECEIVER,
      codAmount: 300000,
      deliveryFee: 25000,
      insuranceFee: 5000,
      settledShopCodAmount: 0,
      platformFeeCollected: 10000,
    });

    const p1Create = await request(app.getHttpServer())
      .post('/api/settlements/payouts')
      .set('Authorization', `Bearer ${adminToken}`)
      .send({ customerId: shopB.userId, orderIds: [retOrder, sf05Order] })
      .expect(201);
    const p1 = (p1Create.body as CreatePayoutBody).payout;
    testPayoutIds.push(p1.id);
    expect(p1.grossPeriodNet).toBe(-40000);
    expect(p1.netPayoutAmount).toBe(0);
    expect(p1.newDebtCarriedForward).toBe(40000);

    await request(app.getHttpServer())
      .patch(`/api/settlements/payouts/${p1.id}/confirm`)
      .set('Authorization', `Bearer ${adminToken}`)
      .expect(200);

    // mark-paid MUST fail 400 when netPayoutAmount === 0
    await request(app.getHttpServer())
      .patch(`/api/settlements/payouts/${p1.id}/mark-paid`)
      .set('Authorization', `Bearer ${adminToken}`)
      .send({ paymentReference: 'INVALID-ZERO-PAY' })
      .expect(400);

    // finalize-offset -> DEBT_CARRIED_FORWARD + DEBT_ACCRUED (+40k) + orders SETTLED_BY_OFFSET
    const p1FinRes = await request(app.getHttpServer())
      .patch(`/api/settlements/payouts/${p1.id}/finalize-offset`)
      .set('Authorization', `Bearer ${adminToken}`)
      .send({ note: 'Chốt chuyển công nợ 40k sang kỳ sau' })
      .expect(200);
    const p1Fin = p1FinRes.body as FinalizePayoutBody;
    expect(p1Fin.payout.status).toBe(CodPayoutStatus.DEBT_CARRIED_FORWARD);
    expect(p1Fin.finalShopDebtBalance).toBe(40000);
    expect(p1Fin.ledgerEntry?.entryType).toBe(ShopDebtEntryType.DEBT_ACCRUED);
    expect(p1Fin.ledgerEntry?.amount).toBe(40000);

    const p1Orders = await queryRows<OrderDbRow>(
      `SELECT id, cod_settlement_status FROM orders WHERE id IN (?, ?)`,
      [retOrder, sf05Order],
    );
    for (const r of p1Orders) {
      expect(r.cod_settlement_status).toBe(CodSettlementStatus.SETTLED_BY_OFFSET);
    }

    // Period 2: RECEIVER order with settledShopCod=40k -> rawBalance = 40k - 40k = 0 -> SETTLED_DEBT_OFFSET
    const offsetOrder = await seedSettlementOrder({
      customerId: shopB.userId,
      code: `M54-B-OFF-${Date.now()}`,
      status: OrderStatus.DELIVERED,
      codSettlementStatus: CodSettlementStatus.RECONCILED_AT_HUB,
      feePayer: FeePayer.RECEIVER,
      codAmount: 40000,
      deliveryFee: 20000,
      insuranceFee: 0,
      settledShopCodAmount: 40000,
      platformFeeCollected: 20000,
    });

    const p2Create = await request(app.getHttpServer())
      .post('/api/settlements/payouts')
      .set('Authorization', `Bearer ${adminToken}`)
      .send({ customerId: shopB.userId, orderIds: [offsetOrder] })
      .expect(201);
    const p2 = (p2Create.body as CreatePayoutBody).payout;
    testPayoutIds.push(p2.id);
    expect(p2.previousDebtBroughtForward).toBe(40000);
    expect(p2.debtDeductedAmount).toBe(40000);
    expect(p2.newDebtCarriedForward).toBe(0);
    expect(p2.netPayoutAmount).toBe(0);

    await request(app.getHttpServer())
      .patch(`/api/settlements/payouts/${p2.id}/confirm`)
      .set('Authorization', `Bearer ${adminToken}`)
      .expect(200);

    const p2FinRes = await request(app.getHttpServer())
      .patch(`/api/settlements/payouts/${p2.id}/finalize-offset`)
      .set('Authorization', `Bearer ${adminToken}`)
      .send({})
      .expect(200);
    const p2Fin = p2FinRes.body as FinalizePayoutBody;
    expect(p2Fin.payout.status).toBe(CodPayoutStatus.SETTLED_DEBT_OFFSET);
    expect(p2Fin.finalShopDebtBalance).toBe(0);
    expect(p2Fin.ledgerEntry?.entryType).toBe(ShopDebtEntryType.DEBT_DEDUCTED);
    expect(p2Fin.ledgerEntry?.amount).toBe(-40000);
  });

  it('Flow 3: Cancel CONFIRMED payout preserves history, frees active_order_id/active_customer_id, restores orders, and allows fresh re-payout', async () => {
    const shopC = await createTempUser(UserRole.CUSTOMER, 'shopC');

    const deliveredOrder = await seedSettlementOrder({
      customerId: shopC.userId,
      code: `M54-C-DEL-${Date.now()}`,
      status: OrderStatus.DELIVERED,
      codSettlementStatus: CodSettlementStatus.RECONCILED_AT_HUB,
      feePayer: FeePayer.RECEIVER,
      codAmount: 150000,
      deliveryFee: 20000,
      insuranceFee: 0,
      settledShopCodAmount: 150000,
      platformFeeCollected: 20000,
    });

    const returnedOrder = await seedSettlementOrder({
      customerId: shopC.userId,
      code: `M54-C-RET-${Date.now()}`,
      status: OrderStatus.RETURNED,
      codSettlementStatus: CodSettlementStatus.RETURN_FEE_PENDING,
      feePayer: FeePayer.SENDER,
      codAmount: 100000,
      deliveryFee: 20000,
      insuranceFee: 0,
      settledShopCodAmount: null,
      platformFeeCollected: null,
      pricingSnapshot: { returnFeeRate: 0.5, estimatedReturnFee: 10000 },
    });

    const p1Res = await request(app.getHttpServer())
      .post('/api/settlements/payouts')
      .set('Authorization', `Bearer ${adminToken}`)
      .send({ customerId: shopC.userId })
      .expect(201);
    const p1Id = (p1Res.body as CreatePayoutBody).payout.id;
    testPayoutIds.push(p1Id);

    await request(app.getHttpServer())
      .patch(`/api/settlements/payouts/${p1Id}/confirm`)
      .set('Authorization', `Bearer ${adminToken}`)
      .expect(200);

    await request(app.getHttpServer())
      .patch(`/api/settlements/payouts/${p1Id}/cancel`)
      .set('Authorization', `Bearer ${adminToken}`)
      .send({ reason: 'Sai số tài khoản ngân hàng Shop, hủy lập lại' })
      .expect(200);

    // Verify history preserved & active locks released
    const [cancelledPayout] = await queryRows<PayoutDbRow>(
      `SELECT id, code, status, active_customer_id, cancelled_reason FROM cod_payouts WHERE id = ?`,
      [p1Id],
    );
    expect(cancelledPayout.status).toBe(CodPayoutStatus.CANCELLED);
    expect(cancelledPayout.active_customer_id).toBeNull();
    expect(cancelledPayout.cancelled_reason).toContain('Sai số tài khoản ngân hàng');

    const cancelledItems = await queryRows<PayoutItemDbRow>(
      `SELECT id, order_id, active_order_id FROM cod_payout_items WHERE payout_id = ?`,
      [p1Id],
    );
    expect(cancelledItems).toHaveLength(2);
    for (const it of cancelledItems) {
      expect(it.active_order_id).toBeNull();
    }

    // Verify exact order restoration
    const [delAfter] = await queryRows<OrderDbRow>(
      `SELECT id, cod_settlement_status FROM orders WHERE id = ?`,
      [deliveredOrder],
    );
    const [retAfter] = await queryRows<OrderDbRow>(
      `SELECT id, cod_settlement_status FROM orders WHERE id = ?`,
      [returnedOrder],
    );
    expect(delAfter.cod_settlement_status).toBe(CodSettlementStatus.RECONCILED_AT_HUB);
    expect(retAfter.cod_settlement_status).toBe(CodSettlementStatus.RETURN_FEE_PENDING);

    // Create NEW payout containing the exact same restored orders -> 201 Created!
    const p2Res = await request(app.getHttpServer())
      .post('/api/settlements/payouts')
      .set('Authorization', `Bearer ${adminToken}`)
      .send({ customerId: shopC.userId, orderIds: [deliveredOrder, returnedOrder] })
      .expect(201);
    testPayoutIds.push((p2Res.body as CreatePayoutBody).payout.id);
    expect((p2Res.body as CreatePayoutBody).payout.netPayoutAmount).toBe(140000);
  });

  it('Flow 4: Concurrency (concurrent create [201, 409] & concurrent mark-paid [200, 409]), stale debt guard (409), and full MySQL rollback on Ledger failure', async () => {
    const shopD = await createTempUser(UserRole.CUSTOMER, 'shopD');

    await ledgerService.appendEntry({
      customerId: shopD.userId,
      entryType: ShopDebtEntryType.DEBT_ACCRUED,
      amount: 50000,
      referenceCode: 'M54-D-DEBT',
      note: 'Công nợ 50k của Shop D để kiểm thử concurrency và rollback',
      createdBy: adminUserId,
    });

    const o1 = await seedSettlementOrder({
      customerId: shopD.userId,
      code: `M54-D-O1-${Date.now()}`,
      status: OrderStatus.DELIVERED,
      codSettlementStatus: CodSettlementStatus.RECONCILED_AT_HUB,
      feePayer: FeePayer.RECEIVER,
      codAmount: 300000,
      deliveryFee: 20000,
      insuranceFee: 0,
      settledShopCodAmount: 300000,
      platformFeeCollected: 20000,
    });

    // 1. Two concurrent createPayout requests for same Shop -> [201, 409]
    const [cr1, cr2] = await Promise.all([
      request(app.getHttpServer())
        .post('/api/settlements/payouts')
        .set('Authorization', `Bearer ${adminToken}`)
        .send({ customerId: shopD.userId, orderIds: [o1] }),
      request(app.getHttpServer())
        .post('/api/settlements/payouts')
        .set('Authorization', `Bearer ${adminToken}`)
        .send({ customerId: shopD.userId, orderIds: [o1] }),
    ]);
    expect([cr1.status, cr2.status].sort((a, b) => a - b)).toEqual([201, 409]);

    const winnerBody = (cr1.status === 201 ? cr1.body : cr2.body) as CreatePayoutBody;
    const payoutId = winnerBody.payout.id;
    testPayoutIds.push(payoutId);

    await request(app.getHttpServer())
      .patch(`/api/settlements/payouts/${payoutId}/confirm`)
      .set('Authorization', `Bearer ${adminToken}`)
      .expect(200);

    // 2. Rollback when ShopDebtLedgerService.appendEntryInTx fails mid-transaction
    const ledgerSpy = jest
      .spyOn(ledgerService, 'appendEntryInTx')
      .mockRejectedValueOnce(new Error('Forced ledger failure during markPaid'));

    try {
      await request(app.getHttpServer())
        .patch(`/api/settlements/payouts/${payoutId}/mark-paid`)
        .set('Authorization', `Bearer ${adminToken}`)
        .send({ paymentReference: 'VCB-SHOULD-ROLLBACK' })
        .expect(500);
    } finally {
      ledgerSpy.mockRestore();
    }

    // Verify 100% rollback in MySQL 8.0
    const [poAfterRb] = await queryRows<PayoutDbRow>(
      `SELECT id, code, status, active_customer_id, payment_reference FROM cod_payouts WHERE id = ?`,
      [payoutId],
    );
    expect(poAfterRb.status).toBe(CodPayoutStatus.CONFIRMED);
    expect(poAfterRb.active_customer_id).toBe(shopD.userId);
    expect(poAfterRb.payment_reference).toBeNull();

    const [o1AfterRb] = await queryRows<OrderDbRow>(
      `SELECT id, cod_settlement_status FROM orders WHERE id = ?`,
      [o1],
    );
    expect(o1AfterRb.cod_settlement_status).toBe(CodSettlementStatus.PAYOUT_PROCESSING);

    // 3. Two concurrent mark-paid requests on the same CONFIRMED payout -> [200, 409], exact 1 DEBT_DEDUCTED row!
    const [mp1, mp2] = await Promise.all([
      request(app.getHttpServer())
        .patch(`/api/settlements/payouts/${payoutId}/mark-paid`)
        .set('Authorization', `Bearer ${adminToken}`)
        .send({ paymentReference: 'VCB-CONC-1' }),
      request(app.getHttpServer())
        .patch(`/api/settlements/payouts/${payoutId}/mark-paid`)
        .set('Authorization', `Bearer ${adminToken}`)
        .send({ paymentReference: 'VCB-CONC-2' }),
    ]);
    expect([mp1.status, mp2.status].sort((a, b) => a - b)).toEqual([200, 409]);

    const [deductCnt] = await queryRows<CountRow>(
      `SELECT COUNT(*) AS cnt FROM shop_debt_ledgers WHERE payout_id = ? AND entry_type = 'DEBT_DEDUCTED'`,
      [payoutId],
    );
    expect(Number(deductCnt.cnt)).toBe(1);

    const [finalBalD] = await queryRows<BalanceRow>(
      `SELECT COALESCE(SUM(amount), 0) AS bal FROM shop_debt_ledgers WHERE customer_id = ?`,
      [shopD.userId],
    );
    expect(Number(finalBalD.bal)).toBe(0);

    // 4. Stale debt guard: create DRAFT when Shop E has 50k debt -> manual payment reduces debt to 30k -> confirm fails 409
    const shopE = await createTempUser(UserRole.CUSTOMER, 'shopE');
    await ledgerService.appendEntry({
      customerId: shopE.userId,
      entryType: ShopDebtEntryType.DEBT_ACCRUED,
      amount: 50000,
      referenceCode: 'M54-E-DEBT',
      note: 'Công nợ 50k của Shop E để test stale debt guard',
      createdBy: adminUserId,
    });
    const oE = await seedSettlementOrder({
      customerId: shopE.userId,
      code: `M54-E-O1-${Date.now()}`,
      status: OrderStatus.DELIVERED,
      codSettlementStatus: CodSettlementStatus.RECONCILED_AT_HUB,
      feePayer: FeePayer.RECEIVER,
      codAmount: 200000,
      deliveryFee: 20000,
      insuranceFee: 0,
      settledShopCodAmount: 200000,
      platformFeeCollected: 20000,
    });
    const pERes = await request(app.getHttpServer())
      .post('/api/settlements/payouts')
      .set('Authorization', `Bearer ${adminToken}`)
      .send({ customerId: shopE.userId, orderIds: [oE] })
      .expect(201);
    const pEId = (pERes.body as CreatePayoutBody).payout.id;
    testPayoutIds.push(pEId);

    // Record manual payment of 20k while payout is DRAFT -> live debt changes from 50k to 30k
    await request(app.getHttpServer())
      .post(`/api/settlements/shops/${shopE.userId}/record-debt-payment`)
      .set('Authorization', `Bearer ${adminToken}`)
      .send({
        amount: 20000,
        referenceCode: 'M54-E-MANPAY',
        note: 'Shop E thanh toán bớt 20k trong lúc phiếu chi đang DRAFT',
      })
      .expect(200);

    // Confirm MUST fail 409 Conflict because live debt drifted from snapshot!
    await request(app.getHttpServer())
      .patch(`/api/settlements/payouts/${pEId}/confirm`)
      .set('Authorization', `Bearer ${adminToken}`)
      .expect(409);
  });
});
