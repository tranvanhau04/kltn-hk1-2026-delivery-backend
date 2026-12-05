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
import sharp from 'sharp';

import { AppModule } from '../src/app.module';
import { S3Service } from '../src/s3/s3.service';
import {
  CodSettlementStatus,
  FeePayer,
  OrderSource,
  OrderStatus,
  PickupMethod,
  ShortfallResolution,
} from '../src/entities/order.entity';
import { ServiceType } from '../src/entities/pricing-rule.entity';
import { UserRole } from '../src/entities/user.entity';
import { ShiftStatus } from '../src/entities/shift.entity';
import { DriverShiftStatus } from '../src/entities/driver.entity';
import { SettlementsService } from '../src/settlements/settlements.service';

interface DepotRow {
  id: string;
}

interface UserRow {
  id: string;
  email: string;
}

interface OrderDbRow {
  id: string;
  code: string;
  status: string;
  cod_amount: string;
  delivery_fee: string;
  insurance_fee: string;
  fee_payer: string;
  driver_collect_amount: string;
  cod_settlement_status: string;
  shortfall_amount: string;
  shortfall_resolution: string | null;
  shortfall_resolved_by: string | null;
  shortfall_resolved_at: Date | null;
  shortfall_resolution_note: string | null;
  driver_debt_amount: string;
  settled_shop_cod_amount: string | null;
  platform_fee_collected: string | null;
}

interface ShiftDbRow {
  id: string;
  status: string;
  cod_collected: string;
  cod_submitted: string;
}

interface PodDbRow {
  id: string;
  cod_collected: string;
}

interface CountRow {
  cnt: number | string;
}

interface ShortfallListBody {
  success: boolean;
  items: Array<{
    orderId: string;
    shortfallType: string;
    resolutionStatus: string;
    driverCollectAmount: number;
    podCodCollected: number | null;
    shortfallAmount: number;
    allowedResolutions: string[];
  }>;
  total: number;
  page: number;
  limit: number;
  summary: { pendingCount: number; resolvedCount: number };
}

interface ShortfallDetailBody {
  success: boolean;
  order: {
    id: string;
    codSettlementStatus: string;
    shortfallAmount: number;
    driverCollectAmount: number;
  };
  pod: { id: string; codCollected: number } | null;
  shift: {
    id: string;
    status: string;
    codCollected: number;
    codSubmitted: number;
    discrepancy: number;
  } | null;
  classification: {
    shortfallType: string;
    allowedResolutions: string[];
    podShortfallAmount: number;
    shiftDiscrepancy: number;
  };
}

interface ResolveShortfallBody {
  success: boolean;
  shortfallType: string;
  order: {
    id: string;
    codSettlementStatus: string;
    shortfallResolution: string;
    shortfallResolvedBy: string;
    shortfallResolvedAt: string;
    shortfallResolutionNote: string;
    driverDebtAmount: number;
    settledShopCodAmount: number;
    platformFeeCollected: number;
  };
  allocation: {
    driverDebtAmount: number;
    settledShopCodAmount: number;
    platformFeeCollected: number;
    expectedShippingFeeDeducted: number;
    expectedNetItemAmount: number;
    accountingBalanced: boolean;
  };
}

describe('Phase 5 Milestone 5.2 — Backend Shortfall Review (Live MySQL 8.0)', () => {
  let app: INestApplication<App>;
  let dataSource: DataSource;
  let jwtService: JwtService;
  let settlementsService: SettlementsService;

  const mockS3Service = {
    uploadFile: jest.fn().mockResolvedValue({ key: 'pod/m52-e2e-test.png' }),
    getPresignedUrl: jest.fn().mockResolvedValue('https://s3.local/m52-e2e-test.png'),
    deleteFileWithRetry: jest.fn().mockResolvedValue(undefined),
  };

  let validPngBuffer: Buffer;
  let depotId = '';
  let adminUserId = '';
  let adminToken = '';
  let dispatcherToken = '';
  let customerUserId = '';
  let customerToken = '';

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
    const email = `m52-${label}-${uniqueDigits}@test.smartexpress.vn`;
    const phone = `07${uniqueDigits}`;

    await dataSource.query(
      `INSERT INTO users (id, email, password_hash, full_name, phone, role, status, created_at, updated_at)
       VALUES (?, ?, '$2b$10$dummyhashfortestonly0000000000000000000000000000000000', ?, ?, ?, 'ACTIVE', NOW(), NOW())`,
      [userId, email, `M52 ${label}`, phone, role],
    );
    testUserIds.push(userId);

    if (role === UserRole.DRIVER) {
      await dataSource.query(
        `INSERT INTO drivers (user_id, depot_id, license_plate, vehicle_type, max_weight_kg, max_volume_m3, current_shift_status)
         VALUES (?, ?, ?, 'MOTORBIKE', 50, 0.5, 'OFFLINE')`,
        [userId, depotId, `59M2-${uniqueDigits.slice(-4)}`],
      );
      testDriverUserIds.push(userId);
    }

    const token = jwtService.sign({ sub: userId, email, role });
    return { userId, token };
  }

  async function seedShift(params: {
    driverId: string;
    status: ShiftStatus;
    codCollected?: number;
    codSubmitted?: number;
  }): Promise<string> {
    const id = uuidv4();
    const isClosed = params.status === ShiftStatus.CLOSED;
    await dataSource.query(
      `INSERT INTO shifts (id, driver_id, start_time, end_time, status, starting_cash_cod, cod_collected, cod_submitted, reconciled_by, reconciled_at, created_at, updated_at)
       VALUES (?, ?, NOW(), ?, ?, 0, ?, ?, ?, ?, NOW(), NOW())`,
      [
        id,
        params.driverId,
        params.status === ShiftStatus.OPEN ? null : new Date(),
        params.status,
        params.codCollected ?? 0,
        params.codSubmitted ?? 0,
        isClosed ? adminUserId : null,
        isClosed ? new Date() : null,
      ],
    );
    testShiftIds.push(id);
    return id;
  }

  async function seedRoute(params: {
    driverId: string;
    shiftId: string | null;
    status?: string;
  }): Promise<string> {
    const id = uuidv4();
    await dataSource.query(
      `INSERT INTO routes (id, depot_id, driver_id, shift_id, route_date, total_distance_km, total_estimated_time_min, status, created_at)
       VALUES (?, ?, ?, ?, CURDATE(), 8.5, 25, ?, NOW())`,
      [id, depotId, params.driverId, params.shiftId, params.status ?? 'COMPLETED'],
    );
    testRouteIds.push(id);
    return id;
  }

  async function seedOrder(params: {
    code: string;
    driverId: string;
    codAmount: number;
    deliveryFee: number;
    insuranceFee: number;
    feePayer: FeePayer;
    status?: OrderStatus;
    codSettlementStatus?: CodSettlementStatus;
    shortfallAmount?: number;
  }): Promise<string> {
    const id = uuidv4();
    const driverCollectAmount =
      params.feePayer === FeePayer.RECEIVER
        ? params.codAmount + params.deliveryFee + params.insuranceFee
        : params.codAmount;
    const settlementStatus =
      params.codSettlementStatus ??
      (driverCollectAmount > 0 ? CodSettlementStatus.PENDING_COLLECTION : CodSettlementStatus.NONE);

    await dataSource.query(
      `INSERT INTO orders (
         id, code, customer_id, depot_id, driver_id, receiver_name, receiver_phone, delivery_address,
         latitude, longitude, weight_kg, volume_m3, cod_amount, delivery_fee, insurance_fee,
         fee_payer, driver_collect_amount, cod_settlement_status, shortfall_amount, driver_debt_amount,
         pickup_method, service_type, source, declared_value, status, created_at, updated_at
       ) VALUES (
         ?, ?, ?, ?, ?, 'Nguoi Nhan M52', '0904445566', '456 Nguyen Hue, Q1, TP.HCM',
         10.774, 106.703, 1.0, 0.01, ?, ?, ?,
         ?, ?, ?, ?, 0,
         ?, ?, ?, 0, ?, NOW(), NOW()
       )`,
      [
        id,
        params.code,
        customerUserId,
        depotId,
        params.driverId,
        params.codAmount,
        params.deliveryFee,
        params.insuranceFee,
        params.feePayer,
        driverCollectAmount,
        settlementStatus,
        params.shortfallAmount ?? 0,
        PickupMethod.DROP_OFF_AT_HUB,
        ServiceType.STANDARD,
        OrderSource.ONLINE,
        params.status ?? OrderStatus.DELIVERED,
      ],
    );
    testOrderIds.push(id);
    return id;
  }

  async function seedStop(params: {
    routeId: string;
    orderId: string;
    sequenceNo: number;
    status?: string;
  }): Promise<string> {
    const id = uuidv4();
    await dataSource.query(
      `INSERT INTO stops (id, route_id, order_id, sequence_no, status, arrived_at)
       VALUES (?, ?, ?, ?, ?, NOW())`,
      [id, params.routeId, params.orderId, params.sequenceNo, params.status ?? 'COMPLETED'],
    );
    testStopIds.push(id);
    return id;
  }

  async function seedPod(stopId: string, codCollected: number): Promise<string> {
    const id = uuidv4();
    await dataSource.query(
      `INSERT INTO proof_of_deliveries (id, stop_id, photo_url, cod_collected, confirmed_at)
       VALUES (?, ?, 'pod/m52-seeded.png', ?, NOW())`,
      [id, stopId, codCollected],
    );
    return id;
  }

  beforeAll(async () => {
    validPngBuffer = await sharp({
      create: { width: 16, height: 16, channels: 3, background: { r: 200, g: 80, b: 40 } },
    })
      .png()
      .toBuffer();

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
    settlementsService = moduleFixture.get(SettlementsService);

    const depots = await queryRows<DepotRow>(`SELECT id FROM depots LIMIT 1`);
    expect(depots.length).toBeGreaterThan(0);
    depotId = depots[0].id;

    const admins = await queryRows<UserRow>(
      `SELECT id, email FROM users WHERE role = 'ADMIN' LIMIT 1`,
    );
    expect(admins.length).toBeGreaterThan(0);
    adminUserId = admins[0].id;
    adminToken = jwtService.sign({
      sub: adminUserId,
      email: admins[0].email,
      role: UserRole.ADMIN,
    });

    const disp = await createTempUser(UserRole.DISPATCHER, 'disp');
    dispatcherToken = disp.token;

    const cust = await createTempUser(UserRole.CUSTOMER, 'shop');
    customerUserId = cust.userId;
    customerToken = cust.token;
  });

  afterAll(async () => {
    if (dataSource && dataSource.isInitialized) {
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

  it('RBAC: ADMIN allowed, CUSTOMER / DISPATCHER / DRIVER forbidden (403) on all shortfall endpoints', async () => {
    const driver = await createTempUser(UserRole.DRIVER, 'rbac-drv');

    // ADMIN -> 200
    await request(app.getHttpServer())
      .get('/api/settlements/shortfalls')
      .set('Authorization', `Bearer ${adminToken}`)
      .expect(200);

    // CUSTOMER -> 403 on all 3 endpoints
    await request(app.getHttpServer())
      .get('/api/settlements/shortfalls')
      .set('Authorization', `Bearer ${customerToken}`)
      .expect(403);
    await request(app.getHttpServer())
      .get('/api/settlements/shortfalls/any-order-id')
      .set('Authorization', `Bearer ${customerToken}`)
      .expect(403);
    await request(app.getHttpServer())
      .post('/api/settlements/orders/any-order-id/resolve-shortfall')
      .set('Authorization', `Bearer ${customerToken}`)
      .send({ resolution: ShortfallResolution.DRIVER_DEBT_CONFIRMED, note: 'Test unauthorized' })
      .expect(403);

    // DISPATCHER -> 403 on all 3 endpoints
    await request(app.getHttpServer())
      .get('/api/settlements/shortfalls')
      .set('Authorization', `Bearer ${dispatcherToken}`)
      .expect(403);
    await request(app.getHttpServer())
      .get('/api/settlements/shortfalls/any-order-id')
      .set('Authorization', `Bearer ${dispatcherToken}`)
      .expect(403);
    await request(app.getHttpServer())
      .post('/api/settlements/orders/any-order-id/resolve-shortfall')
      .set('Authorization', `Bearer ${dispatcherToken}`)
      .send({ resolution: ShortfallResolution.DRIVER_DEBT_CONFIRMED, note: 'Test unauthorized' })
      .expect(403);

    // DRIVER -> 403
    await request(app.getHttpServer())
      .get('/api/settlements/shortfalls')
      .set('Authorization', `Bearer ${driver.token}`)
      .expect(403);
  });

  it('SF-01, SF-02, SF-03: Full POD excluded from shortfalls; POD shortfall resolved via DRIVER_DEBT_CONFIRMED; double resolution -> 409; POD untouched', async () => {
    const driver = await createTempUser(UserRole.DRIVER, 'sf123');
    const shiftId = await seedShift({ driverId: driver.userId, status: ShiftStatus.OPEN });
    await dataSource.query(`UPDATE drivers SET current_shift_status = ? WHERE user_id = ?`, [
      DriverShiftStatus.ONLINE_READY,
      driver.userId,
    ]);
    const routeId = await seedRoute({
      driverId: driver.userId,
      shiftId,
      status: 'IN_PROGRESS',
    });

    // SF-01: RECEIVER 300k + 25k + 5k = 330k -> collect full 330k
    const sf01OrderId = await seedOrder({
      code: `M52-SF01-${Date.now()}`,
      driverId: driver.userId,
      codAmount: 300000,
      deliveryFee: 25000,
      insuranceFee: 5000,
      feePayer: FeePayer.RECEIVER,
      status: OrderStatus.IN_TRANSIT,
      codSettlementStatus: CodSettlementStatus.PENDING_COLLECTION,
    });
    const sf01StopId = await seedStop({
      routeId,
      orderId: sf01OrderId,
      sequenceNo: 1,
      status: 'ARRIVED',
    });

    // SF-02/03: RECEIVER 300k + 25k + 5k = 330k -> collect short 300k
    const sf02OrderId = await seedOrder({
      code: `M52-SF02-${Date.now()}`,
      driverId: driver.userId,
      codAmount: 300000,
      deliveryFee: 25000,
      insuranceFee: 5000,
      feePayer: FeePayer.RECEIVER,
      status: OrderStatus.IN_TRANSIT,
      codSettlementStatus: CodSettlementStatus.PENDING_COLLECTION,
    });
    const sf02StopId = await seedStop({
      routeId,
      orderId: sf02OrderId,
      sequenceNo: 2,
      status: 'ARRIVED',
    });

    // Submit SF-01 full POD (330k)
    await request(app.getHttpServer())
      .post(`/api/stops/${sf01StopId}/pod`)
      .set('Authorization', `Bearer ${driver.token}`)
      .field('codCollected', '330000')
      .attach('file', validPngBuffer, { filename: 'pod.png', contentType: 'image/png' })
      .expect(200);

    // Submit SF-02 shortfall POD (300k/330k)
    await request(app.getHttpServer())
      .post(`/api/stops/${sf02StopId}/pod`)
      .set('Authorization', `Bearer ${driver.token}`)
      .field('codCollected', '300000')
      .attach('file', validPngBuffer, { filename: 'pod.png', contentType: 'image/png' })
      .expect(200);

    // Close shift declaring exact 630k collected
    await request(app.getHttpServer())
      .post(`/api/shifts/${shiftId}/close`)
      .set('Authorization', `Bearer ${driver.token}`)
      .send({ codSubmitted: 630000 })
      .expect(200);

    // SF-02 check: bulkReconcileShifts rejects shift because it has a POD shortfall order
    await request(app.getHttpServer())
      .post('/api/reports/shifts/bulk-reconcile')
      .set('Authorization', `Bearer ${adminToken}`)
      .send({ shiftIds: [shiftId] })
      .expect(400);

    // Resolving POD shortfall BEFORE shift is CLOSED must be rejected 400
    await request(app.getHttpServer())
      .post(`/api/settlements/orders/${sf02OrderId}/resolve-shortfall`)
      .set('Authorization', `Bearer ${adminToken}`)
      .send({
        resolution: ShortfallResolution.DRIVER_DEBT_CONFIRMED,
        note: 'Thử xử lý khi ca chưa CLOSED',
      })
      .expect(400);

    // Reconcile shift at Hub (630k matched -> shift CLOSED, SF-01 -> RECONCILED_AT_HUB, SF-02 stays SHORTFALL_PENDING_REVIEW)
    await request(app.getHttpServer())
      .patch(`/api/reports/shifts/${shiftId}/reconcile`)
      .set('Authorization', `Bearer ${adminToken}`)
      .send({ submittedAmount: 630000 })
      .expect(200);

    // Verify SF-01 in DB
    const [sf01Row] = await queryRows<OrderDbRow>(`SELECT * FROM orders WHERE id = ?`, [
      sf01OrderId,
    ]);
    expect(sf01Row.cod_settlement_status).toBe(CodSettlementStatus.RECONCILED_AT_HUB);
    expect(Number(sf01Row.shortfall_amount)).toBe(0);
    expect(Number(sf01Row.settled_shop_cod_amount)).toBe(300000);
    expect(Number(sf01Row.platform_fee_collected)).toBe(30000);

    // List shortfalls -> MUST include SF-02 and MUST NOT include SF-01
    const listRes = await request(app.getHttpServer())
      .get(`/api/settlements/shortfalls?shiftId=${shiftId}`)
      .set('Authorization', `Bearer ${adminToken}`)
      .expect(200);
    const listBody = listRes.body as ShortfallListBody;
    expect(listBody.items.map((i) => i.orderId)).toContain(sf02OrderId);
    expect(listBody.items.map((i) => i.orderId)).not.toContain(sf01OrderId);

    // Detail shortfall -> classified as POD_SHORTFALL
    const detailRes = await request(app.getHttpServer())
      .get(`/api/settlements/shortfalls/${sf02OrderId}`)
      .set('Authorization', `Bearer ${adminToken}`)
      .expect(200);
    const detailBody = detailRes.body as ShortfallDetailBody;
    expect(detailBody.classification.shortfallType).toBe('POD_SHORTFALL');
    expect(detailBody.classification.podShortfallAmount).toBe(30000);
    expect(detailBody.pod?.codCollected).toBe(300000);

    // SF-03: Admin resolves SF-02 with DRIVER_DEBT_CONFIRMED
    const resolveRes = await request(app.getHttpServer())
      .post(`/api/settlements/orders/${sf02OrderId}/resolve-shortfall`)
      .set('Authorization', `Bearer ${adminToken}`)
      .send({
        resolution: ShortfallResolution.DRIVER_DEBT_CONFIRMED,
        note: 'SF-03: Tài xế thu thiếu 30k cước vận chuyển người nhận trả',
      })
      .expect(200);
    const resolveBody = resolveRes.body as ResolveShortfallBody;
    expect(resolveBody.shortfallType).toBe('POD_SHORTFALL');
    expect(resolveBody.order.codSettlementStatus).toBe(CodSettlementStatus.RECONCILED_AT_HUB);
    expect(resolveBody.order.shortfallResolution).toBe(ShortfallResolution.DRIVER_DEBT_CONFIRMED);
    expect(resolveBody.order.shortfallResolvedBy).toBe(adminUserId);
    expect(resolveBody.order.driverDebtAmount).toBe(30000);
    expect(resolveBody.order.settledShopCodAmount).toBe(300000);
    expect(resolveBody.order.platformFeeCollected).toBe(30000);
    expect(resolveBody.allocation.expectedShippingFeeDeducted).toBe(0);
    expect(resolveBody.allocation.expectedNetItemAmount).toBe(300000);
    expect(resolveBody.allocation.accountingBalanced).toBe(true);

    // Verify original POD & Shift cash untouched in DB
    const [podAfter] = await queryRows<PodDbRow>(
      `SELECT id, cod_collected FROM proof_of_deliveries WHERE stop_id = ?`,
      [sf02StopId],
    );
    expect(Number(podAfter.cod_collected)).toBe(300000);
    const [shiftAfter] = await queryRows<ShiftDbRow>(`SELECT * FROM shifts WHERE id = ?`, [
      shiftId,
    ]);
    expect(Number(shiftAfter.cod_collected)).toBe(630000);
    expect(Number(shiftAfter.cod_submitted)).toBe(630000);

    // Double resolution MUST return 409 Conflict
    await request(app.getHttpServer())
      .post(`/api/settlements/orders/${sf02OrderId}/resolve-shortfall`)
      .set('Authorization', `Bearer ${adminToken}`)
      .send({
        resolution: ShortfallResolution.DRIVER_DEBT_CONFIRMED,
        note: 'Thử xử lý lần 2',
      })
      .expect(409);
  });

  it('SF-04 & SF-05: ADJUST_SHOP_COD standard (300k/330k -> 270k shop, 30k fee) & extreme A<F (10k/330k -> 0 shop, 10k fee, -20k net preview, 0 ledgers/payouts)', async () => {
    const driver = await createTempUser(UserRole.DRIVER, 'sf45');
    const shiftId = await seedShift({
      driverId: driver.userId,
      status: ShiftStatus.CLOSED,
      codCollected: 310000,
      codSubmitted: 310000,
    });
    const routeId = await seedRoute({ driverId: driver.userId, shiftId, status: 'COMPLETED' });

    // SF-04: C=300k, F=30k, RECEIVER, POD A=300k
    const sf04OrderId = await seedOrder({
      code: `M52-SF04-${Date.now()}`,
      driverId: driver.userId,
      codAmount: 300000,
      deliveryFee: 25000,
      insuranceFee: 5000,
      feePayer: FeePayer.RECEIVER,
      status: OrderStatus.DELIVERED,
      codSettlementStatus: CodSettlementStatus.SHORTFALL_PENDING_REVIEW,
      shortfallAmount: 30000,
    });
    const sf04StopId = await seedStop({ routeId, orderId: sf04OrderId, sequenceNo: 1 });
    await seedPod(sf04StopId, 300000);

    // SF-05: C=300k, F=30k, RECEIVER, POD A=10k (< F=30k)
    const sf05OrderId = await seedOrder({
      code: `M52-SF05-${Date.now()}`,
      driverId: driver.userId,
      codAmount: 300000,
      deliveryFee: 25000,
      insuranceFee: 5000,
      feePayer: FeePayer.RECEIVER,
      status: OrderStatus.DELIVERED,
      codSettlementStatus: CodSettlementStatus.SHORTFALL_PENDING_REVIEW,
      shortfallAmount: 320000,
    });
    const sf05StopId = await seedStop({ routeId, orderId: sf05OrderId, sequenceNo: 2 });
    await seedPod(sf05StopId, 10000);

    const [payoutBefore] = await queryRows<CountRow>(`SELECT COUNT(*) AS cnt FROM cod_payouts`);
    const [ledgerBefore] = await queryRows<CountRow>(
      `SELECT COUNT(*) AS cnt FROM shop_debt_ledgers`,
    );

    // Resolve SF-04
    const res04 = await request(app.getHttpServer())
      .post(`/api/settlements/orders/${sf04OrderId}/resolve-shortfall`)
      .set('Authorization', `Bearer ${adminToken}`)
      .send({
        resolution: ShortfallResolution.ADJUST_SHOP_COD,
        note: 'SF-04: Biên bản đồng kiểm Shop đồng ý giảm 30k tiền hàng tại cửa',
      })
      .expect(200);
    const body04 = res04.body as ResolveShortfallBody;
    expect(body04.order.driverDebtAmount).toBe(0);
    expect(body04.order.platformFeeCollected).toBe(30000);
    expect(body04.order.settledShopCodAmount).toBe(270000);
    expect(body04.order.codSettlementStatus).toBe(CodSettlementStatus.RECONCILED_AT_HUB);
    expect(body04.allocation.expectedShippingFeeDeducted).toBe(0);
    expect(body04.allocation.expectedNetItemAmount).toBe(270000);
    expect(body04.allocation.accountingBalanced).toBe(true);

    // Resolve SF-05
    const res05 = await request(app.getHttpServer())
      .post(`/api/settlements/orders/${sf05OrderId}/resolve-shortfall`)
      .set('Authorization', `Bearer ${adminToken}`)
      .send({
        resolution: ShortfallResolution.ADJUST_SHOP_COD,
        note: 'SF-05: Biên bản đồng kiểm thu 10k cực đoan nhỏ hơn phí ship 30k',
      })
      .expect(200);
    const body05 = res05.body as ResolveShortfallBody;
    expect(body05.order.driverDebtAmount).toBe(0);
    expect(body05.order.platformFeeCollected).toBe(10000);
    expect(body05.order.settledShopCodAmount).toBe(0);
    expect(body05.order.codSettlementStatus).toBe(CodSettlementStatus.RECONCILED_AT_HUB);
    expect(body05.allocation.expectedShippingFeeDeducted).toBe(20000);
    expect(body05.allocation.expectedNetItemAmount).toBe(-20000);
    expect(body05.allocation.accountingBalanced).toBe(true);

    // Strictly verify ZERO new payouts & ZERO new shop_debt_ledgers created in Milestone 5.2
    const [payoutCnt] = await queryRows<CountRow>(`SELECT COUNT(*) AS cnt FROM cod_payouts`);
    const [ledgerCnt] = await queryRows<CountRow>(`SELECT COUNT(*) AS cnt FROM shop_debt_ledgers`);
    expect(Number(payoutCnt.cnt)).toBe(Number(payoutBefore.cnt));
    expect(Number(ledgerCnt.cnt)).toBe(Number(ledgerBefore.cnt));
  });

  it('SF-06: SHIFT_SHORTFALL forbids ADJUST_SHOP_COD (400, zero DB mutation) and allows DRIVER_DEBT_CONFIRMED', async () => {
    const driver = await createTempUser(UserRole.DRIVER, 'sf06');
    const shiftId = await seedShift({
      driverId: driver.userId,
      status: ShiftStatus.PENDING_SETTLEMENT,
      codCollected: 500000,
      codSubmitted: 400000,
    });
    const routeId = await seedRoute({ driverId: driver.userId, shiftId, status: 'COMPLETED' });
    const orderId = await seedOrder({
      code: `M52-SF06-${Date.now()}`,
      driverId: driver.userId,
      codAmount: 500000,
      deliveryFee: 25000,
      insuranceFee: 0,
      feePayer: FeePayer.SENDER,
      status: OrderStatus.DELIVERED,
      codSettlementStatus: CodSettlementStatus.SHORTFALL_PENDING_REVIEW,
      shortfallAmount: 0, // Shift shortfall has shortfall_amount = 0 on Order!
    });
    const stopId = await seedStop({ routeId, orderId, sequenceNo: 1 });
    await seedPod(stopId, 500000);

    // Detail endpoint must classify as SHIFT_SHORTFALL even though order.shortfall_amount === 0
    const detailRes = await request(app.getHttpServer())
      .get(`/api/settlements/shortfalls/${orderId}`)
      .set('Authorization', `Bearer ${adminToken}`)
      .expect(200);
    const detail = detailRes.body as ShortfallDetailBody;
    expect(detail.classification.shortfallType).toBe('SHIFT_SHORTFALL');
    expect(detail.classification.shiftDiscrepancy).toBe(100000);
    expect(detail.classification.allowedResolutions).toEqual([
      ShortfallResolution.DRIVER_DEBT_CONFIRMED,
    ]);

    // SF-06 Guard: ADJUST_SHOP_COD MUST return 400 Bad Request with zero mutation
    await request(app.getHttpServer())
      .post(`/api/settlements/orders/${orderId}/resolve-shortfall`)
      .set('Authorization', `Bearer ${adminToken}`)
      .send({
        resolution: ShortfallResolution.ADJUST_SHOP_COD,
        note: 'SF-06: Cố dùng ADJUST_SHOP_COD cho Shift Shortfall',
      })
      .expect(400);

    const [rowAfterReject] = await queryRows<OrderDbRow>(`SELECT * FROM orders WHERE id = ?`, [
      orderId,
    ]);
    expect(rowAfterReject.cod_settlement_status).toBe(CodSettlementStatus.SHORTFALL_PENDING_REVIEW);
    expect(rowAfterReject.shortfall_resolved_at).toBeNull();
    expect(Number(rowAfterReject.driver_debt_amount)).toBe(0);

    // DRIVER_DEBT_CONFIRMED succeeds on SHIFT_SHORTFALL and preserves original POD & Shift cash
    const resolveRes = await request(app.getHttpServer())
      .post(`/api/settlements/orders/${orderId}/resolve-shortfall`)
      .set('Authorization', `Bearer ${adminToken}`)
      .send({
        resolution: ShortfallResolution.DRIVER_DEBT_CONFIRMED,
        note: 'SF-06: Ghi nợ tài xế 100k do nộp thiếu tiền ca tại Hub',
      })
      .expect(200);
    const resolved = resolveRes.body as ResolveShortfallBody;
    expect(resolved.shortfallType).toBe('SHIFT_SHORTFALL');
    expect(resolved.order.driverDebtAmount).toBe(100000);
    expect(resolved.order.settledShopCodAmount).toBe(500000);
    expect(resolved.order.platformFeeCollected).toBe(0);
    expect(resolved.order.codSettlementStatus).toBe(CodSettlementStatus.RECONCILED_AT_HUB);

    const [shiftAfter] = await queryRows<ShiftDbRow>(`SELECT * FROM shifts WHERE id = ?`, [
      shiftId,
    ]);
    expect(Number(shiftAfter.cod_collected)).toBe(500000);
    expect(Number(shiftAfter.cod_submitted)).toBe(400000); // Never overwritten!
  });

  it('Concurrency & Rollback: simultaneous resolves yield [200, 409]; mid-transaction failure rolls back 100%', async () => {
    const driver = await createTempUser(UserRole.DRIVER, 'conc-rb');
    const shiftId = await seedShift({
      driverId: driver.userId,
      status: ShiftStatus.CLOSED,
      codCollected: 600000,
      codSubmitted: 600000,
    });
    const routeId = await seedRoute({ driverId: driver.userId, shiftId, status: 'COMPLETED' });

    // Order 1 for concurrency race test
    const concOrderId = await seedOrder({
      code: `M52-CONC-${Date.now()}`,
      driverId: driver.userId,
      codAmount: 300000,
      deliveryFee: 25000,
      insuranceFee: 5000,
      feePayer: FeePayer.RECEIVER,
      status: OrderStatus.DELIVERED,
      codSettlementStatus: CodSettlementStatus.SHORTFALL_PENDING_REVIEW,
      shortfallAmount: 30000,
    });
    const concStopId = await seedStop({ routeId, orderId: concOrderId, sequenceNo: 1 });
    await seedPod(concStopId, 300000);

    // Fire 2 simultaneous resolve requests against live MySQL 8.0 InnoDB locks
    const [r1, r2] = await Promise.all([
      request(app.getHttpServer())
        .post(`/api/settlements/orders/${concOrderId}/resolve-shortfall`)
        .set('Authorization', `Bearer ${adminToken}`)
        .send({
          resolution: ShortfallResolution.DRIVER_DEBT_CONFIRMED,
          note: 'Concurrent admin request #1',
        }),
      request(app.getHttpServer())
        .post(`/api/settlements/orders/${concOrderId}/resolve-shortfall`)
        .set('Authorization', `Bearer ${adminToken}`)
        .send({
          resolution: ShortfallResolution.ADJUST_SHOP_COD,
          note: 'Concurrent admin request #2',
        }),
    ]);

    const statuses = [r1.status, r2.status].sort((a, b) => a - b);
    expect(statuses).toEqual([200, 409]);

    const [histCount] = await queryRows<CountRow>(
      `SELECT COUNT(*) AS cnt FROM order_status_histories WHERE order_id = ?`,
      [concOrderId],
    );
    expect(Number(histCount.cnt)).toBe(1);

    // Order 2 for live MySQL transaction rollback test
    const rbOrderId = await seedOrder({
      code: `M52-RB-${Date.now()}`,
      driverId: driver.userId,
      codAmount: 300000,
      deliveryFee: 25000,
      insuranceFee: 5000,
      feePayer: FeePayer.RECEIVER,
      status: OrderStatus.DELIVERED,
      codSettlementStatus: CodSettlementStatus.SHORTFALL_PENDING_REVIEW,
      shortfallAmount: 30000,
    });
    const rbStopId = await seedStop({ routeId, orderId: rbOrderId, sequenceNo: 2 });
    await seedPod(rbStopId, 300000);

    // Force failure when creating OrderStatusHistory AFTER Order has already been saved in the tx
    const createSpy = jest.spyOn(EntityManager.prototype, 'create').mockImplementationOnce(() => {
      throw new Error('Forced mid-tx history failure');
    });

    try {
      await expect(
        settlementsService.resolveShortfall(
          rbOrderId,
          {
            resolution: ShortfallResolution.DRIVER_DEBT_CONFIRMED,
            note: 'Trigger mid-transaction rollback test',
          },
          { sub: adminUserId, email: 'admin@smartexpress.vn', role: UserRole.ADMIN },
        ),
      ).rejects.toThrow('Forced mid-tx history failure');
    } finally {
      createSpy.mockRestore();
    }

    // Verify 100% rollback in live MySQL 8.0
    const [rbOrderAfter] = await queryRows<OrderDbRow>(`SELECT * FROM orders WHERE id = ?`, [
      rbOrderId,
    ]);
    expect(rbOrderAfter.cod_settlement_status).toBe(CodSettlementStatus.SHORTFALL_PENDING_REVIEW);
    expect(rbOrderAfter.shortfall_resolved_at).toBeNull();
    expect(rbOrderAfter.shortfall_resolution).toBeNull();
    expect(Number(rbOrderAfter.driver_debt_amount)).toBe(0);
    expect(rbOrderAfter.settled_shop_cod_amount).toBeNull();
  });
});
