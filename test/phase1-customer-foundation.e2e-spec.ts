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
import { AddCustomerRoleAndOrderFields1796200000000 } from '../src/database/migrations/1796200000000-AddCustomerRoleAndOrderFields';
import { AddGhtkCourierSchema1796300000000 } from '../src/database/migrations/1796300000000-AddGhtkCourierSchema';

interface AuthResponseBody {
  accessToken: string;
  refreshToken: string;
  user: {
    id: string;
    fullName: string;
    phone: string;
    email: string | null;
    role: string;
    passwordHash?: string;
  };
}

interface AddressResponseBody {
  id: string;
  customerId: string;
  label: string;
  contactName: string;
  contactPhone: string;
  addressLine: string;
  latitude: number;
  longitude: number;
  type: string;
  isDefault: boolean;
}

describe('Phase 1 Backend Foundation – Auth, Profile, Address Book & RBAC (Integration)', () => {
  let app: INestApplication<App>;
  let dataSource: DataSource;

  const mockGeocodingService = {
    geocodeAddress: jest.fn(),
    reverseGeocode: jest.fn(),
  };

  // Unique phone numbers per test run to avoid colliding with existing seed data
  const suffix = String(Date.now()).slice(-7);
  const phoneA = `098${suffix}`;
  const phoneB = `097${suffix}`;
  const updatedPhoneA = `096${suffix}`;
  const emailA = `phase1_a_${suffix}@smartexpress.test`;
  const emailB = `phase1_b_${suffix}@smartexpress.test`;

  let customerAToken = '';
  let customerAId = '';
  let customerBToken = '';
  let customerBId = '';
  let addressA1Id = '';
  let addressA2Id = '';

  beforeAll(async () => {
    const moduleFixture: TestingModule = await Test.createTestingModule({
      imports: [AppModule],
    })
      .overrideProvider(GeocodingService)
      .useValue(mockGeocodingService)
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
  });

  afterAll(async () => {
    // Clean up ONLY test users/addresses created during this suite (leave 75 legacy orders untouched)
    if (dataSource && dataSource.isInitialized) {
      const ids = [customerAId, customerBId].filter(Boolean);
      if (ids.length > 0) {
        await dataSource.query(`DELETE FROM \`customer_addresses\` WHERE \`customer_id\` IN (?)`, [
          ids,
        ]);
        await dataSource.query(`DELETE FROM \`users\` WHERE \`id\` IN (?)`, [ids]);
      }
    }
    if (app) {
      await app.close();
    }
  });

  beforeEach(() => {
    jest.clearAllMocks();
  });

  describe('1. Customer Registration & Login (phone / email)', () => {
    it('registers Customer A with phone only (no email) and never exposes passwordHash', async () => {
      const res = await request(app.getHttpServer())
        .post('/api/auth/register')
        .send({
          fullName: 'Shop Phase 1 A',
          phone: phoneA,
          password: 'Password@123',
        })
        .expect(201);

      const body = res.body as AuthResponseBody;
      expect(body.accessToken).toBeTruthy();
      expect(body.user.role).toBe('CUSTOMER');
      expect(body.user.phone).toBe(phoneA);
      expect(body.user.email).toBeNull();
      expect(body.user.passwordHash).toBeUndefined();

      customerAToken = body.accessToken;
      customerAId = body.user.id;
    });

    it('registers Customer B with phone + email and blocks duplicate phone/email', async () => {
      const res = await request(app.getHttpServer())
        .post('/api/auth/register')
        .send({
          fullName: 'Shop Phase 1 B',
          phone: phoneB,
          email: emailB,
          password: 'Password@123',
        })
        .expect(201);

      const body = res.body as AuthResponseBody;
      customerBToken = body.accessToken;
      customerBId = body.user.id;

      await request(app.getHttpServer())
        .post('/api/auth/register')
        .send({
          fullName: 'Duplicate Phone',
          phone: phoneA,
          password: 'Password@123',
        })
        .expect(409);

      await request(app.getHttpServer())
        .post('/api/auth/register')
        .send({
          fullName: 'Duplicate Email',
          phone: `095${suffix}`,
          email: emailB,
          password: 'Password@123',
        })
        .expect(409);
    });

    it('logs in Customer A by phone and Customer B by email', async () => {
      const loginPhone = await request(app.getHttpServer())
        .post('/api/auth/login')
        .send({ identifier: phoneA, password: 'Password@123' })
        .expect(200);
      expect((loginPhone.body as AuthResponseBody).user.id).toBe(customerAId);

      const loginEmail = await request(app.getHttpServer())
        .post('/api/auth/login')
        .send({ identifier: emailB, password: 'Password@123' })
        .expect(200);
      expect((loginEmail.body as AuthResponseBody).user.id).toBe(customerBId);
    });
  });

  describe('2. Customer Profile (GET & PATCH /api/auth/profile)', () => {
    it('blocks unauthenticated profile access with 401', async () => {
      await request(app.getHttpServer())
        .patch('/api/auth/profile')
        .send({ fullName: 'X' })
        .expect(401);
    });

    it('rejects forbidden fields (role, id, status) via ValidationPipe', async () => {
      await request(app.getHttpServer())
        .patch('/api/auth/profile')
        .set('Authorization', `Bearer ${customerAToken}`)
        .send({ fullName: 'Hacker', role: 'ADMIN' })
        .expect(400);

      await request(app.getHttpServer())
        .patch('/api/auth/profile')
        .set('Authorization', `Bearer ${customerAToken}`)
        .send({ id: customerBId })
        .expect(400);
    });

    it('updates own fullName, phone, and email and rejects duplicates', async () => {
      await request(app.getHttpServer())
        .patch('/api/auth/profile')
        .set('Authorization', `Bearer ${customerAToken}`)
        .send({ phone: phoneB })
        .expect(409);

      await request(app.getHttpServer())
        .patch('/api/auth/profile')
        .set('Authorization', `Bearer ${customerAToken}`)
        .send({ email: emailB })
        .expect(409);

      const res = await request(app.getHttpServer())
        .patch('/api/auth/profile')
        .set('Authorization', `Bearer ${customerAToken}`)
        .send({
          fullName: 'Shop Phase 1 A Updated',
          phone: updatedPhoneA,
          email: emailA,
        })
        .expect(200);

      const profile = res.body as AuthResponseBody['user'];
      expect(profile.id).toBe(customerAId);
      expect(profile.fullName).toBe('Shop Phase 1 A Updated');
      expect(profile.phone).toBe(updatedPhoneA);
      expect(profile.email).toBe(emailA);
      expect(profile.role).toBe('CUSTOMER');
      expect(profile.passwordHash).toBeUndefined();
    });
  });

  describe('3. Address Book CRUD, Single Default, Geocoding Guard & IDOR Isolation', () => {
    it('rejects geocoding fallback (isGeocoded: false) with 422', async () => {
      mockGeocodingService.geocodeAddress.mockResolvedValueOnce({
        latitude: 10.8468,
        longitude: 106.6752,
        isGeocoded: false,
      });

      await request(app.getHttpServer())
        .post('/api/customer/addresses')
        .set('Authorization', `Bearer ${customerAToken}`)
        .send({
          label: 'Địa chỉ lỗi',
          contactName: 'Anh A',
          contactPhone: updatedPhoneA,
          addressLine: 'Không tìm thấy trên bản đồ',
        })
        .expect(422);
    });

    it('creates Address 1 (auto-default) and Address 2, and switches default atomically', async () => {
      const res1 = await request(app.getHttpServer())
        .post('/api/customer/addresses')
        .set('Authorization', `Bearer ${customerAToken}`)
        .send({
          label: 'Kho Gò Vấp',
          contactName: 'Anh A',
          contactPhone: updatedPhoneA,
          addressLine: '12 Nguyễn Văn Bảo, Gò Vấp, TP.HCM',
          latitude: 10.8222,
          longitude: 106.6875,
          type: 'PICKUP',
        })
        .expect(201);

      const addr1 = res1.body as AddressResponseBody;
      expect(addr1.isDefault).toBe(true);
      addressA1Id = addr1.id;

      mockGeocodingService.geocodeAddress.mockResolvedValueOnce({
        latitude: 10.7721,
        longitude: 106.6983,
        isGeocoded: true,
      });

      const res2 = await request(app.getHttpServer())
        .post('/api/customer/addresses')
        .set('Authorization', `Bearer ${customerAToken}`)
        .send({
          label: 'Cửa hàng Quận 1',
          contactName: 'Chị B',
          contactPhone: updatedPhoneA,
          addressLine: 'Chợ Bến Thành, Quận 1, TP.HCM',
          type: 'BOTH',
          isDefault: false,
        })
        .expect(201);

      const addr2 = res2.body as AddressResponseBody;
      expect(addr2.isDefault).toBe(false);
      addressA2Id = addr2.id;

      // Switch default to Address 2
      const defRes = await request(app.getHttpServer())
        .patch(`/api/customer/addresses/${addressA2Id}/default`)
        .set('Authorization', `Bearer ${customerAToken}`)
        .expect(200);
      expect((defRes.body as AddressResponseBody).isDefault).toBe(true);

      // Verify in live DB that ONLY 1 address is default for Customer A
      const listRes = await request(app.getHttpServer())
        .get('/api/customer/addresses')
        .set('Authorization', `Bearer ${customerAToken}`)
        .expect(200);
      const list = listRes.body as AddressResponseBody[];
      expect(list).toHaveLength(2);
      expect(list.filter((a) => a.isDefault)).toHaveLength(1);
      expect(list[0].id).toBe(addressA2Id);
    });

    it('enforces strict IDOR isolation: Customer B cannot view, update, setDefault, or delete Customer A addresses', async () => {
      const listB = await request(app.getHttpServer())
        .get('/api/customer/addresses')
        .set('Authorization', `Bearer ${customerBToken}`)
        .expect(200);
      expect(listB.body).toEqual([]);

      await request(app.getHttpServer())
        .get(`/api/customer/addresses/${addressA1Id}`)
        .set('Authorization', `Bearer ${customerBToken}`)
        .expect(404);

      await request(app.getHttpServer())
        .patch(`/api/customer/addresses/${addressA1Id}`)
        .set('Authorization', `Bearer ${customerBToken}`)
        .send({ label: 'Hijacked' })
        .expect(404);

      await request(app.getHttpServer())
        .patch(`/api/customer/addresses/${addressA1Id}/default`)
        .set('Authorization', `Bearer ${customerBToken}`)
        .expect(404);

      await request(app.getHttpServer())
        .delete(`/api/customer/addresses/${addressA1Id}`)
        .set('Authorization', `Bearer ${customerBToken}`)
        .expect(404);
    });

    it('soft-deletes default address while preserving row in DB and promotes remaining address', async () => {
      await request(app.getHttpServer())
        .delete(`/api/customer/addresses/${addressA2Id}`)
        .set('Authorization', `Bearer ${customerAToken}`)
        .expect(200);

      // Remaining address A1 should now be promoted to default
      const detail1 = await request(app.getHttpServer())
        .get(`/api/customer/addresses/${addressA1Id}`)
        .set('Authorization', `Bearer ${customerAToken}`)
        .expect(200);
      expect((detail1.body as AddressResponseBody).isDefault).toBe(true);

      // Soft-deleted row MUST still exist in DB with deleted_at IS NOT NULL (historical preservation)
      interface DbAddressAuditRow {
        id: string;
        is_default: number;
        active_default_customer_id: string | null;
        deleted_at: Date | null;
      }
      const dbRows = await dataSource.query<DbAddressAuditRow[]>(
        `SELECT id, is_default, active_default_customer_id, deleted_at FROM \`customer_addresses\` WHERE \`id\` = ?`,
        [addressA2Id],
      );
      expect(dbRows).toHaveLength(1);
      expect(dbRows[0].deleted_at).not.toBeNull();
      expect(dbRows[0].is_default).toBe(0);
      expect(dbRows[0].active_default_customer_id).toBeNull();
    });
  });

  describe('4. RBAC & Legacy Regression + Rollback Safety Guards', () => {
    it('blocks CUSTOMER from internal APIs (orders, users, drivers, reports) with 403 Forbidden', async () => {
      await request(app.getHttpServer())
        .get('/api/orders')
        .set('Authorization', `Bearer ${customerAToken}`)
        .expect(403);

      await request(app.getHttpServer())
        .get('/api/users')
        .set('Authorization', `Bearer ${customerAToken}`)
        .expect(403);

      await request(app.getHttpServer())
        .get('/api/drivers')
        .set('Authorization', `Bearer ${customerAToken}`)
        .expect(403);

      await request(app.getHttpServer())
        .get('/api/reports/kpis')
        .set('Authorization', `Bearer ${customerAToken}`)
        .expect(403);
    });

    it('aborts 1796200000000 rollback safely when CUSTOMER accounts exist', async () => {
      const mig = new AddCustomerRoleAndOrderFields1796200000000();
      const qr = dataSource.createQueryRunner();
      try {
        await expect(mig.down(qr)).rejects.toThrow(/Unsafe rollback aborted/);
      } finally {
        await qr.release();
      }
    });

    it('aborts 1796300000000 rollback safely when non-legacy GHTK order statuses exist', async () => {
      const mig = new AddGhtkCourierSchema1796300000000();
      const fakeQr = {
        query: jest.fn().mockResolvedValueOnce([{ cnt: 2 }]),
      };
      await expect(mig.down(fakeQr as never)).rejects.toThrow(/Unsafe rollback aborted/);
    });
  });
});
