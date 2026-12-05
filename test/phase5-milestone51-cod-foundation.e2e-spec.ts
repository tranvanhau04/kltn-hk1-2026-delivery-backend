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
} from '../src/entities/order.entity';
import { ServiceType } from '../src/entities/pricing-rule.entity';
import { UserRole } from '../src/entities/user.entity';
import { ShiftStatus } from '../src/entities/shift.entity';
import { DriverShiftStatus } from '../src/entities/driver.entity';
import { StopsService } from '../src/stops/stops.service';

interface DepotRow {
  id: string;
}

interface UserRow {
  id: string;
  email: string;
}

interface OrderDbRow {
  id: string;
  status: string;
  cod_amount: string;
  delivery_fee: string;
  insurance_fee: string;
  fee_payer: string;
  driver_collect_amount: string;
  cod_settlement_status: string;
  shortfall_amount: string;
  settled_shop_cod_amount: string | null;
  platform_fee_collected: string | null;
}

interface ShiftDbRow {
  id: string;
  status: string;
  cod_collected: string;
  cod_submitted: string;
  reconciled_by: string | null;
  reconciled_at: Date | null;
}

interface PodDbRow {
  id: string;
  stop_id: string;
  cod_collected: string;
}

interface StopDbRow {
  id: string;
  status: string;
}

interface PodResponseBody {
  success: boolean;
  data: {
    stopId: string;
    stopStatus: string;
    orderStatus: string;
    codCollected: number;
    expectedCollectAmount: number;
    shortfallAmount: number;
    codSettlementStatus: string;
    shiftCodCollected: number;
  };
}

interface ShiftSummaryBody {
  shiftStatus: string;
  assignedOrdersCount: number;
  deliveredOrdersCount: number;
  failedOrdersCount: number;
  pendingCodAmount: number;
  expectedCodAmount: number;
  collectedCodAmount: number;
  submittedCodAmount: number;
  discrepancyAmount: number;
  podShortfallAmount: number;
  shortfallOrdersCount: number;
}

interface ReconcileShiftBody {
  success: boolean;
  reconciled: boolean;
  hasDiscrepancy: boolean;
  codCollected: number;
  codSubmitted: number;
  discrepancy: number;
  reconciledOrderIds: string[];
  shortfallOrderIds: string[];
  message: string;
}

interface BulkReconcileBody {
  success: boolean;
  reconciledCount: number;
  reconciledShiftIds: string[];
  reconciledOrdersCount: number;
  reconciledOrderIds: string[];
  skippedCount: number;
  message: string;
}

describe('Phase 5 Milestone 5.1 — Backend COD Foundation & Shift Reconciliation (Live MySQL 8.0)', () => {
  let app: INestApplication<App>;
  let dataSource: DataSource;
  let jwtService: JwtService;
  let stopsService: StopsService;

  const mockS3Service = {
    uploadFile: jest.fn().mockResolvedValue({ key: 'pod/m51-e2e-test.png' }),
    getPresignedUrl: jest.fn().mockResolvedValue('https://s3.local/m51-e2e-test.png'),
    deleteFileWithRetry: jest.fn().mockResolvedValue(undefined),
  };

  let validPngBuffer: Buffer;
  let depotId = '';
  let adminToken = '';
  let adminUserId = '';

  const testDriverUserIds: string[] = [];
  const testShiftIds: string[] = [];
  const testRouteIds: string[] = [];
  const testStopIds: string[] = [];
  const testOrderIds: string[] = [];

  async function queryRows<T>(sql: string, params?: unknown[]): Promise<T[]> {
    const rows: unknown = await dataSource.query(sql, params);
    return rows as T[];
  }

  async function createTempDriver(label: string): Promise<{ userId: string; token: string }> {
    const userId = uuidv4();
    const uniqueDigits = `${Date.now()}${Math.floor(Math.random() * 1000)}`.slice(-8);
    const email = `m51-${label}-${uniqueDigits}@test.smartexpress.vn`;
    const phone = `08${uniqueDigits}`;

    await dataSource.query(
      `INSERT INTO users (id, email, password_hash, full_name, phone, role, status, created_at, updated_at)
       VALUES (?, ?, '$2b$10$dummyhashfortestonly0000000000000000000000000000000000', ?, ?, 'DRIVER', 'ACTIVE', NOW(), NOW())`,
      [userId, email, `M51 Driver ${label}`, phone],
    );

    await dataSource.query(
      `INSERT INTO drivers (user_id, depot_id, license_plate, vehicle_type, max_weight_kg, max_volume_m3, current_shift_status)
       VALUES (?, ?, ?, 'MOTORBIKE', 50, 0.5, 'OFFLINE')`,
      [userId, depotId, `59M5-${uniqueDigits.slice(-4)}`],
    );

    testDriverUserIds.push(userId);
    const token = jwtService.sign({ sub: userId, email, role: UserRole.DRIVER });
    return { userId, token };
  }

  async function seedShift(params: {
    driverId: string;
    status: ShiftStatus;
    codCollected?: number;
    codSubmitted?: number;
  }): Promise<string> {
    const id = uuidv4();
    await dataSource.query(
      `INSERT INTO shifts (id, driver_id, start_time, end_time, status, starting_cash_cod, cod_collected, cod_submitted, reconciled_by, reconciled_at, created_at, updated_at)
       VALUES (?, ?, NOW(), ?, ?, 0, ?, ?, NULL, NULL, NOW(), NOW())`,
      [
        id,
        params.driverId,
        params.status === ShiftStatus.OPEN ? null : new Date(),
        params.status,
        params.codCollected ?? 0,
        params.codSubmitted ?? 0,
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
       VALUES (?, ?, ?, ?, CURDATE(), 10.5, 30, ?, NOW())`,
      [id, depotId, params.driverId, params.shiftId, params.status ?? 'IN_PROGRESS'],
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
    const initialSettlement =
      params.codSettlementStatus ??
      (driverCollectAmount > 0 ? CodSettlementStatus.PENDING_COLLECTION : CodSettlementStatus.NONE);

    await dataSource.query(
      `INSERT INTO orders (
         id, code, depot_id, driver_id, receiver_name, receiver_phone, delivery_address,
         latitude, longitude, weight_kg, volume_m3, cod_amount, delivery_fee, insurance_fee,
         fee_payer, driver_collect_amount, cod_settlement_status, shortfall_amount, driver_debt_amount,
         pickup_method, service_type, source, declared_value, status, created_at, updated_at
       ) VALUES (
         ?, ?, ?, ?, 'Nguoi Nhan M51', '0901112233', '123 Le Loi, Q1, TP.HCM',
         10.77212, 106.69834, 1.5, 0.01, ?, ?, ?,
         ?, ?, ?, ?, 0,
         ?, ?, ?, 0, ?, NOW(), NOW()
       )`,
      [
        id,
        params.code,
        depotId,
        params.driverId,
        params.codAmount,
        params.deliveryFee,
        params.insuranceFee,
        params.feePayer,
        driverCollectAmount,
        initialSettlement,
        params.shortfallAmount ?? 0,
        PickupMethod.DROP_OFF_AT_HUB,
        ServiceType.STANDARD,
        OrderSource.ONLINE,
        params.status ?? OrderStatus.IN_TRANSIT,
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
      [id, params.routeId, params.orderId, params.sequenceNo, params.status ?? 'ARRIVED'],
    );
    testStopIds.push(id);
    return id;
  }

  async function seedPod(stopId: string, codCollected: number): Promise<string> {
    const id = uuidv4();
    await dataSource.query(
      `INSERT INTO proof_of_deliveries (id, stop_id, photo_url, cod_collected, confirmed_at)
       VALUES (?, ?, 'pod/seeded.png', ?, NOW())`,
      [id, stopId, codCollected],
    );
    return id;
  }

  beforeAll(async () => {
    validPngBuffer = await sharp({
      create: { width: 16, height: 16, channels: 3, background: { r: 10, g: 160, b: 90 } },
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
    stopsService = moduleFixture.get(StopsService);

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
        await dataSource.query(`DELETE FROM users WHERE id IN (${ph})`, testDriverUserIds);
      }
    }
    if (app) {
      await app.close();
    }
  });

  it('TC-01..05 & TC-10: SENDER full, RECEIVER full, RECEIVER POD shortfall, Shift Summary, and Matched Shift Reconciliation', async () => {
    const driver1 = await createTempDriver('d1');
    const shift1Id = await seedShift({
      driverId: driver1.userId,
      status: ShiftStatus.OPEN,
      codCollected: 0,
      codSubmitted: 0,
    });
    await dataSource.query(`UPDATE drivers SET current_shift_status = ? WHERE user_id = ?`, [
      DriverShiftStatus.ONLINE_READY,
      driver1.userId,
    ]);

    const route1Id = await seedRoute({
      driverId: driver1.userId,
      shiftId: shift1Id,
      status: 'IN_PROGRESS',
    });

    // Order A: SENDER pays shipping (cod=300k, delivery=25k, insurance=5k => driverCollect=300k)
    const orderSenderId = await seedOrder({
      code: `M51-SND-${Date.now()}`,
      driverId: driver1.userId,
      codAmount: 300000,
      deliveryFee: 25000,
      insuranceFee: 5000,
      feePayer: FeePayer.SENDER,
    });
    // Order B: RECEIVER pays shipping (cod=300k, delivery=25k, insurance=5k => driverCollect=330k)
    const orderReceiverFullId = await seedOrder({
      code: `M51-RCV-FULL-${Date.now()}`,
      driverId: driver1.userId,
      codAmount: 300000,
      deliveryFee: 25000,
      insuranceFee: 5000,
      feePayer: FeePayer.RECEIVER,
    });
    // Order C: RECEIVER pays shipping with POD shortfall (collect 300k / 330k)
    const orderReceiverShortId = await seedOrder({
      code: `M51-RCV-SF-${Date.now()}`,
      driverId: driver1.userId,
      codAmount: 300000,
      deliveryFee: 25000,
      insuranceFee: 5000,
      feePayer: FeePayer.RECEIVER,
    });

    const stopSenderId = await seedStop({
      routeId: route1Id,
      orderId: orderSenderId,
      sequenceNo: 1,
    });
    const stopReceiverFullId = await seedStop({
      routeId: route1Id,
      orderId: orderReceiverFullId,
      sequenceNo: 2,
    });
    const stopReceiverShortId = await seedStop({
      routeId: route1Id,
      orderId: orderReceiverShortId,
      sequenceNo: 3,
    });

    // 1. Over-collection rejected with 400
    await request(app.getHttpServer())
      .post(`/api/stops/${stopSenderId}/pod`)
      .set('Authorization', `Bearer ${driver1.token}`)
      .field('codCollected', '310000')
      .attach('file', validPngBuffer, { filename: 'pod.png', contentType: 'image/png' })
      .expect(400);

    // 2. TC-01 + TC-03: Submit POD full on SENDER order (300k)
    const resSender = await request(app.getHttpServer())
      .post(`/api/stops/${stopSenderId}/pod`)
      .set('Authorization', `Bearer ${driver1.token}`)
      .field('codCollected', '300000')
      .attach('file', validPngBuffer, { filename: 'pod.png', contentType: 'image/png' })
      .expect(200);
    const bodySender = resSender.body as PodResponseBody;
    expect(bodySender.data.codCollected).toBe(300000);
    expect(bodySender.data.expectedCollectAmount).toBe(300000);
    expect(bodySender.data.shortfallAmount).toBe(0);
    expect(bodySender.data.codSettlementStatus).toBe(CodSettlementStatus.COLLECTED_BY_DRIVER);

    // 3. TC-02 + TC-03: Submit POD full on RECEIVER order (330k = 300k + 25k + 5k)
    const resReceiverFull = await request(app.getHttpServer())
      .post(`/api/stops/${stopReceiverFullId}/pod`)
      .set('Authorization', `Bearer ${driver1.token}`)
      .field('codCollected', '330000')
      .attach('file', validPngBuffer, { filename: 'pod.png', contentType: 'image/png' })
      .expect(200);
    const bodyReceiverFull = resReceiverFull.body as PodResponseBody;
    expect(bodyReceiverFull.data.codCollected).toBe(330000);
    expect(bodyReceiverFull.data.expectedCollectAmount).toBe(330000);
    expect(bodyReceiverFull.data.shortfallAmount).toBe(0);
    expect(bodyReceiverFull.data.codSettlementStatus).toBe(CodSettlementStatus.COLLECTED_BY_DRIVER);

    // 4. TC-04: Submit POD shortfall on RECEIVER order (300k out of 330k)
    const resReceiverShort = await request(app.getHttpServer())
      .post(`/api/stops/${stopReceiverShortId}/pod`)
      .set('Authorization', `Bearer ${driver1.token}`)
      .field('codCollected', '300000')
      .attach('file', validPngBuffer, { filename: 'pod.png', contentType: 'image/png' })
      .expect(200);
    const bodyReceiverShort = resReceiverShort.body as PodResponseBody;
    expect(bodyReceiverShort.data.codCollected).toBe(300000);
    expect(bodyReceiverShort.data.expectedCollectAmount).toBe(330000);
    expect(bodyReceiverShort.data.shortfallAmount).toBe(30000);
    expect(bodyReceiverShort.data.codSettlementStatus).toBe(
      CodSettlementStatus.SHORTFALL_PENDING_REVIEW,
    );
    expect(bodyReceiverShort.data.shiftCodCollected).toBe(930000);

    // Verify DB state before shift close
    const [shortRowBefore] = await queryRows<OrderDbRow>(`SELECT * FROM orders WHERE id = ?`, [
      orderReceiverShortId,
    ]);
    expect(shortRowBefore.cod_settlement_status).toBe(CodSettlementStatus.SHORTFALL_PENDING_REVIEW);
    expect(Number(shortRowBefore.shortfall_amount)).toBe(30000);
    expect(shortRowBefore.settled_shop_cod_amount).toBeNull();
    expect(shortRowBefore.platform_fee_collected).toBeNull();

    // 5. TC-10: Shift Summary (even though route1 just became COMPLETED after last stop!)
    const summaryRes = await request(app.getHttpServer())
      .get('/api/driver/shift/summary')
      .set('Authorization', `Bearer ${driver1.token}`)
      .expect(200);
    const summary = summaryRes.body as ShiftSummaryBody;
    expect(summary.deliveredOrdersCount).toBe(3);
    expect(summary.expectedCodAmount).toBe(960000); // 300k + 330k + 330k
    expect(summary.collectedCodAmount).toBe(930000); // actual POD collected (NOT 900k codAmount!)
    expect(summary.pendingCodAmount).toBe(930000);
    expect(summary.submittedCodAmount).toBe(0);
    expect(summary.discrepancyAmount).toBe(930000);
    expect(summary.podShortfallAmount).toBe(30000);
    expect(summary.shortfallOrdersCount).toBe(1);

    // 6. Close shift declaring exact 930,000 collected
    await request(app.getHttpServer())
      .post(`/api/shifts/${shift1Id}/close`)
      .set('Authorization', `Bearer ${driver1.token}`)
      .send({ codSubmitted: 930000 })
      .expect(200);

    // 7. TC-05: Reconcile shift with full 930,000 submitted -> CLOSED;
    //    only full-POD orders become RECONCILED_AT_HUB, POD-shortfall order stays SHORTFALL_PENDING_REVIEW
    const recRes = await request(app.getHttpServer())
      .patch(`/api/reports/shifts/${shift1Id}/reconcile`)
      .set('Authorization', `Bearer ${adminToken}`)
      .send({ submittedAmount: 930000 })
      .expect(200);
    const recBody = recRes.body as ReconcileShiftBody;
    expect(recBody.reconciled).toBe(true);
    expect(recBody.hasDiscrepancy).toBe(false);
    expect(recBody.discrepancy).toBe(0);
    expect(recBody.reconciledOrderIds).toEqual(
      expect.arrayContaining([orderSenderId, orderReceiverFullId]),
    );
    expect(recBody.reconciledOrderIds).not.toContain(orderReceiverShortId);
    expect(recBody.shortfallOrderIds).toEqual([orderReceiverShortId]);

    const [shift1After] = await queryRows<ShiftDbRow>(`SELECT * FROM shifts WHERE id = ?`, [
      shift1Id,
    ]);
    expect(shift1After.status).toBe(ShiftStatus.CLOSED);
    expect(Number(shift1After.cod_collected)).toBe(930000);
    expect(Number(shift1After.cod_submitted)).toBe(930000);
    expect(shift1After.reconciled_at).not.toBeNull();

    const [senderAfter] = await queryRows<OrderDbRow>(`SELECT * FROM orders WHERE id = ?`, [
      orderSenderId,
    ]);
    expect(senderAfter.cod_settlement_status).toBe(CodSettlementStatus.RECONCILED_AT_HUB);
    expect(Number(senderAfter.settled_shop_cod_amount)).toBe(300000);
    expect(Number(senderAfter.platform_fee_collected)).toBe(0);

    const [rcvFullAfter] = await queryRows<OrderDbRow>(`SELECT * FROM orders WHERE id = ?`, [
      orderReceiverFullId,
    ]);
    expect(rcvFullAfter.cod_settlement_status).toBe(CodSettlementStatus.RECONCILED_AT_HUB);
    expect(Number(rcvFullAfter.settled_shop_cod_amount)).toBe(300000);
    expect(Number(rcvFullAfter.platform_fee_collected)).toBe(30000);

    const [rcvShortAfter] = await queryRows<OrderDbRow>(`SELECT * FROM orders WHERE id = ?`, [
      orderReceiverShortId,
    ]);
    expect(rcvShortAfter.cod_settlement_status).toBe(CodSettlementStatus.SHORTFALL_PENDING_REVIEW);
    expect(Number(rcvShortAfter.shortfall_amount)).toBe(30000);
    expect(rcvShortAfter.settled_shop_cod_amount).toBeNull();
    expect(rcvShortAfter.platform_fee_collected).toBeNull();
  });

  it('TC-06, TC-09, TC-11: Shift short submission preserves cod_submitted, does NOT close shift, and does NOT mark orders RECONCILED_AT_HUB', async () => {
    const driver2 = await createTempDriver('d2');
    const shift2Id = await seedShift({
      driverId: driver2.userId,
      status: ShiftStatus.PENDING_SETTLEMENT,
      codCollected: 500000,
      codSubmitted: 400000,
    });
    const route2Id = await seedRoute({
      driverId: driver2.userId,
      shiftId: shift2Id,
      status: 'COMPLETED',
    });
    const order2Id = await seedOrder({
      code: `M51-SH-SHORT-${Date.now()}`,
      driverId: driver2.userId,
      codAmount: 500000,
      deliveryFee: 25000,
      insuranceFee: 0,
      feePayer: FeePayer.SENDER,
      status: OrderStatus.DELIVERED,
      codSettlementStatus: CodSettlementStatus.COLLECTED_BY_DRIVER,
    });
    const stop2Id = await seedStop({
      routeId: route2Id,
      orderId: order2Id,
      sequenceNo: 1,
      status: 'COMPLETED',
    });
    await seedPod(stop2Id, 500000);

    const recRes = await request(app.getHttpServer())
      .patch(`/api/reports/shifts/${shift2Id}/reconcile`)
      .set('Authorization', `Bearer ${adminToken}`)
      .send({ submittedAmount: 400000 })
      .expect(200);
    const recBody = recRes.body as ReconcileShiftBody;

    expect(recBody.reconciled).toBe(false);
    expect(recBody.hasDiscrepancy).toBe(true);
    expect(recBody.discrepancy).toBe(100000);
    expect(recBody.reconciledOrderIds).toEqual([]);
    expect(recBody.shortfallOrderIds).toEqual([order2Id]);

    const [shift2After] = await queryRows<ShiftDbRow>(`SELECT * FROM shifts WHERE id = ?`, [
      shift2Id,
    ]);
    expect(shift2After.status).toBe(ShiftStatus.PENDING_SETTLEMENT);
    expect(shift2After.reconciled_at).toBeNull();
    // Actual submitted amount MUST be preserved, never overwritten to 500000
    expect(Number(shift2After.cod_submitted)).toBe(400000);
    expect(Number(shift2After.cod_collected)).toBe(500000);

    const [order2After] = await queryRows<OrderDbRow>(`SELECT * FROM orders WHERE id = ?`, [
      order2Id,
    ]);
    expect(order2After.cod_settlement_status).toBe(CodSettlementStatus.SHORTFALL_PENDING_REVIEW);
    expect(order2After.cod_settlement_status).not.toBe(CodSettlementStatus.RECONCILED_AT_HUB);
    expect(order2After.settled_shop_cod_amount).toBeNull();
  });

  it('TC-07, TC-08, TC-09: Bulk reconcile blocks shortfall/discrepancy without overwriting cod_submitted and succeeds only when all shifts match cleanly', async () => {
    const driver3 = await createTempDriver('d3');
    const driver4 = await createTempDriver('d4');

    // Shift A: matched (250k collected, 250k submitted, full POD)
    const shiftAId = await seedShift({
      driverId: driver3.userId,
      status: ShiftStatus.PENDING_SETTLEMENT,
      codCollected: 250000,
      codSubmitted: 250000,
    });
    const routeAId = await seedRoute({
      driverId: driver3.userId,
      shiftId: shiftAId,
      status: 'COMPLETED',
    });
    const orderAId = await seedOrder({
      code: `M51-BLK-OK1-${Date.now()}`,
      driverId: driver3.userId,
      codAmount: 250000,
      deliveryFee: 20000,
      insuranceFee: 0,
      feePayer: FeePayer.SENDER,
      status: OrderStatus.DELIVERED,
      codSettlementStatus: CodSettlementStatus.COLLECTED_BY_DRIVER,
    });
    const stopAId = await seedStop({
      routeId: routeAId,
      orderId: orderAId,
      sequenceNo: 1,
      status: 'COMPLETED',
    });
    await seedPod(stopAId, 250000);

    // Shift B: discrepancy (200k collected, 0 submitted — previously overwritten by bug!)
    const shiftBId = await seedShift({
      driverId: driver4.userId,
      status: ShiftStatus.PENDING_SETTLEMENT,
      codCollected: 200000,
      codSubmitted: 0,
    });
    const routeBId = await seedRoute({
      driverId: driver4.userId,
      shiftId: shiftBId,
      status: 'COMPLETED',
    });
    const orderBId = await seedOrder({
      code: `M51-BLK-ZERO-${Date.now()}`,
      driverId: driver4.userId,
      codAmount: 200000,
      deliveryFee: 20000,
      insuranceFee: 0,
      feePayer: FeePayer.SENDER,
      status: OrderStatus.DELIVERED,
      codSettlementStatus: CodSettlementStatus.COLLECTED_BY_DRIVER,
    });
    const stopBId = await seedStop({
      routeId: routeBId,
      orderId: orderBId,
      sequenceNo: 1,
      status: 'COMPLETED',
    });
    await seedPod(stopBId, 200000);

    // Shift C: matched cash (300k/300k), BUT contains POD shortfall order (300k/330k)
    const shiftCId = await seedShift({
      driverId: driver4.userId,
      status: ShiftStatus.PENDING_SETTLEMENT,
      codCollected: 300000,
      codSubmitted: 300000,
    });
    const routeCId = await seedRoute({
      driverId: driver4.userId,
      shiftId: shiftCId,
      status: 'COMPLETED',
    });
    const orderCId = await seedOrder({
      code: `M51-BLK-PODSF-${Date.now()}`,
      driverId: driver4.userId,
      codAmount: 300000,
      deliveryFee: 25000,
      insuranceFee: 5000,
      feePayer: FeePayer.RECEIVER,
      status: OrderStatus.DELIVERED,
      codSettlementStatus: CodSettlementStatus.SHORTFALL_PENDING_REVIEW,
      shortfallAmount: 30000,
    });
    const stopCId = await seedStop({
      routeId: routeCId,
      orderId: orderCId,
      sequenceNo: 1,
      status: 'COMPLETED',
    });
    await seedPod(stopCId, 300000);

    // TC-07a: Bulk reconcile including shift with codSubmitted=0 MUST fail 400 with ZERO partial updates
    await request(app.getHttpServer())
      .post('/api/reports/shifts/bulk-reconcile')
      .set('Authorization', `Bearer ${adminToken}`)
      .send({ shiftIds: [shiftAId, shiftBId] })
      .expect(400);

    const [shiftAAfterFail] = await queryRows<ShiftDbRow>(`SELECT * FROM shifts WHERE id = ?`, [
      shiftAId,
    ]);
    const [shiftBAfterFail] = await queryRows<ShiftDbRow>(`SELECT * FROM shifts WHERE id = ?`, [
      shiftBId,
    ]);
    const [orderAAfterFail] = await queryRows<OrderDbRow>(`SELECT * FROM orders WHERE id = ?`, [
      orderAId,
    ]);
    expect(shiftAAfterFail.status).toBe(ShiftStatus.PENDING_SETTLEMENT);
    expect(shiftBAfterFail.status).toBe(ShiftStatus.PENDING_SETTLEMENT);
    expect(Number(shiftBAfterFail.cod_submitted)).toBe(0); // NEVER overwritten to 200000!
    expect(orderAAfterFail.cod_settlement_status).toBe(CodSettlementStatus.COLLECTED_BY_DRIVER);

    // TC-07b: Bulk reconcile including shift with POD shortfall order MUST fail 400
    await request(app.getHttpServer())
      .post('/api/reports/shifts/bulk-reconcile')
      .set('Authorization', `Bearer ${adminToken}`)
      .send({ shiftIds: [shiftAId, shiftCId] })
      .expect(400);

    const [shiftCAfterFail] = await queryRows<ShiftDbRow>(`SELECT * FROM shifts WHERE id = ?`, [
      shiftCId,
    ]);
    expect(shiftCAfterFail.status).toBe(ShiftStatus.PENDING_SETTLEMENT);

    // TC-08: Bulk reconcile of clean matched shifts (Shift A + Shift D) succeeds and promotes orders
    const shiftDId = await seedShift({
      driverId: driver4.userId,
      status: ShiftStatus.PENDING_SETTLEMENT,
      codCollected: 330000,
      codSubmitted: 330000,
    });
    const routeDId = await seedRoute({
      driverId: driver4.userId,
      shiftId: shiftDId,
      status: 'COMPLETED',
    });
    const orderDId = await seedOrder({
      code: `M51-BLK-OK2-${Date.now()}`,
      driverId: driver4.userId,
      codAmount: 300000,
      deliveryFee: 25000,
      insuranceFee: 5000,
      feePayer: FeePayer.RECEIVER,
      status: OrderStatus.DELIVERED,
      codSettlementStatus: CodSettlementStatus.COLLECTED_BY_DRIVER,
    });
    const stopDId = await seedStop({
      routeId: routeDId,
      orderId: orderDId,
      sequenceNo: 1,
      status: 'COMPLETED',
    });
    await seedPod(stopDId, 330000);

    const bulkOkRes = await request(app.getHttpServer())
      .post('/api/reports/shifts/bulk-reconcile')
      .set('Authorization', `Bearer ${adminToken}`)
      .send({ shiftIds: [shiftAId, shiftDId] })
      .expect(200);
    const bulkBody = bulkOkRes.body as BulkReconcileBody;
    expect(bulkBody.success).toBe(true);
    expect(bulkBody.reconciledCount).toBe(2);
    expect(bulkBody.reconciledOrdersCount).toBe(2);

    const [orderAAfterOk] = await queryRows<OrderDbRow>(`SELECT * FROM orders WHERE id = ?`, [
      orderAId,
    ]);
    const [orderDAfterOk] = await queryRows<OrderDbRow>(`SELECT * FROM orders WHERE id = ?`, [
      orderDId,
    ]);
    expect(orderAAfterOk.cod_settlement_status).toBe(CodSettlementStatus.RECONCILED_AT_HUB);
    expect(Number(orderAAfterOk.settled_shop_cod_amount)).toBe(250000);
    expect(Number(orderAAfterOk.platform_fee_collected)).toBe(0);

    expect(orderDAfterOk.cod_settlement_status).toBe(CodSettlementStatus.RECONCILED_AT_HUB);
    expect(Number(orderDAfterOk.settled_shop_cod_amount)).toBe(300000);
    expect(Number(orderDAfterOk.platform_fee_collected)).toBe(30000);
  });

  it('TC-12: Live MySQL transaction rolls back completely when an error occurs mid-transaction in submitPod', async () => {
    const driver5 = await createTempDriver('d5');
    const shift5Id = await seedShift({
      driverId: driver5.userId,
      status: ShiftStatus.OPEN,
      codCollected: 0,
      codSubmitted: 0,
    });
    const route5Id = await seedRoute({
      driverId: driver5.userId,
      shiftId: shift5Id,
      status: 'IN_PROGRESS',
    });
    const order5Id = await seedOrder({
      code: `M51-RB-${Date.now()}`,
      driverId: driver5.userId,
      codAmount: 450000,
      deliveryFee: 25000,
      insuranceFee: 0,
      feePayer: FeePayer.SENDER,
    });
    const stop5Id = await seedStop({
      routeId: route5Id,
      orderId: order5Id,
      sequenceNo: 1,
      status: 'ARRIVED',
    });

    // Inject a mid-transaction failure right after POD, Stop, Order, and History have been saved
    const spy = jest
      .spyOn(EntityManager.prototype, 'increment')
      .mockRejectedValueOnce(new Error('Forced mid-tx failure'));

    const multerFile = {
      fieldname: 'file',
      originalname: 'pod.png',
      encoding: '7bit',
      mimetype: 'image/png',
      size: validPngBuffer.length,
      buffer: validPngBuffer,
    } as Express.Multer.File;

    try {
      await expect(
        stopsService.submitPod(stop5Id, { codCollected: 450000 }, multerFile, {
          sub: driver5.userId,
          email: 'd5@test.vn',
          role: UserRole.DRIVER,
        }),
      ).rejects.toThrow('Forced mid-tx failure');
    } finally {
      spy.mockRestore();
    }

    // Verify 100% rollback in live MySQL 8.0
    const pods = await queryRows<PodDbRow>(
      `SELECT id, stop_id, cod_collected FROM proof_of_deliveries WHERE stop_id = ?`,
      [stop5Id],
    );
    expect(pods).toHaveLength(0);

    const [stop5After] = await queryRows<StopDbRow>(`SELECT id, status FROM stops WHERE id = ?`, [
      stop5Id,
    ]);
    expect(stop5After.status).toBe('ARRIVED');

    const [order5After] = await queryRows<OrderDbRow>(`SELECT * FROM orders WHERE id = ?`, [
      order5Id,
    ]);
    expect(order5After.status).toBe(OrderStatus.IN_TRANSIT);
    expect(order5After.cod_settlement_status).toBe(CodSettlementStatus.PENDING_COLLECTION);

    const [shift5After] = await queryRows<ShiftDbRow>(`SELECT * FROM shifts WHERE id = ?`, [
      shift5Id,
    ]);
    expect(Number(shift5After.cod_collected)).toBe(0);
    expect(mockS3Service.deleteFileWithRetry).toHaveBeenCalledWith('pod/m51-e2e-test.png');
  });
});
