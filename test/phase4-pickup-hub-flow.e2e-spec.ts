process.env.JWT_SECRET = process.env.JWT_SECRET || 'test-jwt-secret-key-for-e2e-testing-123456';
process.env.JWT_REFRESH_SECRET =
  process.env.JWT_REFRESH_SECRET || 'test-jwt-refresh-secret-for-e2e-testing-123456';

import { Test, TestingModule } from '@nestjs/testing';
import { INestApplication, ValidationPipe } from '@nestjs/common';
import request from 'supertest';
import { App } from 'supertest/types';
import { DataSource } from 'typeorm';
import { JwtService } from '@nestjs/jwt';
import { AppModule } from '../src/app.module';
import { GeocodingService } from '../src/geocoding/geocoding.service';
import { OsrmDistanceStrategy } from '../src/vrp/strategies/osrm-distance.strategy';
import { OrderStatus, PickupMethod } from '../src/entities/order.entity';
import { PickupTaskStatus } from '../src/entities/pickup-task.entity';
import { UserRole } from '../src/entities/user.entity';

interface AuthBody {
  accessToken: string;
  user: { id: string; role: string; phone: string };
}

interface DepotRow {
  id: string;
  name: string;
  region_id: string;
}

interface DriverRow {
  user_id: string;
  depot_id: string;
  full_name: string;
}

interface UserRow {
  id: string;
  email: string;
  role: string;
}

interface CreatedOrderBody {
  id: string;
  code: string;
  status: string;
}

interface PendingOrdersBody {
  data: Array<{ id: string; code: string; status: string }>;
}

interface TaskOrderSummary {
  id: string;
  code: string;
  status: string;
  pickedUpAt?: string | null;
}

interface SerializedTaskBody {
  id: string;
  status: string;
  activeOrderId: string | null;
  order: TaskOrderSummary;
}

interface AssignPickupBody {
  success: boolean;
  task: SerializedTaskBody;
}

interface DriverTaskListBody {
  success: boolean;
  data: Array<{ id: string; status: string }>;
}

interface DriverTaskSingleBody {
  success: boolean;
  data: SerializedTaskBody;
}

interface ScanInboundBody {
  success: boolean;
  order: { id: string; code: string; status: string };
  pickupTask: { id: string; status: string; activeOrderId: string | null } | null;
}

interface SortReadyBody {
  success: boolean;
  order: { id: string; code: string; status: string; depotId: string };
}

interface PoolOrderItem {
  id: string;
  code: string;
}

interface PublicTrackingBody {
  status: string;
  timeline: Array<{ status: string }>;
}

describe('Phase 4 – First-Mile Pickup, Hub Intake, VRP Handoff & RBAC (Live Integration)', () => {
  let app: INestApplication<App>;
  let dataSource: DataSource;
  let jwtService: JwtService;

  const mockGeocodingService = {
    geocodeAddress: jest.fn(),
    reverseGeocode: jest.fn(),
  };

  const mockOsrmStrategy = {
    fetchRouteDistanceWithStatus: jest.fn().mockResolvedValue({
      status: 'OK',
      distanceKm: 6.4,
      durationMin: 18,
    }),
    buildCostMatrix: jest.fn(),
    fetchOsrmTable: jest.fn(),
    fetchRouteGeometry: jest.fn(),
  };

  const suffix = String(Date.now()).slice(-7);
  const customerPhone = `095${suffix}`;
  let customerToken = '';
  let customerId = '';
  let dispatcherToken = '';
  let driverAToken = '';
  let driverAId = '';
  let driverBToken = '';

  let hub1: DepotRow;
  let hub2: DepotRow;

  const createdOrderIds: string[] = [];

  async function queryRows<T>(sql: string, params?: unknown[]): Promise<T[]> {
    const rows: unknown = await dataSource.query(sql, params);
    return rows as T[];
  }

  beforeAll(async () => {
    const moduleFixture: TestingModule = await Test.createTestingModule({
      imports: [AppModule],
    })
      .overrideProvider(GeocodingService)
      .useValue(mockGeocodingService)
      .overrideProvider(OsrmDistanceStrategy)
      .useValue(mockOsrmStrategy)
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

    // 1. Register test customer
    const regRes = await request(app.getHttpServer())
      .post('/api/auth/register')
      .send({
        fullName: 'Phase4 Test Shop',
        phone: customerPhone,
        password: 'Password123',
      })
      .expect(201);
    const regBody = regRes.body as AuthBody;
    customerToken = regBody.accessToken;
    customerId = regBody.user.id;

    // 2. Load real Hubs (same HCM region)
    const depots = await queryRows<DepotRow>(
      'SELECT id, name, region_id FROM depots ORDER BY name ASC LIMIT 3',
    );
    expect(depots.length).toBeGreaterThanOrEqual(2);
    hub1 = depots[0];
    hub2 = depots.find((d) => d.region_id === hub1.region_id && d.id !== hub1.id) || depots[1];

    // 3. Load real Dispatcher/Admin user and sign valid JWT
    const dispatchers = await queryRows<UserRow>(
      "SELECT id, email, role FROM users WHERE role IN ('DISPATCHER', 'ADMIN') AND status = 'ACTIVE' LIMIT 1",
    );
    expect(dispatchers.length).toBeGreaterThanOrEqual(1);
    dispatcherToken = jwtService.sign({
      sub: dispatchers[0].id,
      email: dispatchers[0].email,
      role: dispatchers[0].role as UserRole,
    });

    // 4. Load 2 real active Drivers in hub1's region
    const drivers = await queryRows<DriverRow>(
      `SELECT d.user_id, d.depot_id, u.full_name
       FROM drivers d
       JOIN users u ON u.id = d.user_id
       JOIN depots dep ON dep.id = d.depot_id
       WHERE u.status = 'ACTIVE' AND dep.region_id = ?
       LIMIT 2`,
      [hub1.region_id],
    );
    expect(drivers.length).toBeGreaterThanOrEqual(2);
    driverAId = drivers[0].user_id;
    driverAToken = jwtService.sign({
      sub: driverAId,
      email: 'driverA@test.vn',
      role: UserRole.DRIVER,
    });
    driverBToken = jwtService.sign({
      sub: drivers[1].user_id,
      email: 'driverB@test.vn',
      role: UserRole.DRIVER,
    });
  }, 30000);

  afterAll(async () => {
    if (dataSource && dataSource.isInitialized) {
      if (createdOrderIds.length > 0) {
        const placeholders = createdOrderIds.map(() => '?').join(',');
        await dataSource.query(
          `DELETE FROM pickup_tasks WHERE order_id IN (${placeholders})`,
          createdOrderIds,
        );
        await dataSource.query(
          `DELETE FROM order_status_histories WHERE order_id IN (${placeholders})`,
          createdOrderIds,
        );
        await dataSource.query(`DELETE FROM orders WHERE id IN (${placeholders})`, createdOrderIds);
      }
      if (customerId) {
        await dataSource.query('DELETE FROM customer_addresses WHERE customer_id = ?', [
          customerId,
        ]);
        await dataSource.query('DELETE FROM users WHERE id = ?', [customerId]);
      }
    }
    if (app) {
      await app.close();
    }
  });

  it('Completes full 20-step First-Mile Pickup -> Hub Intake -> VRP Pool Handoff flow with DB invariants', async () => {
    // Step 1: Customer creates DOOR_PICKUP order -> CREATED
    const createRes = await request(app.getHttpServer())
      .post('/api/customer/orders')
      .set('Authorization', `Bearer ${customerToken}`)
      .send({
        pickupMethod: PickupMethod.DOOR_PICKUP,
        serviceType: 'STANDARD',
        feePayer: 'RECEIVER',
        senderName: 'Phase4 Test Shop',
        senderPhone: customerPhone,
        pickupAddress: '12 Nguyễn Văn Bảo, Gò Vấp, TP.HCM',
        pickupLatitude: 10.8222,
        pickupLongitude: 106.6875,
        receiverName: 'Nguyễn Văn Nhận',
        receiverPhone: '0901234567',
        deliveryAddress: '45 Điện Biên Phủ, Bình Thạnh, TP.HCM',
        deliveryLatitude: 10.7983,
        deliveryLongitude: 106.7118,
        itemName: 'Áo sơ mi',
        weightKg: 1.5,
        declaredValue: 300000,
        codAmount: 250000,
      })
      .expect(201);

    const createdOrder = createRes.body as CreatedOrderBody;
    const orderId = createdOrder.id;
    const orderCode = createdOrder.code;
    createdOrderIds.push(orderId);
    expect(createdOrder.status).toBe(OrderStatus.CREATED);

    // Step 2: Dispatcher sees order in pending-orders
    const pendingRes = await request(app.getHttpServer())
      .get('/api/pickups/pending-orders')
      .query({ search: orderCode })
      .set('Authorization', `Bearer ${dispatcherToken}`)
      .expect(200);
    const pendingBody = pendingRes.body as PendingOrdersBody;
    expect(pendingBody.data.some((o) => o.id === orderId)).toBe(true);

    // Step 3: Dispatcher confirms CREATED -> CONFIRMED
    await request(app.getHttpServer())
      .post(`/api/pickups/orders/${orderId}/confirm`)
      .set('Authorization', `Bearer ${dispatcherToken}`)
      .send({ pickupDepotId: hub1.id })
      .expect(200);

    // Step 4: Dispatcher assigns Driver A -> PickupTask ASSIGNED & Order PICKUP_ASSIGNED
    const assignRes = await request(app.getHttpServer())
      .post('/api/pickups/assign')
      .set('Authorization', `Bearer ${dispatcherToken}`)
      .send({ orderId, driverId: driverAId, targetHubId: hub1.id })
      .expect(201);

    const assignBody = assignRes.body as AssignPickupBody;
    const taskId = assignBody.task.id;
    expect(assignBody.task.status).toBe(PickupTaskStatus.ASSIGNED);
    expect(assignBody.task.activeOrderId).toBe(orderId);
    expect(assignBody.task.order.status).toBe(OrderStatus.PICKUP_ASSIGNED);

    // Step 5: Duplicate assign rejected with 409 Conflict
    await request(app.getHttpServer())
      .post('/api/pickups/assign')
      .set('Authorization', `Bearer ${dispatcherToken}`)
      .send({ orderId, driverId: driverAId, targetHubId: hub1.id })
      .expect(409);

    // Step 6: Q5 guard - Customer can NO LONGER self-cancel once PICKUP_ASSIGNED
    await request(app.getHttpServer())
      .patch(`/api/customer/orders/${orderId}/cancel`)
      .set('Authorization', `Bearer ${customerToken}`)
      .send({ reason: 'Đổi ý' })
      .expect(409);

    // Step 7: RBAC - Driver B cannot view or act on Driver A's task
    await request(app.getHttpServer())
      .get(`/api/driver/pickups/${taskId}`)
      .set('Authorization', `Bearer ${driverBToken}`)
      .expect(403);

    // Step 8: Driver A sees task in GET /api/driver/pickups
    const driverListRes = await request(app.getHttpServer())
      .get('/api/driver/pickups')
      .set('Authorization', `Bearer ${driverAToken}`)
      .expect(200);
    const driverListBody = driverListRes.body as DriverTaskListBody;
    expect(driverListBody.data.some((t) => t.id === taskId)).toBe(true);

    // Step 9: Driver A starts pickup -> PICKING_UP
    const startRes = await request(app.getHttpServer())
      .patch(`/api/driver/pickups/${taskId}/start`)
      .set('Authorization', `Bearer ${driverAToken}`)
      .expect(200);
    const startBody = startRes.body as DriverTaskSingleBody;
    expect(startBody.data.status).toBe(PickupTaskStatus.PICKING_UP);
    expect(startBody.data.order.status).toBe(OrderStatus.PICKING_UP);

    // Step 10: Driver A confirms picked up -> PICKED_UP
    const pickedRes = await request(app.getHttpServer())
      .post(`/api/driver/pickups/${taskId}/picked-up`)
      .set('Authorization', `Bearer ${driverAToken}`)
      .send({ note: 'Đã nhận đủ 1 kiện nguyên vẹn' })
      .expect(200);
    const pickedBody = pickedRes.body as DriverTaskSingleBody;
    expect(pickedBody.data.status).toBe(PickupTaskStatus.PICKED_UP);
    expect(pickedBody.data.order.status).toBe(OrderStatus.PICKED_UP);
    expect(pickedBody.data.order.pickedUpAt).toBeTruthy();

    // Step 11: Hub scan BEFORE driver handover is rejected (409)
    await request(app.getHttpServer())
      .post('/api/hub/scan-inbound')
      .set('Authorization', `Bearer ${dispatcherToken}`)
      .send({ orderCode, hubId: hub1.id })
      .expect(409);

    // Step 12: Driver A hands over at Hub -> PickupTask = HANDOVER_PENDING, Order STAYS PICKED_UP!
    const handoverRes = await request(app.getHttpServer())
      .post(`/api/driver/pickups/${taskId}/handover-hub`)
      .set('Authorization', `Bearer ${driverAToken}`)
      .send({ note: 'Bàn giao quầy nhận Hub 01' })
      .expect(200);
    const handoverBody = handoverRes.body as DriverTaskSingleBody;
    expect(handoverBody.data.status).toBe(PickupTaskStatus.HANDOVER_PENDING);
    expect(handoverBody.data.order.status).toBe(OrderStatus.PICKED_UP);

    // Verify directly in MySQL that Order is NOT AT_HUB yet
    const dbOrderBeforeScan = await queryRows<{ status: string; hub_arrived_at: Date | null }>(
      'SELECT status, hub_arrived_at FROM orders WHERE id = ?',
      [orderId],
    );
    expect(dbOrderBeforeScan[0].status).toBe(OrderStatus.PICKED_UP);
    expect(dbOrderBeforeScan[0].hub_arrived_at).toBeNull();

    // Step 13: Hub scan with WRONG Hub rejected (400)
    await request(app.getHttpServer())
      .post('/api/hub/scan-inbound')
      .set('Authorization', `Bearer ${dispatcherToken}`)
      .send({ orderCode, hubId: hub2.id })
      .expect(400);

    // Step 14: Hub scans inbound with CORRECT Hub -> PickupTask COMPLETED (active_order_id=NULL) & Order AT_HUB
    const scanRes = await request(app.getHttpServer())
      .post('/api/hub/scan-inbound')
      .set('Authorization', `Bearer ${dispatcherToken}`)
      .send({ orderCode, hubId: hub1.id })
      .expect(200);
    const scanBody = scanRes.body as ScanInboundBody;
    expect(scanBody.order.status).toBe(OrderStatus.AT_HUB);
    expect(scanBody.pickupTask?.status).toBe(PickupTaskStatus.COMPLETED);
    expect(scanBody.pickupTask?.activeOrderId).toBeNull();

    // Verify DB state directly
    const dbTaskAfterScan = await queryRows<{
      status: string;
      active_order_id: string | null;
      completed_at: Date | null;
    }>('SELECT status, active_order_id, completed_at FROM pickup_tasks WHERE id = ?', [taskId]);
    expect(dbTaskAfterScan[0].status).toBe(PickupTaskStatus.COMPLETED);
    expect(dbTaskAfterScan[0].active_order_id).toBeNull();
    expect(dbTaskAfterScan[0].completed_at).toBeTruthy();

    // Step 15: Duplicate scan rejected (409)
    await request(app.getHttpServer())
      .post('/api/hub/scan-inbound')
      .set('Authorization', `Bearer ${dispatcherToken}`)
      .send({ orderCode, hubId: hub1.id })
      .expect(409);

    // Step 16: Hub sorts ready to Delivery Hub (hub2):
    // - If hub2 !== hub1: branches to READY_FOR_TRANSFER -> create/dispatch/arrive HubTransfer -> sort-ready at hub2 -> NEW
    // - If hub2 === hub1: immediately transitions AT_HUB -> NEW
    const sortRes = await request(app.getHttpServer())
      .post('/api/hub/sort-ready')
      .set('Authorization', `Bearer ${dispatcherToken}`)
      .send({ orderId, deliveryDepotId: hub2.id })
      .expect(200);
    const sortBody = sortRes.body as SortReadyBody;
    expect(sortBody.order.depotId).toBe(hub2.id);

    if (hub1.id !== hub2.id) {
      expect(sortBody.order.status).toBe(OrderStatus.READY_FOR_TRANSFER);

      // Middle-mile transfer: create -> dispatch (IN_TRANSFER) -> arrive at hub2 (AT_HUB) -> sort-ready at hub2 (NEW)
      const createTrfRes = await request(app.getHttpServer())
        .post('/api/transfers')
        .set('Authorization', `Bearer ${dispatcherToken}`)
        .send({
          fromDepotId: hub1.id,
          toDepotId: hub2.id,
          orderIds: [orderId],
          vehiclePlate: '51C-E2E99',
          driverName: 'Tài xế Trung Chuyển E2E',
        })
        .expect(201);
      const transferId = (createTrfRes.body as { id: string }).id;

      await request(app.getHttpServer())
        .post(`/api/transfers/${transferId}/dispatch`)
        .set('Authorization', `Bearer ${dispatcherToken}`)
        .send({})
        .expect(200);

      await request(app.getHttpServer())
        .post(`/api/transfers/${transferId}/arrive`)
        .set('Authorization', `Bearer ${dispatcherToken}`)
        .send({})
        .expect(200);

      const destSortRes = await request(app.getHttpServer())
        .post('/api/hub/sort-ready')
        .set('Authorization', `Bearer ${dispatcherToken}`)
        .send({ orderId, deliveryDepotId: hub2.id })
        .expect(200);
      expect((destSortRes.body as SortReadyBody).order.status).toBe(OrderStatus.NEW);
    } else {
      expect(sortBody.order.status).toBe(OrderStatus.NEW);
    }

    // Step 17: Order immediately appears in VRP order pool filtered strictly by hubId=hub2.id (and NOT hub1.id)
    const poolRes = await request(app.getHttpServer())
      .get('/api/orders/pool')
      .query({ hubId: hub2.id })
      .set('Authorization', `Bearer ${dispatcherToken}`)
      .expect(200);
    const rawPool = poolRes.body as PoolOrderItem[] | { data: PoolOrderItem[] };
    const poolItems = Array.isArray(rawPool) ? rawPool : rawPool.data;
    expect(poolItems.some((o) => o.id === orderId)).toBe(true);

    if (hub1.id !== hub2.id) {
      const otherHubPoolRes = await request(app.getHttpServer())
        .get('/api/orders/pool')
        .query({ hubId: hub1.id })
        .set('Authorization', `Bearer ${dispatcherToken}`)
        .expect(200);
      const otherRaw = otherHubPoolRes.body as PoolOrderItem[] | { data: PoolOrderItem[] };
      const otherItems = Array.isArray(otherRaw) ? otherRaw : otherRaw.data;
      expect(otherItems.some((o) => o.id === orderId)).toBe(false);
    }

    // Step 18: Public tracking reflects full timeline cleanly
    const trackRes = await request(app.getHttpServer())
      .get(`/api/tracking/public/${orderCode}`)
      .expect(200);
    const trackBody = trackRes.body as PublicTrackingBody;
    expect(trackBody.status).toBe(OrderStatus.NEW);
    expect(trackBody.timeline.length).toBeGreaterThanOrEqual(6);
  });

  it('Handles Pickup Failure -> Re-assignment cleanly while preserving failed history', async () => {
    const createRes = await request(app.getHttpServer())
      .post('/api/customer/orders')
      .set('Authorization', `Bearer ${customerToken}`)
      .send({
        pickupMethod: PickupMethod.DOOR_PICKUP,
        serviceType: 'STANDARD',
        feePayer: 'SENDER',
        senderName: 'Phase4 Fail Shop',
        senderPhone: customerPhone,
        pickupAddress: '12 Nguyễn Văn Bảo, Gò Vấp, TP.HCM',
        pickupLatitude: 10.8222,
        pickupLongitude: 106.6875,
        receiverName: 'Khách Nhận 2',
        receiverPhone: '0907654321',
        deliveryAddress: '100 Lê Lợi, Quận 1, TP.HCM',
        deliveryLatitude: 10.7721,
        deliveryLongitude: 106.6983,
        itemName: 'Phụ kiện điện thoại',
        weightKg: 1,
        declaredValue: 150000,
        codAmount: 100000,
      })
      .expect(201);

    const createdOrder = createRes.body as CreatedOrderBody;
    const orderId = createdOrder.id;
    createdOrderIds.push(orderId);

    await request(app.getHttpServer())
      .post(`/api/pickups/orders/${orderId}/confirm`)
      .set('Authorization', `Bearer ${dispatcherToken}`)
      .send({ pickupDepotId: hub1.id })
      .expect(200);

    const firstAssign = await request(app.getHttpServer())
      .post('/api/pickups/assign')
      .set('Authorization', `Bearer ${dispatcherToken}`)
      .send({ orderId, driverId: driverAId, targetHubId: hub1.id })
      .expect(201);
    const firstAssignBody = firstAssign.body as AssignPickupBody;
    const task1Id = firstAssignBody.task.id;

    await request(app.getHttpServer())
      .patch(`/api/driver/pickups/${task1Id}/start`)
      .set('Authorization', `Bearer ${driverAToken}`)
      .expect(200);

    // Driver fails pickup
    const failRes = await request(app.getHttpServer())
      .post(`/api/driver/pickups/${task1Id}/fail`)
      .set('Authorization', `Bearer ${driverAToken}`)
      .send({ failureReason: 'Shop đóng cửa, không liên lạc được' })
      .expect(200);
    const failBody = failRes.body as DriverTaskSingleBody;
    expect(failBody.data.status).toBe(PickupTaskStatus.FAILED);
    expect(failBody.data.activeOrderId).toBeNull();
    expect(failBody.data.order.status).toBe(OrderStatus.CONFIRMED);

    // Dispatcher re-assigns a NEW PickupTask for the same order -> succeeds!
    const secondAssign = await request(app.getHttpServer())
      .post('/api/pickups/assign')
      .set('Authorization', `Bearer ${dispatcherToken}`)
      .send({ orderId, driverId: driverAId, targetHubId: hub1.id })
      .expect(201);
    const secondAssignBody = secondAssign.body as AssignPickupBody;
    expect(secondAssignBody.task.id).not.toBe(task1Id);
    expect(secondAssignBody.task.status).toBe(PickupTaskStatus.ASSIGNED);

    // Both tasks exist in DB (history preserved!)
    const dbTasks = await queryRows<{
      id: string;
      status: string;
      active_order_id: string | null;
    }>('SELECT id, status, active_order_id FROM pickup_tasks WHERE order_id = ?', [orderId]);
    expect(dbTasks.length).toBe(2);
    expect(dbTasks.find((t) => t.id === task1Id)?.active_order_id).toBeNull();
    expect(dbTasks.find((t) => t.id === secondAssignBody.task.id)?.active_order_id).toBe(orderId);
  });

  it('Enforces RBAC: CUSTOMER blocked (403) on internal Pickup & Hub endpoints', async () => {
    await request(app.getHttpServer())
      .get('/api/pickups')
      .set('Authorization', `Bearer ${customerToken}`)
      .expect(403);

    await request(app.getHttpServer())
      .get('/api/hub/pending-inbound')
      .set('Authorization', `Bearer ${customerToken}`)
      .expect(403);

    await request(app.getHttpServer())
      .get('/api/driver/pickups')
      .set('Authorization', `Bearer ${customerToken}`)
      .expect(403);

    await request(app.getHttpServer())
      .get('/api/driver/pickups')
      .set('Authorization', `Bearer ${dispatcherToken}`)
      .expect(403);
  });
});
