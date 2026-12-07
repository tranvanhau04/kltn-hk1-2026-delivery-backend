process.env.JWT_SECRET = process.env.JWT_SECRET || 'test-jwt-secret-key-for-e2e-testing-123456';
process.env.JWT_REFRESH_SECRET =
  process.env.JWT_REFRESH_SECRET || 'test-jwt-refresh-secret-for-e2e-testing-123456';

import { Test, TestingModule } from '@nestjs/testing';
import { INestApplication, ValidationPipe } from '@nestjs/common';
import request from 'supertest';
import { App } from 'supertest/types';
import { DataSource } from 'typeorm';
import { AppModule } from '../src/app.module';
import { GeocodingService } from '../src/geocoding/geocoding.service';
import { OsrmDistanceStrategy } from '../src/vrp/strategies/osrm-distance.strategy';
import { PricingEstimateResult } from '../src/pricing/pricing.service';
import {
  CustomerOrderDetailResponse,
  CustomerOrderResponse,
} from '../src/customer-orders/customer-orders.service';
import { PublicTrackingResponse } from '../src/public-tracking/public-tracking.service';
import { OrdersService } from '../src/orders/orders.service';
import { OrderSource, OrderStatus } from '../src/entities/order.entity';

interface AuthBody {
  accessToken: string;
  user: { id: string; role: string; phone: string };
}

interface AddressBody {
  id: string;
  addressLine: string;
}

describe('Phase 2 – Pricing Engine, Customer Orders & Public Tracking (Live Integration)', () => {
  let app: INestApplication<App>;
  let dataSource: DataSource;

  const mockGeocodingService = {
    geocodeAddress: jest.fn(),
    reverseGeocode: jest.fn(),
  };

  const mockOsrmStrategy = {
    fetchRouteDistanceWithStatus: jest.fn(),
    buildCostMatrix: jest.fn(),
    fetchOsrmTable: jest.fn(),
    fetchRouteGeometry: jest.fn(),
  };

  const suffix = String(Date.now()).slice(-7);
  const phoneA = `093${suffix}`;
  const phoneB = `094${suffix}`;

  let tokenA = '';
  let customerAId = '';
  let tokenB = '';
  let customerBId = '';
  let addrAId = '';
  let orderA1Id = '';
  let orderA1Code = '';
  let orderA2Id = '';
  let orderA3Id = '';

  const createdOrderIds: string[] = [];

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
        transformOptions: { enableImplicitConversion: true },
      }),
    );
    await app.init();
    dataSource = moduleFixture.get<DataSource>(DataSource);

    // Register Customer A & Customer B on live MySQL
    const regA = await request(app.getHttpServer())
      .post('/api/auth/register')
      .send({ fullName: 'Shop Phase 2 A', phone: phoneA, password: 'Password@123' })
      .expect(201);
    tokenA = (regA.body as AuthBody).accessToken;
    customerAId = (regA.body as AuthBody).user.id;

    const regB = await request(app.getHttpServer())
      .post('/api/auth/register')
      .send({ fullName: 'Shop Phase 2 B', phone: phoneB, password: 'Password@123' })
      .expect(201);
    tokenB = (regB.body as AuthBody).accessToken;
    customerBId = (regB.body as AuthBody).user.id;

    // Create Address Book entry for Customer A (near Hub 01 Gò Vấp)
    const addrRes = await request(app.getHttpServer())
      .post('/api/customer/addresses')
      .set('Authorization', `Bearer ${tokenA}`)
      .send({
        label: 'Kho chính Gò Vấp',
        contactName: 'Chủ Shop A',
        contactPhone: phoneA,
        addressLine: '12 Nguyễn Văn Bảo',
        ward: 'Phường 4',
        district: 'Gò Vấp',
        city: 'TP.HCM',
        latitude: 10.822205,
        longitude: 106.687498,
        type: 'PICKUP',
      })
      .expect(201);
    addrAId = (addrRes.body as AddressBody).id;
  });

  afterAll(async () => {
    if (dataSource && dataSource.isInitialized) {
      if (createdOrderIds.length > 0) {
        await dataSource.query(`DELETE FROM \`order_status_histories\` WHERE \`order_id\` IN (?)`, [
          createdOrderIds,
        ]);
        await dataSource.query(`DELETE FROM \`orders\` WHERE \`id\` IN (?)`, [createdOrderIds]);
      }
      const userIds = [customerAId, customerBId].filter(Boolean);
      if (userIds.length > 0) {
        await dataSource.query(`DELETE FROM \`customer_addresses\` WHERE \`customer_id\` IN (?)`, [
          userIds,
        ]);
        await dataSource.query(`DELETE FROM \`users\` WHERE \`id\` IN (?)`, [userIds]);
      }
    }
    if (app) {
      await app.close();
    }
  });

  beforeEach(() => {
    jest.clearAllMocks();
  });

  describe('1. Pricing Engine API (Public /api/pricing/*)', () => {
    it('lists 4 seeded active intra-region pricing rules without JWT', async () => {
      const res = await request(app.getHttpServer()).get('/api/pricing/rules').expect(200);
      const rules = res.body as Array<{ code: string; returnFeeRate: number }>;
      expect(rules.length).toBeGreaterThanOrEqual(4);
      expect(rules.map((r) => r.code)).toEqual(
        expect.arrayContaining([
          'STD_INTRA_CITY',
          'EXP_INTRA_CITY',
          'STD_INTER_ZONE',
          'EXP_INTER_ZONE',
        ]),
      );
      expect(rules[0].returnFeeRate).toBe(0.5);
    });

    it('estimates INTER_ZONE EXPRESS pricing from real DB rules & depots without JWT', async () => {
      mockOsrmStrategy.fetchRouteDistanceWithStatus.mockResolvedValueOnce({
        status: 'OK',
        distanceKm: 12.0,
        durationMin: 28,
      });

      const res = await request(app.getHttpServer())
        .post('/api/pricing/estimate')
        .send({
          pickupLatitude: 10.822205, // Hub Gò Vấp
          pickupLongitude: 106.687498,
          deliveryLatitude: 10.77212, // Hub Quận 1
          deliveryLongitude: 106.69834,
          weightKg: 3, // base 2 kg -> 1 extra kg * 8,000 = 8,000
          declaredValue: 2000000, // > 1,000,000 -> 10,000 insurance
          codAmount: 500000,
          serviceType: 'EXPRESS',
          feePayer: 'RECEIVER',
        })
        .expect(200);

      const body = res.body as PricingEstimateResult;
      // EXP_INTER_ZONE: base 42,000 + extraWeight 8,000 + extraDist (12-10=2 * 3,500 = 7,000) = 57,000
      expect(body.ruleCode).toBe('EXP_INTER_ZONE');
      expect(body.zoneScope).toBe('INTER_ZONE');
      expect(body.deliveryFee).toBe(57000);
      expect(body.insuranceFee).toBe(10000);
      expect(body.totalFee).toBe(67000);
      expect(body.estimatedReturnFee).toBe(29000); // roundToThousand(57,000 * 0.5)
      expect(body.driverCollectAmount).toBe(567000); // 500,000 + 67,000
      expect(body.distanceSource).toBe('OSRM_DRIVING');
      expect(body.isFallbackDistance).toBe(false);
    });

    it('supports nationwide INTER_REGION pricing (HCMC -> Hanoi without OSRM), rejects NoRoute (422), and logs explicit fallback on OSRM timeout', async () => {
      mockOsrmStrategy.fetchRouteDistanceWithStatus.mockClear();
      const nationwideRes = await request(app.getHttpServer())
        .post('/api/pricing/estimate')
        .send({
          pickupLatitude: 10.822205,
          pickupLongitude: 106.687498,
          deliveryLatitude: 21.0285, // Hanoi
          deliveryLongitude: 105.8542,
          weightKg: 1,
        })
        .expect(200);
      const nw = nationwideRes.body as PricingEstimateResult;
      expect(nw.zoneScope).toBe('INTER_REGION');
      expect(nw.routeScope).toBe('INTER_REGION');
      expect(nw.requiresTransfer).toBe(true);
      expect(nw.distanceSource).toBe('HAVERSINE_NATIONWIDE');
      expect(nw.isFallbackDistance).toBe(false);
      expect(mockOsrmStrategy.fetchRouteDistanceWithStatus).not.toHaveBeenCalled();

      mockOsrmStrategy.fetchRouteDistanceWithStatus.mockResolvedValueOnce({
        status: 'NO_ROUTE',
        osrmCode: 'NoRoute',
      });
      await request(app.getHttpServer())
        .post('/api/pricing/estimate')
        .send({
          pickupLatitude: 10.822205,
          pickupLongitude: 106.687498,
          deliveryLatitude: 10.77212,
          deliveryLongitude: 106.69834,
          weightKg: 1,
        })
        .expect(422);

      mockOsrmStrategy.fetchRouteDistanceWithStatus.mockResolvedValueOnce({
        status: 'UNAVAILABLE',
        reason: 'OSRM_TIMEOUT',
      });
      const fallbackRes = await request(app.getHttpServer())
        .post('/api/pricing/estimate')
        .send({
          pickupLatitude: 10.822205,
          pickupLongitude: 106.687498,
          deliveryLatitude: 10.77212,
          deliveryLongitude: 106.69834,
          weightKg: 1,
          serviceType: 'STANDARD',
        })
        .expect(200);
      const fb = fallbackRes.body as PricingEstimateResult;
      expect(fb.distanceSource).toBe('HAVERSINE_FALLBACK_1_35X');
      expect(fb.isFallbackDistance).toBe(true);
      expect(fb.fallbackReason).toBe('OSRM_TIMEOUT');
    });
  });

  describe('2. Customer Orders API, Snapshots, IDOR & Cancellation Rules', () => {
    it('rejects tampered fee/status fields and invalid payloads with 400', async () => {
      await request(app.getHttpServer())
        .post('/api/customer/orders')
        .set('Authorization', `Bearer ${tokenA}`)
        .send({
          pickupAddressId: addrAId,
          receiverName: 'Khách',
          receiverPhone: '0909998887',
          deliveryAddress: '45 Lê Lợi, Quận 1, TP.HCM',
          deliveryLatitude: 10.77212,
          deliveryLongitude: 106.69834,
          itemName: 'Laptop',
          weightKg: 2,
          deliveryFee: 1, // forbidden non-whitelisted!
        })
        .expect(400);

      await request(app.getHttpServer())
        .post('/api/customer/orders')
        .set('Authorization', `Bearer ${tokenA}`)
        .send({
          pickupAddressId: addrAId,
          itemName: '',
          weightKg: -5,
        })
        .expect(400);
    });

    it('estimates consistently, creates ONLINE order with immutable address & pricing snapshots even after address deletion', async () => {
      const payload = {
        pickupAddressId: addrAId,
        receiverName: 'Lê Văn Nhận',
        receiverPhone: '0909876543',
        deliveryAddress: '45 Lê Lợi, Bến Nghé, Quận 1, TP.HCM',
        deliveryLatitude: 10.77212,
        deliveryLongitude: 106.69834,
        itemName: 'Tai nghe không dây',
        weightKg: 1.5,
        codAmount: 400000,
        declaredValue: 1500000,
        pickupMethod: 'DOOR_PICKUP',
        serviceType: 'STANDARD',
        feePayer: 'RECEIVER',
      };

      mockOsrmStrategy.fetchRouteDistanceWithStatus.mockResolvedValue({
        status: 'OK',
        distanceKm: 8.5,
        durationMin: 22,
      });

      const estRes = await request(app.getHttpServer())
        .post('/api/customer/orders/estimate')
        .set('Authorization', `Bearer ${tokenA}`)
        .send(payload)
        .expect(200);
      const est = estRes.body as PricingEstimateResult;

      const createRes = await request(app.getHttpServer())
        .post('/api/customer/orders')
        .set('Authorization', `Bearer ${tokenA}`)
        .send(payload)
        .expect(201);

      const created = createRes.body as CustomerOrderResponse;
      orderA1Id = created.id;
      orderA1Code = created.code;
      createdOrderIds.push(orderA1Id);

      // Consistent pricing between estimate and createOrder
      expect(created.deliveryFee).toBe(est.deliveryFee);
      expect(created.insuranceFee).toBe(est.insuranceFee);
      expect(created.driverCollectAmount).toBe(est.driverCollectAmount);
      expect(created.status).toBe(OrderStatus.CREATED);
      expect(created.source).toBe('ONLINE');
      expect(created.pricingSnapshot?.ruleCode).toBe(est.ruleCode);
      expect(created.pickupAddress).toBe('12 Nguyễn Văn Bảo, Phường 4, Gò Vấp, TP.HCM');

      // Mutate and soft-delete the source address in Address Book -> Order snapshot MUST remain untouched!
      mockGeocodingService.geocodeAddress.mockResolvedValueOnce({
        latitude: 10.8399,
        longitude: 106.6999,
        isGeocoded: true,
      });
      await request(app.getHttpServer())
        .patch(`/api/customer/addresses/${addrAId}`)
        .set('Authorization', `Bearer ${tokenA}`)
        .send({ addressLine: '999 Địa Chỉ Mới Đã Đổi' })
        .expect(200);

      await request(app.getHttpServer())
        .delete(`/api/customer/addresses/${addrAId}`)
        .set('Authorization', `Bearer ${tokenA}`)
        .expect(200);

      const detailAfterDelete = await request(app.getHttpServer())
        .get(`/api/customer/orders/${orderA1Id}`)
        .set('Authorization', `Bearer ${tokenA}`)
        .expect(200);

      const detail = detailAfterDelete.body as CustomerOrderDetailResponse;
      expect(detail.pickupAddress).toBe('12 Nguyễn Văn Bảo, Phường 4, Gò Vấp, TP.HCM');
      expect(detail.pickupLatitude).toBeCloseTo(10.822205, 5);
      expect(detail.pricingSnapshot?.ruleCode).toBe(est.ruleCode);
      expect(detail.timeline).toHaveLength(1);
      expect(detail.timeline[0].status).toBe(OrderStatus.CREATED);
    });

    it('strictly blocks IDOR: Customer B cannot view, cancel, or redeliver Customer A orders', async () => {
      const listB = await request(app.getHttpServer())
        .get('/api/customer/orders')
        .set('Authorization', `Bearer ${tokenB}`)
        .expect(200);
      expect((listB.body as { data: unknown[] }).data).toEqual([]);

      await request(app.getHttpServer())
        .get(`/api/customer/orders/${orderA1Id}`)
        .set('Authorization', `Bearer ${tokenB}`)
        .expect(404);

      await request(app.getHttpServer())
        .patch(`/api/customer/orders/${orderA1Id}/cancel`)
        .set('Authorization', `Bearer ${tokenB}`)
        .send({ reason: 'Malicious cancel' })
        .expect(404);

      await request(app.getHttpServer())
        .post(`/api/customer/orders/${orderA1Id}/redeliver`)
        .set('Authorization', `Bearer ${tokenB}`)
        .expect(404);
    });

    it('enforces Q5 cancellation rules: allows CREATED and CONFIRMED, blocks PICKUP_ASSIGNED (409)', async () => {
      mockOsrmStrategy.fetchRouteDistanceWithStatus.mockResolvedValue({
        status: 'OK',
        distanceKm: 4.0,
        durationMin: 12,
      });

      const baseOrderPayload = {
        senderName: 'Shop A',
        senderPhone: phoneA,
        pickupAddress: '12 Nguyễn Văn Bảo, Gò Vấp, TP.HCM',
        pickupLatitude: 10.822205,
        pickupLongitude: 106.687498,
        receiverName: 'Người Nhận',
        receiverPhone: '0909876543',
        deliveryAddress: '100 Quang Trung, Gò Vấp, TP.HCM',
        deliveryLatitude: 10.835,
        deliveryLongitude: 106.678,
        itemName: 'Áo khoác',
        weightKg: 1,
        codAmount: 200000,
      };

      const o2 = (
        await request(app.getHttpServer())
          .post('/api/customer/orders')
          .set('Authorization', `Bearer ${tokenA}`)
          .send(baseOrderPayload)
          .expect(201)
      ).body as CustomerOrderResponse;
      orderA2Id = o2.id;
      createdOrderIds.push(orderA2Id);

      // Duplicate-click guard: identical payload within 10s must be blocked with 409 Conflict
      await request(app.getHttpServer())
        .post('/api/customer/orders')
        .set('Authorization', `Bearer ${tokenA}`)
        .send(baseOrderPayload)
        .expect(409);

      const o3 = (
        await request(app.getHttpServer())
          .post('/api/customer/orders')
          .set('Authorization', `Bearer ${tokenA}`)
          .send({ ...baseOrderPayload, itemName: 'Áo khoác mẫu 2' })
          .expect(201)
      ).body as CustomerOrderResponse;
      orderA3Id = o3.id;
      createdOrderIds.push(orderA3Id);

      // 1. Cancel Order 1 at CREATED -> allowed
      const cancel1 = await request(app.getHttpServer())
        .patch(`/api/customer/orders/${orderA1Id}/cancel`)
        .set('Authorization', `Bearer ${tokenA}`)
        .send({ reason: 'Hủy khi mới tạo' })
        .expect(200);
      expect((cancel1.body as CustomerOrderResponse).status).toBe(OrderStatus.CANCELLED);

      // 2. Move Order 2 to CONFIRMED -> Cancel allowed
      await dataSource.query(`UPDATE \`orders\` SET \`status\` = 'CONFIRMED' WHERE \`id\` = ?`, [
        orderA2Id,
      ]);
      const cancel2 = await request(app.getHttpServer())
        .patch(`/api/customer/orders/${orderA2Id}/cancel`)
        .set('Authorization', `Bearer ${tokenA}`)
        .expect(200);
      expect((cancel2.body as CustomerOrderResponse).status).toBe(OrderStatus.CANCELLED);

      // 3. Move Order 3 to PICKUP_ASSIGNED -> Cancel MUST be blocked with 409!
      await dataSource.query(
        `UPDATE \`orders\` SET \`status\` = 'PICKUP_ASSIGNED' WHERE \`id\` = ?`,
        [orderA3Id],
      );
      await request(app.getHttpServer())
        .patch(`/api/customer/orders/${orderA3Id}/cancel`)
        .set('Authorization', `Bearer ${tokenA}`)
        .expect(409);
    });
  });

  describe('3. Public Tracking API (No JWT + Strict PII Masking)', () => {
    it('tracks order by code without JWT, masks PII, and exposes ZERO internal/financial data', async () => {
      const res = await request(app.getHttpServer())
        .get(`/api/tracking/public/${orderA1Code}`)
        .expect(200);

      const body = res.body as PublicTrackingResponse;
      const rawJson = JSON.stringify(body);

      expect(body.code).toBe(orderA1Code);
      expect(body.status).toBe(OrderStatus.CANCELLED);
      expect(body.receiver.phone).toBe('090****543');
      expect(body.receiver.area).toBe('Quận 1, TP.HCM');
      expect(body.sender.area).toBe('Gò Vấp, TP.HCM');
      expect(body.timeline.length).toBeGreaterThanOrEqual(2);

      // Strictly verify NO sensitive/internal/financial info leaked
      expect(rawJson).not.toContain('0909876543');
      expect(rawJson).not.toContain(phoneA);
      expect(rawJson).not.toContain('45 Lê Lợi');
      expect(rawJson).not.toContain('12 Nguyễn Văn Bảo');
      expect(rawJson).not.toContain(customerAId);
      expect(rawJson).not.toContain('passwordHash');
      expect((body as unknown as Record<string, unknown>).codAmount).toBeUndefined();
      expect((body as unknown as Record<string, unknown>).deliveryFee).toBeUndefined();
      expect((body as unknown as Record<string, unknown>).pricingSnapshot).toBeUndefined();
      expect((body as unknown as Record<string, unknown>).driverCollectAmount).toBeUndefined();
      expect((body as unknown as Record<string, unknown>).latitude).toBeUndefined();
    });

    it('returns 404 for non-existent code and rejects write attempts on public tracking', async () => {
      await request(app.getHttpServer()).get('/api/tracking/public/ORD-NOT-FOUND-9999').expect(404);

      await request(app.getHttpServer())
        .patch(`/api/tracking/public/${orderA1Code}`)
        .send({ status: 'DELIVERED' })
        .expect(404);
    });
  });

  describe('4. Legacy ADMIN / EXCEL Zero-Regression', () => {
    it('preserves legacy ADMIN manual order creation (status=NEW, source=ADMIN, straight to VRP pool)', async () => {
      const ordersService = app.get(OrdersService);
      const adminOrder = await ordersService.create({
        receiverName: 'Khách Legacy Admin',
        receiverPhone: '0901234567',
        deliveryAddress: '100 Điện Biên Phủ, Bình Thạnh, TP.HCM',
        latitude: 10.798345,
        longitude: 106.711823,
        weightKg: 2,
        volumeM3: 0.02,
        codAmount: 150000,
      });
      createdOrderIds.push(adminOrder.id);

      expect(adminOrder.source).toBe(OrderSource.ADMIN);
      expect(adminOrder.status).toBe(OrderStatus.NEW);
      expect(Number(adminOrder.driverCollectAmount)).toBe(150000);
    });
  });
});
