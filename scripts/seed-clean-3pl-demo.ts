/**
 * Clean, deterministic, idempotent 3PL GHTK Demo Seeder (LOCAL MYSQL ONLY).
 *
 * Usage:
 *   npx ts-node scripts/seed-clean-3pl-demo.ts
 *
 * Guarantees:
 * - Hard-blocks execution if DB_HOST is not localhost / 127.0.0.1 / ::1.
 * - Uses exact production schema, enums, CHECK constraints, and cod-accounting.util.ts formulas.
 * - Validates every pickup & delivery coordinate against real HCMC Zone GeoJSON polygons.
 * - Zero duplicate order_code or duplicate (customer, receiver_phone, item_name, cod_amount).
 * - Clears Redis cache (including `dashboard_stats`) upon completion.
 */

import 'reflect-metadata';
import * as dotenv from 'dotenv';
import * as path from 'path';
import * as bcrypt from 'bcrypt';
import Redis from 'ioredis';
import { DataSource } from 'typeorm';
import { v4 as uuidv4 } from 'uuid';

import { Region } from '../src/entities/region.entity';
import { Depot } from '../src/entities/depot.entity';
import { Zone } from '../src/entities/zone.entity';
import { ZoneDriver } from '../src/entities/zone-driver.entity';
import { PricingRule, PricingZoneScope, ServiceType } from '../src/entities/pricing-rule.entity';
import { User, UserRole, UserStatus } from '../src/entities/user.entity';
import { CustomerAddress, CustomerAddressType } from '../src/entities/customer-address.entity';
import { Driver, DriverShiftStatus } from '../src/entities/driver.entity';
import { Shift, ShiftStatus } from '../src/entities/shift.entity';
import { TrackingLog } from '../src/entities/tracking-log.entity';
import {
  CodSettlementStatus,
  FeePayer,
  Order,
  OrderPricingSnapshot,
  OrderSource,
  OrderStatus,
  PickupMethod,
} from '../src/entities/order.entity';
import { OrderStatusHistory } from '../src/entities/order-status-history.entity';
import { PickupTask, PickupTaskStatus } from '../src/entities/pickup-task.entity';
import { Route } from '../src/entities/route.entity';
import { Stop } from '../src/entities/stop.entity';
import { ProofOfDelivery } from '../src/entities/proof-of-delivery.entity';
import { CodPayout, CodPayoutStatus } from '../src/entities/cod-payout.entity';
import { CodPayoutItem } from '../src/entities/cod-payout-item.entity';
import { ShopDebtEntryType, ShopDebtLedger } from '../src/entities/shop-debt-ledger.entity';
import {
  HubTransfer,
  HubTransferDirection,
  HubTransferStatus,
} from '../src/entities/hub-transfer.entity';
import { HubTransferItem } from '../src/entities/hub-transfer-item.entity';
import { findZoneForPoint } from '../src/common/utils/geojson-zone.util';
import {
  computeDriverCollectAmount,
  computeFullReconciledAllocation,
  computePayoutItemAmounts,
  computePayoutPeriodSummary,
  deriveInitialCodSettlementStatus,
  roundMoney,
} from '../src/common/utils/cod-accounting.util';

dotenv.config({ path: path.resolve(__dirname, '../.env') });

// ─── HARD LOCAL-ONLY SAFETY GUARD ────────────────────────────────────────────

function assertLocalDatabaseOnly(): void {
  const host = (process.env.DB_HOST || '').trim().toLowerCase();
  const dbName = (process.env.DB_NAME || '').trim().toLowerCase();
  const allowedHosts = new Set(['localhost', '127.0.0.1', '::1']);

  if (!allowedHosts.has(host)) {
    throw new Error(
      `[ABORTED] Refusing to run seed against non-local DB_HOST="${process.env.DB_HOST}". ` +
        `Only localhost / 127.0.0.1 / ::1 is permitted!`,
    );
  }
  if (dbName.includes('prod') || dbName.includes('railway')) {
    throw new Error(
      `[ABORTED] Refusing to run seed against suspicious DB_NAME="${process.env.DB_NAME}".`,
    );
  }
}

// ─── Deterministic IDs ───────────────────────────────────────────────────────

const IDS = {
  regionHcm: 'region00-0000-0000-0000-000000000001',
  regionCentral: 'region00-0000-0000-0000-000000000002',
  regionNorth: 'region00-0000-0000-0000-000000000003',
  hubGoVap: 'depot000-0000-0000-0000-000000000001',
  hubBinhThanh: 'depot000-0000-0000-0000-000000000002',
  hubQuan1: 'depot000-0000-0000-0000-000000000003',
  hubThuDuc: 'depot000-0000-0000-0000-000000000004',
  hubTanBinh: 'depot000-0000-0000-0000-000000000005',
  hubHaNoi: 'depot000-0000-0000-0000-000000000006',
  hubDaNang: 'depot000-0000-0000-0000-000000000007',
  hubNhaTrang: 'depot000-0000-0000-0000-000000000008',
  hubGiaLai: 'depot000-0000-0000-0000-000000000009',
  hubCanTho: 'depot000-0000-0000-0000-000000000010',

  zoneGoVap: 'zone0000-0000-0000-0000-000000000001',
  zoneBinhThanh: 'zone0000-0000-0000-0000-000000000002',
  zoneQuan13: 'zone0000-0000-0000-0000-000000000003',
  zoneThuDuc: 'zone0000-0000-0000-0000-000000000004',
  zoneTanBinh: 'zone0000-0000-0000-0000-000000000005',
  zonePhuNhuan: 'zone0000-0000-0000-0000-000000000006',

  ruleStdIntra: 'prule000-0000-0000-0000-000000000001',
  ruleExpIntra: 'prule000-0000-0000-0000-000000000002',
  ruleStdInter: 'prule000-0000-0000-0000-000000000003',
  ruleExpInter: 'prule000-0000-0000-0000-000000000004',
  ruleStdIntraRegion: 'prule000-0000-0000-0000-000000000005',
  ruleExpIntraRegion: 'prule000-0000-0000-0000-000000000006',
  ruleStdInterRegion: 'prule000-0000-0000-0000-000000000007',
  ruleExpInterRegion: 'prule000-0000-0000-0000-000000000008',

  admin: 'u0000000-0000-0000-0000-000000000001',
  dispatcher: 'u0000000-0000-0000-0000-000000000002',

  shop1: 'shop0000-0000-0000-0000-000000000001',
  shop2: 'shop0000-0000-0000-0000-000000000002',
  shop3: 'shop0000-0000-0000-0000-000000000003',
  shop4: 'shop0000-0000-0000-0000-000000000004',

  driver1: 'drv00000-0000-0000-0000-000000000001',
  driver2: 'drv00000-0000-0000-0000-000000000002',
  driver3: 'drv00000-0000-0000-0000-000000000003',
  driver4: 'drv00000-0000-0000-0000-000000000004',
  driver5: 'drv00000-0000-0000-0000-000000000005',
  driver6: 'drv00000-0000-0000-0000-000000000006',
  driver7: 'drv00000-0000-0000-0000-000000000007',
  driver8: 'drv00000-0000-0000-0000-000000000008',
  driver9: 'drv00000-0000-0000-0000-000000000009',
  driver10: 'drv00000-0000-0000-0000-000000000010',
  driver11: 'drv00000-0000-0000-0000-000000000011',
  driver12: 'drv00000-0000-0000-0000-000000000012',
};

const ZONE_POLYGONS: Array<{ id: string; name: string; boundaryGeoJson: string }> = [
  {
    id: IDS.zoneGoVap,
    name: 'Zone 01 - Quận Gò Vấp',
    boundaryGeoJson: JSON.stringify({
      type: 'Polygon',
      coordinates: [
        [
          [106.646, 10.821],
          [106.668, 10.8185],
          [106.6905, 10.822],
          [106.691, 10.846],
          [106.674, 10.8555],
          [106.648, 10.851],
          [106.646, 10.821],
        ],
      ],
    }),
  },
  {
    id: IDS.zoneBinhThanh,
    name: 'Zone 02 - Quận Bình Thạnh',
    boundaryGeoJson: JSON.stringify({
      type: 'Polygon',
      coordinates: [
        [
          [106.6955, 10.792],
          [106.718, 10.791],
          [106.7315, 10.802],
          [106.731, 10.824],
          [106.709, 10.826],
          [106.6955, 10.816],
          [106.6955, 10.792],
        ],
      ],
    }),
  },
  {
    id: IDS.zoneQuan13,
    name: 'Zone 03 - Quận 1 & Quận 3',
    boundaryGeoJson: JSON.stringify({
      type: 'Polygon',
      coordinates: [
        [
          [106.6785, 10.764],
          [106.699, 10.7625],
          [106.7085, 10.774],
          [106.706, 10.7875],
          [106.685, 10.788],
          [106.6785, 10.778],
          [106.6785, 10.764],
        ],
      ],
    }),
  },
  {
    id: IDS.zoneThuDuc,
    name: 'Zone 04 - TP. Thủ Đức',
    boundaryGeoJson: JSON.stringify({
      type: 'Polygon',
      coordinates: [
        [
          [106.7365, 10.828],
          [106.765, 10.8265],
          [106.7855, 10.841],
          [106.784, 10.8685],
          [106.754, 10.8695],
          [106.7365, 10.854],
          [106.7365, 10.828],
        ],
      ],
    }),
  },
  {
    id: IDS.zoneTanBinh,
    name: 'Zone 05 - Quận Tân Bình',
    boundaryGeoJson: JSON.stringify({
      type: 'Polygon',
      coordinates: [
        [
          [106.633, 10.788],
          [106.656, 10.7865],
          [106.6675, 10.794],
          [106.667, 10.8145],
          [106.645, 10.815],
          [106.633, 10.805],
          [106.633, 10.788],
        ],
      ],
    }),
  },
  {
    id: IDS.zonePhuNhuan,
    name: 'Zone 06 - Quận Phú Nhuận',
    boundaryGeoJson: JSON.stringify({
      type: 'Polygon',
      coordinates: [
        [
          [106.6715, 10.792],
          [106.686, 10.791],
          [106.692, 10.7985],
          [106.6915, 10.8135],
          [106.676, 10.814],
          [106.6715, 10.804],
          [106.6715, 10.792],
        ],
      ],
    }),
  },
];

function hoursAgo(hours: number): Date {
  return new Date(Date.now() - hours * 3600 * 1000);
}

function minsAgo(mins: number): Date {
  return new Date(Date.now() - mins * 60 * 1000);
}

function todayIsoDate(): string {
  const d = new Date();
  const y = d.getFullYear();
  const m = String(d.getMonth() + 1).padStart(2, '0');
  const day = String(d.getDate()).padStart(2, '0');
  return `${y}-${m}-${day}`;
}

function daysAgoIsoDate(days: number): string {
  const d = new Date(Date.now() - days * 86400 * 1000);
  const y = d.getFullYear();
  const m = String(d.getMonth() + 1).padStart(2, '0');
  const day = String(d.getDate()).padStart(2, '0');
  return `${y}-${m}-${day}`;
}

function assertPointInExpectedZone(
  label: string,
  lat: number,
  lng: number,
  expectedZoneId: string,
): string {
  const matched = findZoneForPoint(lat, lng, ZONE_POLYGONS);
  if (!matched || matched.id !== expectedZoneId) {
    throw new Error(
      `[GEO CHECK FAILED] "${label}" (${lat}, ${lng}) expected zone=${expectedZoneId}, got=${matched?.id ?? 'NULL'}`,
    );
  }
  return matched.id;
}

function buildPricingSnapshot(
  ruleCode: string,
  serviceType: ServiceType,
  deliveryFee: number,
  insuranceFee: number,
  pickupHubId: string,
  deliveryHubId: string,
): OrderPricingSnapshot {
  const isInterRegion = ruleCode.includes('INTER_REGION');
  const isIntraRegion = ruleCode.includes('INTRA_REGION');
  const isInterZone = ruleCode.includes('INTER_ZONE');
  const zoneScope = isInterRegion
    ? PricingZoneScope.INTER_REGION
    : isIntraRegion
      ? PricingZoneScope.INTRA_REGION
      : isInterZone
        ? PricingZoneScope.INTER_ZONE
        : PricingZoneScope.INTRA_CITY;
  return {
    ruleCode,
    serviceType,
    zoneScope,
    routeScope: isInterRegion
      ? 'INTER_REGION'
      : pickupHubId === deliveryHubId
        ? 'INTRA_HUB'
        : 'INTRA_REGION',
    requiresTransfer: pickupHubId !== deliveryHubId,
    distanceKm: isInterRegion ? 1425 : isIntraRegion ? 185 : 5.8,
    straightLineKm: isInterRegion ? 1140 : isIntraRegion ? 148 : 4.3,
    distanceSource: isInterRegion || isIntraRegion ? 'HAVERSINE_NATIONWIDE' : 'OSRM_DRIVING',
    isFallbackDistance: false,
    fallbackReason: null,
    baseFee: deliveryFee,
    extraWeightFee: 0,
    extraDistanceFee: 0,
    insuranceFee,
    returnFeeRate: 0.5,
    estimatedReturnFee: roundMoney(deliveryFee * 0.5),
    maxAllowedKm: isInterRegion || isIntraRegion ? 5000 : 50,
    nearestPickupHubId: pickupHubId,
    nearestDeliveryHubId: deliveryHubId,
  };
}

interface ShopProfile {
  id: string;
  fullName: string;
  email: string | null;
  phone: string;
  pickupAddress: string;
  ward: string;
  district: string;
  lat: number;
  lng: number;
  zoneId: string;
  hubId: string;
  bankName: string;
  bankAccountNo: string;
  bankAccountHolder: string;
}

const SHOPS: Record<'shop1' | 'shop2' | 'shop3' | 'shop4', ShopProfile> = {
  shop1: {
    id: IDS.shop1,
    fullName: 'Shop Thời Trang Mây Gò Vấp',
    email: 'shop1@smartexpress.vn',
    phone: '0911111001',
    pickupAddress: '12 Nguyễn Văn Bảo, Phường 4, Quận Gò Vấp, TP.HCM',
    ward: 'Phường 4',
    district: 'Quận Gò Vấp',
    lat: 10.828,
    lng: 106.682,
    zoneId: IDS.zoneGoVap,
    hubId: IDS.hubGoVap,
    bankName: 'Vietcombank',
    bankAccountNo: '0071001234561',
    bankAccountHolder: 'NGUYEN THI MAY',
  },
  shop2: {
    id: IDS.shop2,
    fullName: 'Shop Mỹ Phẩm Hoa Anh Đào',
    email: null, // Intentionally NULL email to test phone-only customer null-safety
    phone: '0911111002',
    pickupAddress: '280 Quang Trung, Phường 10, Quận Gò Vấp, TP.HCM',
    ward: 'Phường 10',
    district: 'Quận Gò Vấp',
    lat: 10.8355,
    lng: 106.666,
    zoneId: IDS.zoneGoVap,
    hubId: IDS.hubGoVap,
    bankName: 'Techcombank',
    bankAccountNo: '1903556677882',
    bankAccountHolder: 'LE THI ANH DAO',
  },
  shop3: {
    id: IDS.shop3,
    fullName: 'Kho Gia Dụng Bình Thạnh',
    email: 'shop3@smartexpress.vn',
    phone: '0911111003',
    pickupAddress: '152 Điện Biên Phủ, Phường 17, Quận Bình Thạnh, TP.HCM',
    ward: 'Phường 17',
    district: 'Quận Bình Thạnh',
    lat: 10.8035,
    lng: 106.7105,
    zoneId: IDS.zoneBinhThanh,
    hubId: IDS.hubBinhThanh,
    bankName: 'MB Bank',
    bankAccountNo: '0888999111223',
    bankAccountHolder: 'TRAN VAN GIA DUNG',
  },
  shop4: {
    id: IDS.shop4,
    fullName: 'Phụ Kiện Công Nghệ Sài Gòn Q1',
    email: 'shop4@smartexpress.vn',
    phone: '0911111004',
    pickupAddress: '68 Nguyễn Huệ, Phường Bến Nghé, Quận 1, TP.HCM',
    ward: 'Phường Bến Nghé',
    district: 'Quận 1',
    lat: 10.7745,
    lng: 106.7015,
    zoneId: IDS.zoneQuan13,
    hubId: IDS.hubQuan1,
    bankName: 'ACB',
    bankAccountNo: '2233445566774',
    bankAccountHolder: 'PHAM MINH CONG NGHE',
  },
};

interface HistoryEvent {
  status: OrderStatus;
  note: string;
  at: Date;
}

async function flushRedisCache(): Promise<void> {
  const redisHost = process.env.REDIS_HOST || 'localhost';
  const redisPort = Number(process.env.REDIS_PORT || 6379);
  const redis = new Redis({
    host: redisHost,
    port: redisPort,
    maxRetriesPerRequest: 1,
    connectTimeout: 2500,
    lazyConnect: true,
  });

  try {
    await redis.connect();
    await redis.del('dashboard_stats');
    const keys = await redis.keys('*dashboard*');
    if (keys.length > 0) {
      await redis.del(...keys);
    }
    await redis.flushdb();
    console.log(`[REDIS] Flushed local Redis DB (${redisHost}:${redisPort}) & cleared dashboard_stats.`);
  } catch (err) {
    console.warn(
      `[REDIS] Could not connect to Redis at ${redisHost}:${redisPort} (${(err as Error).message}). Skipping Redis flush.`,
    );
  } finally {
    redis.disconnect();
  }
}

async function run(): Promise<void> {
  assertLocalDatabaseOnly();

  // Pre-verify all Shop coordinates fall inside their exact Zone polygons
  for (const s of Object.values(SHOPS)) {
    assertPointInExpectedZone(s.fullName, s.lat, s.lng, s.zoneId);
  }

  const dataSource = new DataSource({
    type: 'mysql',
    host: process.env.DB_HOST,
    port: Number(process.env.DB_PORT || 3306),
    username: process.env.DB_USER,
    password: process.env.DB_PASSWORD,
    database: process.env.DB_NAME,
    entities: [
      Region,
      Depot,
      Zone,
      ZoneDriver,
      PricingRule,
      User,
      CustomerAddress,
      Driver,
      Shift,
      TrackingLog,
      Order,
      OrderStatusHistory,
      PickupTask,
      Route,
      Stop,
      ProofOfDelivery,
      CodPayout,
      CodPayoutItem,
      ShopDebtLedger,
      HubTransfer,
      HubTransferItem,
    ],
    synchronize: false,
    logging: false,
  });

  await dataSource.initialize();
  console.log(
    `[DB] Connected to local MySQL ${process.env.DB_HOST}:${process.env.DB_PORT}/${process.env.DB_NAME}`,
  );

  try {
    // ── 0. Clean transactional & reference tables cleanly ─────────────────────
    await dataSource.query('SET FOREIGN_KEY_CHECKS = 0');
    const tablesToClear = [
      'hub_transfer_items',
      'hub_transfers',
      'cod_payout_items',
      'shop_debt_ledgers',
      'cod_payouts',
      'proof_of_deliveries',
      'stops',
      'routes',
      'pickup_tasks',
      'order_status_histories',
      'orders',
      'tracking_logs',
      'shifts',
      'zone_drivers',
      'drivers',
      'customer_addresses',
      'password_resets',
      'notifications',
      'reports',
      'users',
      'pricing_rules',
      'zones',
      'depots',
      'regions',
    ];
    for (const tbl of tablesToClear) {
      await dataSource.query(`DELETE FROM \`${tbl}\``);
    }
    await dataSource.query('SET FOREIGN_KEY_CHECKS = 1');
    console.log('[CLEAN] Cleared existing local tables cleanly.');

    // ── 1. Master Data: Region, Depots, Zones, Pricing Rules ──────────────────
    const regionRepo = dataSource.getRepository(Region);
    const depotRepo = dataSource.getRepository(Depot);
    const zoneRepo = dataSource.getRepository(Zone);
    const zoneDriverRepo = dataSource.getRepository(ZoneDriver);
    const pricingRepo = dataSource.getRepository(PricingRule);
    const userRepo = dataSource.getRepository(User);
    const addressRepo = dataSource.getRepository(CustomerAddress);
    const driverRepo = dataSource.getRepository(Driver);
    const shiftRepo = dataSource.getRepository(Shift);
    const trackingRepo = dataSource.getRepository(TrackingLog);
    const orderRepo = dataSource.getRepository(Order);
    const historyRepo = dataSource.getRepository(OrderStatusHistory);
    const pickupRepo = dataSource.getRepository(PickupTask);
    const routeRepo = dataSource.getRepository(Route);
    const stopRepo = dataSource.getRepository(Stop);
    const podRepo = dataSource.getRepository(ProofOfDelivery);
    const payoutRepo = dataSource.getRepository(CodPayout);
    const payoutItemRepo = dataSource.getRepository(CodPayoutItem);
    const debtRepo = dataSource.getRepository(ShopDebtLedger);
    const transferRepo = dataSource.getRepository(HubTransfer);
    const transferItemRepo = dataSource.getRepository(HubTransferItem);

    await regionRepo.save([
      regionRepo.create({
        id: IDS.regionHcm,
        code: 'SOUTH',
        name: 'Miền Nam',
        description: 'Vùng vận hành Miền Nam (TP.HCM, Cần Thơ & các tỉnh phía Nam).',
      }),
      regionRepo.create({
        id: IDS.regionCentral,
        code: 'CENTRAL',
        name: 'Miền Trung',
        description: 'Vùng vận hành Miền Trung & Tây Nguyên (Đà Nẵng, Nha Trang, Gia Lai).',
      }),
      regionRepo.create({
        id: IDS.regionNorth,
        code: 'NORTH',
        name: 'Miền Bắc',
        description: 'Vùng vận hành Miền Bắc (Hà Nội & các tỉnh phía Bắc).',
      }),
    ]);

    await depotRepo.save([
      depotRepo.create({
        id: IDS.hubGoVap,
        regionId: IDS.regionHcm,
        name: 'Hub 01 - Gò Vấp',
        address: '12 Nguyễn Văn Bảo, Phường 4, Quận Gò Vấp, TP.HCM',
        latitude: 10.8326,
        longitude: 106.6675,
        capacity: 1500,
        contactPhone: '02838000101',
      }),
      depotRepo.create({
        id: IDS.hubBinhThanh,
        regionId: IDS.regionHcm,
        name: 'Hub 02 - Bình Thạnh',
        address: '185 Điện Biên Phủ, Phường 15, Quận Bình Thạnh, TP.HCM',
        latitude: 10.8018,
        longitude: 106.7112,
        capacity: 1500,
        contactPhone: '02838000102',
      }),
      depotRepo.create({
        id: IDS.hubQuan1,
        regionId: IDS.regionHcm,
        name: 'Hub 03 - Quận 1 Bến Thành',
        address: '45 Lê Lợi, Phường Bến Nghé, Quận 1, TP.HCM',
        latitude: 10.7725,
        longitude: 106.698,
        capacity: 1200,
        contactPhone: '02838000103',
      }),
      depotRepo.create({
        id: IDS.hubThuDuc,
        regionId: IDS.regionHcm,
        name: 'Hub 04 - Thủ Đức Linh Chiểu',
        address: '110 Võ Văn Ngân, Phường Linh Chiểu, TP. Thủ Đức, TP.HCM',
        latitude: 10.8512,
        longitude: 106.7621,
        capacity: 1200,
        contactPhone: '02838000104',
      }),
      depotRepo.create({
        id: IDS.hubTanBinh,
        regionId: IDS.regionHcm,
        name: 'Hub 05 - Tân Bình Cộng Hòa',
        address: '215 Cộng Hòa, Phường 13, Quận Tân Bình, TP.HCM',
        latitude: 10.8012,
        longitude: 106.6558,
        capacity: 1200,
        contactPhone: '02838000105',
      }),
      depotRepo.create({
        id: IDS.hubHaNoi,
        regionId: IDS.regionNorth,
        name: 'Hub Hà Nội - Cầu Giấy',
        address: '120 Xuân Thủy, Quận Cầu Giấy, TP. Hà Nội',
        latitude: 21.0368,
        longitude: 105.7826,
        capacity: 2000,
        contactPhone: '02438000106',
      }),
      depotRepo.create({
        id: IDS.hubDaNang,
        regionId: IDS.regionCentral,
        name: 'Hub Đà Nẵng - Hải Châu',
        address: '88 Nguyễn Văn Linh, Quận Hải Châu, TP. Đà Nẵng',
        latitude: 16.0604,
        longitude: 108.2165,
        capacity: 1500,
        contactPhone: '02368000107',
      }),
      depotRepo.create({
        id: IDS.hubNhaTrang,
        regionId: IDS.regionCentral,
        name: 'Hub Nha Trang - Khánh Hòa',
        address: '42 Thái Nguyên, TP. Nha Trang, Khánh Hòa',
        latitude: 12.2451,
        longitude: 109.1886,
        capacity: 1000,
        contactPhone: '02588000108',
      }),
      depotRepo.create({
        id: IDS.hubGiaLai,
        regionId: IDS.regionCentral,
        name: 'Hub Gia Lai - Pleiku',
        address: '156 Hùng Vương, TP. Pleiku, Gia Lai',
        latitude: 13.9833,
        longitude: 108.0,
        capacity: 1000,
        contactPhone: '02698000109',
      }),
      depotRepo.create({
        id: IDS.hubCanTho,
        regionId: IDS.regionHcm,
        name: 'Hub Cần Thơ - Ninh Kiều',
        address: '209 Đường 30/4, Quận Ninh Kiều, TP. Cần Thơ',
        latitude: 10.0299,
        longitude: 105.7706,
        capacity: 1200,
        contactPhone: '02928000110',
      }),
    ]);

    await zoneRepo.save(
      ZONE_POLYGONS.map((z) =>
        zoneRepo.create({
          id: z.id,
          name: z.name,
          boundaryGeoJson: z.boundaryGeoJson,
        }),
      ),
    );

    await pricingRepo.save([
      pricingRepo.create({
        id: IDS.ruleStdIntra,
        code: 'STD_INTRA_CITY',
        name: 'Tiêu chuẩn Nội thành (<=15km)',
        serviceType: ServiceType.STANDARD,
        zoneScope: PricingZoneScope.INTRA_CITY,
        baseWeightKg: 2.0,
        baseDistanceKm: 5.0,
        baseFee: 20000,
        extraPerKgFee: 5000,
        extraPerKmFee: 2000,
        insuranceRate: 0.005,
        insuranceThreshold: 1000000,
        returnFeeRate: 0.5,
        maxDistanceKm: 50,
        isActive: true,
        effectiveFrom: hoursAgo(24 * 30),
        effectiveTo: null,
      }),
      pricingRepo.create({
        id: IDS.ruleExpIntra,
        code: 'EXP_INTRA_CITY',
        name: 'Hỏa tốc Nội thành (<=15km)',
        serviceType: ServiceType.EXPRESS,
        zoneScope: PricingZoneScope.INTRA_CITY,
        baseWeightKg: 2.0,
        baseDistanceKm: 5.0,
        baseFee: 32000,
        extraPerKgFee: 7000,
        extraPerKmFee: 3000,
        insuranceRate: 0.005,
        insuranceThreshold: 1000000,
        returnFeeRate: 0.5,
        maxDistanceKm: 50,
        isActive: true,
        effectiveFrom: hoursAgo(24 * 30),
        effectiveTo: null,
      }),
      pricingRepo.create({
        id: IDS.ruleStdInter,
        code: 'STD_INTER_ZONE',
        name: 'Tiêu chuẩn Ngoại thành / Liên Hub nội vùng (<=50km)',
        serviceType: ServiceType.STANDARD,
        zoneScope: PricingZoneScope.INTER_ZONE,
        baseWeightKg: 2.0,
        baseDistanceKm: 10.0,
        baseFee: 28000,
        extraPerKgFee: 6000,
        extraPerKmFee: 2500,
        insuranceRate: 0.005,
        insuranceThreshold: 1000000,
        returnFeeRate: 0.5,
        maxDistanceKm: 50,
        isActive: true,
        effectiveFrom: hoursAgo(24 * 30),
        effectiveTo: null,
      }),
      pricingRepo.create({
        id: IDS.ruleExpInter,
        code: 'EXP_INTER_ZONE',
        name: 'Hỏa tốc Ngoại thành / Liên Hub nội vùng (<=50km)',
        serviceType: ServiceType.EXPRESS,
        zoneScope: PricingZoneScope.INTER_ZONE,
        baseWeightKg: 2.0,
        baseDistanceKm: 10.0,
        baseFee: 42000,
        extraPerKgFee: 8000,
        extraPerKmFee: 3500,
        insuranceRate: 0.005,
        insuranceThreshold: 1000000,
        returnFeeRate: 0.5,
        maxDistanceKm: 50,
        isActive: true,
        effectiveFrom: hoursAgo(24 * 30),
        effectiveTo: null,
      }),
      pricingRepo.create({
        id: IDS.ruleStdIntraRegion,
        code: 'STD_INTRA_REGION',
        name: 'Tiêu chuẩn Nội miền (Liên tỉnh cùng Miền)',
        serviceType: ServiceType.STANDARD,
        zoneScope: PricingZoneScope.INTRA_REGION,
        baseWeightKg: 2.0,
        baseDistanceKm: 100.0,
        baseFee: 32000,
        extraPerKgFee: 6000,
        extraPerKmFee: 50,
        insuranceRate: 0.005,
        insuranceThreshold: 1000000,
        returnFeeRate: 0.5,
        maxDistanceKm: 5000,
        isActive: true,
        effectiveFrom: hoursAgo(24 * 30),
        effectiveTo: null,
      }),
      pricingRepo.create({
        id: IDS.ruleExpIntraRegion,
        code: 'EXP_INTRA_REGION',
        name: 'Hỏa tốc Nội miền (Liên tỉnh cùng Miền)',
        serviceType: ServiceType.EXPRESS,
        zoneScope: PricingZoneScope.INTRA_REGION,
        baseWeightKg: 2.0,
        baseDistanceKm: 100.0,
        baseFee: 45000,
        extraPerKgFee: 9000,
        extraPerKmFee: 80,
        insuranceRate: 0.005,
        insuranceThreshold: 1000000,
        returnFeeRate: 0.5,
        maxDistanceKm: 5000,
        isActive: true,
        effectiveFrom: hoursAgo(24 * 30),
        effectiveTo: null,
      }),
      pricingRepo.create({
        id: IDS.ruleStdInterRegion,
        code: 'STD_INTER_REGION',
        name: 'Tiêu chuẩn Liên miền (Bắc - Trung - Nam)',
        serviceType: ServiceType.STANDARD,
        zoneScope: PricingZoneScope.INTER_REGION,
        baseWeightKg: 2.0,
        baseDistanceKm: 500.0,
        baseFee: 42000,
        extraPerKgFee: 8000,
        extraPerKmFee: 30,
        insuranceRate: 0.005,
        insuranceThreshold: 1000000,
        returnFeeRate: 0.5,
        maxDistanceKm: 5000,
        isActive: true,
        effectiveFrom: hoursAgo(24 * 30),
        effectiveTo: null,
      }),
      pricingRepo.create({
        id: IDS.ruleExpInterRegion,
        code: 'EXP_INTER_REGION',
        name: 'Hỏa tốc Liên miền (Bắc - Trung - Nam)',
        serviceType: ServiceType.EXPRESS,
        zoneScope: PricingZoneScope.INTER_REGION,
        baseWeightKg: 2.0,
        baseDistanceKm: 500.0,
        baseFee: 62000,
        extraPerKgFee: 12000,
        extraPerKmFee: 50,
        insuranceRate: 0.005,
        insuranceThreshold: 1000000,
        returnFeeRate: 0.5,
        maxDistanceKm: 5000,
        isActive: true,
        effectiveFrom: hoursAgo(24 * 30),
        effectiveTo: null,
      }),
    ]);

    // ── 2. Users, Customer Addresses, Drivers, ZoneDrivers, Active Shifts ─────
    const passwordHash = await bcrypt.hash('123456', 10);

    const driverSpecs = [
      {
        id: IDS.driver1,
        fullName: 'Nguyễn Văn Hùng',
        email: 'driver1@smartexpress.vn',
        phone: '0922222001',
        depotId: IDS.hubGoVap,
        licensePlate: '59G1-10101',
        vehicleType: 'MOTORBIKE',
        maxWeightKg: 50,
        maxVolumeM3: 0.8,
        shiftStatus: DriverShiftStatus.ONLINE_READY,
        zones: [IDS.zoneGoVap],
        lat: 10.831,
        lng: 106.671,
        openShift: true,
      },
      {
        id: IDS.driver2,
        fullName: 'Lê Thị Mai',
        email: 'driver2@smartexpress.vn',
        phone: '0922222002',
        depotId: IDS.hubGoVap,
        licensePlate: '59G1-20202',
        vehicleType: 'MOTORBIKE',
        maxWeightKg: 45,
        maxVolumeM3: 0.7,
        shiftStatus: DriverShiftStatus.ONLINE_READY,
        zones: [IDS.zoneGoVap],
        lat: 10.838,
        lng: 106.662,
        openShift: true,
      },
      {
        id: IDS.driver3,
        fullName: 'Phạm Quốc Bảo',
        email: 'driver3@smartexpress.vn',
        phone: '0922222003',
        depotId: IDS.hubGoVap,
        licensePlate: '59P1-30303',
        vehicleType: 'MOTORBIKE',
        maxWeightKg: 55,
        maxVolumeM3: 0.9,
        shiftStatus: DriverShiftStatus.ONLINE_READY,
        zones: [IDS.zonePhuNhuan, IDS.zoneTanBinh],
        lat: 10.8025,
        lng: 106.6815,
        openShift: true,
      },
      {
        id: IDS.driver4,
        fullName: 'Đặng Hoàng Long',
        email: 'driver4@smartexpress.vn',
        phone: '0922222004',
        depotId: IDS.hubGoVap,
        licensePlate: '51D-40404',
        vehicleType: 'VAN',
        maxWeightKg: 400,
        maxVolumeM3: 4.5,
        shiftStatus: DriverShiftStatus.ONLINE_READY,
        zones: [IDS.zoneGoVap, IDS.zoneBinhThanh],
        lat: 10.829,
        lng: 106.678,
        openShift: true,
      },
      {
        id: IDS.driver5,
        fullName: 'Võ Minh Tuấn',
        email: 'driver5@smartexpress.vn',
        phone: '0922222005',
        depotId: IDS.hubGoVap,
        licensePlate: '59G2-50505',
        vehicleType: 'MOTORBIKE',
        maxWeightKg: 50,
        maxVolumeM3: 0.8,
        shiftStatus: DriverShiftStatus.BUSY,
        zones: [IDS.zoneGoVap, IDS.zonePhuNhuan],
        lat: 10.8342,
        lng: 106.6738,
        openShift: true,
      },
      {
        id: IDS.driver6,
        fullName: 'Trịnh Gia Huy',
        email: 'driver6@smartexpress.vn',
        phone: '0922222006',
        depotId: IDS.hubGoVap,
        licensePlate: '59G2-60606',
        vehicleType: 'MOTORBIKE',
        maxWeightKg: 40,
        maxVolumeM3: 0.6,
        shiftStatus: DriverShiftStatus.OFFLINE,
        zones: [IDS.zoneGoVap],
        lat: 10.8326,
        lng: 106.6675,
        openShift: false,
      },
      {
        id: IDS.driver7,
        fullName: 'Bùi Thanh Sơn',
        email: 'driver7@smartexpress.vn',
        phone: '0922222007',
        depotId: IDS.hubBinhThanh,
        licensePlate: '59S2-70707',
        vehicleType: 'MOTORBIKE',
        maxWeightKg: 50,
        maxVolumeM3: 0.8,
        shiftStatus: DriverShiftStatus.ONLINE_READY,
        zones: [IDS.zoneBinhThanh],
        lat: 10.8065,
        lng: 106.712,
        openShift: true,
      },
      {
        id: IDS.driver8,
        fullName: 'Ngô Đức Thắng',
        email: 'driver8@smartexpress.vn',
        phone: '0922222008',
        depotId: IDS.hubBinhThanh,
        licensePlate: '51C-80808',
        vehicleType: 'TRUCK',
        maxWeightKg: 500,
        maxVolumeM3: 6.0,
        shiftStatus: DriverShiftStatus.ONLINE_READY,
        zones: [IDS.zoneBinhThanh, IDS.zoneThuDuc],
        lat: 10.812,
        lng: 106.715,
        openShift: true,
      },
      {
        id: IDS.driver9,
        fullName: 'Huỳnh Tấn Phát',
        email: 'driver9@smartexpress.vn',
        phone: '0922222009',
        depotId: IDS.hubQuan1,
        licensePlate: '59T1-90909',
        vehicleType: 'MOTORBIKE',
        maxWeightKg: 50,
        maxVolumeM3: 0.8,
        shiftStatus: DriverShiftStatus.ONLINE_READY,
        zones: [IDS.zoneQuan13],
        lat: 10.775,
        lng: 106.696,
        openShift: true,
      },
      {
        id: IDS.driver10,
        fullName: 'Nguyễn Minh Quân (Hà Nội)',
        email: 'driver10@smartexpress.vn',
        phone: '0922222010',
        depotId: IDS.hubHaNoi,
        licensePlate: '29B1-10110',
        vehicleType: 'MOTORBIKE',
        maxWeightKg: 50,
        maxVolumeM3: 0.8,
        shiftStatus: DriverShiftStatus.ONLINE_READY,
        zones: [],
        lat: 21.0368,
        lng: 105.7826,
        openShift: true,
      },
      {
        id: IDS.driver11,
        fullName: 'Trần Anh Dũng (Hà Nội)',
        email: 'driver11@smartexpress.vn',
        phone: '0922222011',
        depotId: IDS.hubHaNoi,
        licensePlate: '29C-11111',
        vehicleType: 'VAN',
        maxWeightKg: 400,
        maxVolumeM3: 4.5,
        shiftStatus: DriverShiftStatus.ONLINE_READY,
        zones: [],
        lat: 21.0285,
        lng: 105.8048,
        openShift: true,
      },
      {
        id: IDS.driver12,
        fullName: 'Lê Hoàng Nam (Đà Nẵng)',
        email: 'driver12@smartexpress.vn',
        phone: '0922222012',
        depotId: IDS.hubDaNang,
        licensePlate: '43D1-12112',
        vehicleType: 'MOTORBIKE',
        maxWeightKg: 50,
        maxVolumeM3: 0.8,
        shiftStatus: DriverShiftStatus.ONLINE_READY,
        zones: [],
        lat: 16.0604,
        lng: 108.2165,
        openShift: true,
      },
    ];

    const allUsers: User[] = [
      userRepo.create({
        id: IDS.admin,
        fullName: 'Quản Trị Viên SmartExpress',
        email: 'admin@smartexpress.vn',
        phone: '0900000001',
        passwordHash,
        role: UserRole.ADMIN,
        status: UserStatus.ACTIVE,
      }),
      userRepo.create({
        id: IDS.dispatcher,
        fullName: 'Trần Minh Điều Phối',
        email: 'dispatcher@smartexpress.vn',
        phone: '0900000002',
        passwordHash,
        role: UserRole.DISPATCHER,
        status: UserStatus.ACTIVE,
      }),
      ...Object.values(SHOPS).map((s) =>
        userRepo.create({
          id: s.id,
          fullName: s.fullName,
          email: s.email,
          phone: s.phone,
          passwordHash,
          role: UserRole.CUSTOMER,
          status: UserStatus.ACTIVE,
        }),
      ),
      ...driverSpecs.map((d) =>
        userRepo.create({
          id: d.id,
          fullName: d.fullName,
          email: d.email,
          phone: d.phone,
          passwordHash,
          role: UserRole.DRIVER,
          status: UserStatus.ACTIVE,
        }),
      ),
    ];
    await userRepo.save(allUsers);

    // Shop Address Books (1 default PICKUP/BOTH + 1 secondary address per Shop)
    await addressRepo.save(
      Object.values(SHOPS).flatMap((s) => [
        addressRepo.create({
          id: uuidv4(),
          customerId: s.id,
          label: 'Kho lấy hàng chính',
          contactName: s.fullName,
          contactPhone: s.phone,
          addressLine: s.pickupAddress,
          ward: s.ward,
          district: s.district,
          city: 'TP. Hồ Chí Minh',
          latitude: s.lat,
          longitude: s.lng,
          type: CustomerAddressType.BOTH,
          isDefault: true,
          activeDefaultCustomerId: s.id,
          deletedAt: null,
        }),
        addressRepo.create({
          id: uuidv4(),
          customerId: s.id,
          label: 'Kho phụ đóng gói',
          contactName: `${s.fullName} (Kho phụ)`,
          contactPhone: s.phone,
          addressLine: `Hẻm phụ gần ${s.pickupAddress}`,
          ward: s.ward,
          district: s.district,
          city: 'TP. Hồ Chí Minh',
          latitude: Number((s.lat + 0.0008).toFixed(7)),
          longitude: Number((s.lng + 0.0008).toFixed(7)),
          type: CustomerAddressType.PICKUP,
          isDefault: false,
          activeDefaultCustomerId: null,
          deletedAt: null,
        }),
      ]),
    );

    await driverRepo.save(
      driverSpecs.map((d) =>
        driverRepo.create({
          userId: d.id,
          depotId: d.depotId,
          licensePlate: d.licensePlate,
          vehicleType: d.vehicleType,
          maxWeightKg: d.maxWeightKg,
          maxVolumeM3: d.maxVolumeM3,
          currentShiftStatus: d.shiftStatus,
        }),
      ),
    );

    await zoneDriverRepo.save(
      driverSpecs.flatMap((d) =>
        d.zones.map((zId) =>
          zoneDriverRepo.create({
            zoneId: zId,
            driverId: d.id,
          }),
        ),
      ),
    );

    // Open Shifts & fresh GPS pings for active drivers
    const openShiftByDriver = new Map<string, Shift>();
    for (const d of driverSpecs) {
      if (!d.openShift) continue;
      const sh = shiftRepo.create({
        id: uuidv4(),
        driverId: d.id,
        startTime: hoursAgo(3),
        endTime: null,
        status: ShiftStatus.OPEN,
        startingCashCod: 500000,
        currentLatitude: d.lat,
        currentLongitude: d.lng,
        codCollected: d.id === IDS.driver5 ? 320000 : 0,
        codSubmitted: 0,
        reconciledBy: null,
        reconciledAt: null,
      });
      await shiftRepo.save(sh);
      openShiftByDriver.set(d.id, sh);

      await trackingRepo.save(
        trackingRepo.create({
          id: uuidv4(),
          driverId: d.id,
          shiftId: sh.id,
          latitude: d.lat,
          longitude: d.lng,
          batteryLevel: 88,
          timestamp: minsAgo(2),
        }),
      );
    }

    // ── Helper to persist Order + full chronological OrderStatusHistory ───────
    const usedCodes = new Set<string>();
    const allOrdersToSave: Order[] = [];
    const allHistoriesToSave: OrderStatusHistory[] = [];
    const allPickupsToSave: PickupTask[] = [];

    interface CreateOrderInput {
      code: string;
      shop?: ShopProfile | null;
      source?: OrderSource;
      status: OrderStatus;
      pickupMethod?: PickupMethod;
      pickupDepotId?: string | null;
      currentDepotId?: string | null;
      depotId?: string | null;
      pickupDriverId?: string | null;
      driverId?: string | null;
      dispatcherId?: string | null;
      pickupOverride?: {
        senderName: string;
        senderPhone: string;
        pickupAddress: string;
        lat: number;
        lng: number;
        expectedZoneId: string;
      };
      receiverName: string;
      receiverPhone: string;
      deliveryAddress: string;
      deliveryLat: number;
      deliveryLng: number;
      expectedDeliveryZoneId?: string | null;
      setZoneIdOnOrder?: boolean;
      itemName: string;
      weightKg: number;
      volumeM3?: number;
      codAmount: number;
      deliveryFee: number;
      insuranceFee?: number;
      declaredValue?: number;
      feePayer?: FeePayer;
      serviceType?: ServiceType;
      pricingRuleId?: string;
      codSettlementStatus?: CodSettlementStatus;
      shortfallAmount?: number;
      driverDebtAmount?: number;
      settledShopCodAmount?: number | null;
      platformFeeCollected?: number | null;
      returnReason?: string | null;
      notes?: string | null;
      pickedUpAt?: Date | null;
      hubArrivedAt?: Date | null;
      createdAt: Date;
      updatedAt?: Date;
      history: HistoryEvent[];
    }

    const addOrder = (input: CreateOrderInput): Order => {
      if (usedCodes.has(input.code)) {
        throw new Error(`Duplicate order code detected: ${input.code}`);
      }
      usedCodes.add(input.code);

      const deliveryZoneId = input.expectedDeliveryZoneId
        ? assertPointInExpectedZone(
            `Delivery ${input.code}`,
            input.deliveryLat,
            input.deliveryLng,
            input.expectedDeliveryZoneId,
          )
        : null;

      let pickupLat: number | null = null;
      let pickupLng: number | null = null;
      let pickupAddress: string | null = null;
      let senderName: string | null = null;
      let senderPhone: string | null = null;

      if (input.pickupOverride) {
        assertPointInExpectedZone(
          `Pickup ${input.code}`,
          input.pickupOverride.lat,
          input.pickupOverride.lng,
          input.pickupOverride.expectedZoneId,
        );
        pickupLat = input.pickupOverride.lat;
        pickupLng = input.pickupOverride.lng;
        pickupAddress = input.pickupOverride.pickupAddress;
        senderName = input.pickupOverride.senderName;
        senderPhone = input.pickupOverride.senderPhone;
      } else if (input.shop) {
        pickupLat = input.shop.lat;
        pickupLng = input.shop.lng;
        pickupAddress = input.shop.pickupAddress;
        senderName = input.shop.fullName;
        senderPhone = input.shop.phone;
      }

      const feePayer = input.feePayer ?? FeePayer.SENDER;
      const insuranceFee = input.insuranceFee ?? 0;
      const driverCollectAmount = computeDriverCollectAmount({
        codAmount: input.codAmount,
        deliveryFee: input.deliveryFee,
        insuranceFee,
        feePayer,
      });

      const resolvedCodSettlementStatus =
        input.codSettlementStatus ?? deriveInitialCodSettlementStatus(driverCollectAmount);

      const serviceType = input.serviceType ?? ServiceType.STANDARD;
      const pricingRuleId = input.pricingRuleId ?? IDS.ruleStdIntra;
      const ruleCode =
        pricingRuleId === IDS.ruleExpIntra
          ? 'EXP_INTRA_CITY'
          : pricingRuleId === IDS.ruleStdInter
            ? 'STD_INTER_ZONE'
            : pricingRuleId === IDS.ruleExpInter
              ? 'EXP_INTER_ZONE'
              : pricingRuleId === IDS.ruleStdIntraRegion
                ? 'STD_INTRA_REGION'
                : pricingRuleId === IDS.ruleExpIntraRegion
                  ? 'EXP_INTRA_REGION'
                  : pricingRuleId === IDS.ruleStdInterRegion
                    ? 'STD_INTER_REGION'
                    : pricingRuleId === IDS.ruleExpInterRegion
                      ? 'EXP_INTER_REGION'
                      : 'STD_INTRA_CITY';

      const resolvedPickupDepotId =
        input.pickupDepotId !== undefined
          ? input.pickupDepotId
          : (input.shop?.hubId ?? IDS.hubGoVap);
      const resolvedDepotId = input.depotId !== undefined ? input.depotId : IDS.hubGoVap;
      const defaultCurrentDepotId = (() => {
        if (
          input.status === OrderStatus.AT_HUB ||
          input.status === OrderStatus.READY_FOR_TRANSFER ||
          input.status === OrderStatus.IN_TRANSFER
        ) {
          return resolvedPickupDepotId;
        }
        if (
          input.status === OrderStatus.NEW ||
          input.status === OrderStatus.ASSIGNED ||
          input.status === OrderStatus.IN_TRANSIT ||
          input.status === OrderStatus.DELIVERED ||
          input.status === OrderStatus.FAILED ||
          input.status === OrderStatus.RESCHEDULED ||
          input.status === OrderStatus.RETURNING ||
          input.status === OrderStatus.RETURNED
        ) {
          return resolvedDepotId;
        }
        return null;
      })();

      const id = uuidv4();
      const order = orderRepo.create({
        id,
        code: input.code,
        customerId: input.shop ? input.shop.id : null,
        pickupDepotId: resolvedPickupDepotId,
        currentDepotId:
          input.currentDepotId !== undefined ? input.currentDepotId : defaultCurrentDepotId,
        depotId: resolvedDepotId,
        pickupDriverId: input.pickupDriverId ?? null,
        driverId: input.driverId ?? null,
        dispatcherId: input.dispatcherId ?? null,
        zoneId: input.setZoneIdOnOrder ? deliveryZoneId : null,
        senderName,
        senderPhone,
        pickupMethod: input.pickupMethod ?? PickupMethod.DOOR_PICKUP,
        pickupAddress,
        pickupLatitude: pickupLat,
        pickupLongitude: pickupLng,
        pickedUpAt: input.pickedUpAt ?? null,
        hubArrivedAt: input.hubArrivedAt ?? null,
        receiverName: input.receiverName,
        receiverPhone: input.receiverPhone,
        deliveryAddress: input.deliveryAddress,
        latitude: input.deliveryLat,
        longitude: input.deliveryLng,
        itemName: input.itemName,
        weightKg: input.weightKg,
        volumeM3: input.volumeM3 ?? Number(Math.max(0.005, input.weightKg * 0.004).toFixed(3)),
        codAmount: input.codAmount,
        declaredValue: input.declaredValue ?? input.codAmount,
        serviceType,
        feePayer,
        deliveryFee: input.deliveryFee,
        insuranceFee,
        driverCollectAmount,
        pricingRuleId,
        pricingSnapshot: buildPricingSnapshot(
          ruleCode,
          serviceType,
          input.deliveryFee,
          insuranceFee,
          input.pickupDepotId ?? input.shop?.hubId ?? IDS.hubGoVap,
          input.depotId ?? IDS.hubGoVap,
        ),
        codSettlementStatus: resolvedCodSettlementStatus,
        shortfallAmount: input.shortfallAmount ?? 0,
        shortfallResolution: null,
        shortfallResolvedBy: null,
        shortfallResolvedAt: null,
        shortfallResolutionNote: null,
        driverDebtAmount: input.driverDebtAmount ?? 0,
        settledShopCodAmount: input.settledShopCodAmount !== undefined ? input.settledShopCodAmount : null,
        platformFeeCollected: input.platformFeeCollected !== undefined ? input.platformFeeCollected : null,
        returnReason: input.returnReason ?? null,
        source: input.source ?? (input.shop ? OrderSource.ONLINE : OrderSource.ADMIN),
        notes: input.notes ?? null,
        status: input.status,
        createdAt: input.createdAt,
        updatedAt: input.updatedAt ?? input.history[input.history.length - 1]?.at ?? input.createdAt,
      });

      allOrdersToSave.push(order);

      for (const h of input.history) {
        allHistoriesToSave.push(
          historyRepo.create({
            id: uuidv4(),
            orderId: id,
            status: h.status,
            note: h.note,
            createdAt: h.at,
          }),
        );
      }

      return order;
    };

    // ══════════════════════════════════════════════════════════════════════════
    // NHÓM 2: CHẶNG 1 – TEST /pickups (15 ĐƠN)
    // ══════════════════════════════════════════════════════════════════════════

    // 2A. 3 đơn CREATED (DOOR_PICKUP) — test duyệt hàng loạt
    addOrder({
      code: 'SE-FM-CRT-01',
      shop: SHOPS.shop1,
      status: OrderStatus.CREATED,
      pickupDepotId: IDS.hubGoVap,
      depotId: IDS.hubBinhThanh,
      receiverName: 'Nguyễn Minh Châu',
      receiverPhone: '0931000001',
      deliveryAddress: '45 Phan Đăng Lưu, P.3, Bình Thạnh, TP.HCM',
      deliveryLat: 10.8042,
      deliveryLng: 106.701,
      expectedDeliveryZoneId: IDS.zoneBinhThanh,
      itemName: 'Áo khoác denim nữ form rộng',
      weightKg: 2.0,
      codAmount: 420000,
      deliveryFee: 22000,
      feePayer: FeePayer.SENDER,
      createdAt: minsAgo(45),
      history: [{ status: OrderStatus.CREATED, note: 'Shop tạo đơn online trên Customer Portal', at: minsAgo(45) }],
    });

    addOrder({
      code: 'SE-FM-CRT-02',
      shop: SHOPS.shop2, // Shop without email (email = NULL)
      status: OrderStatus.CREATED,
      pickupDepotId: IDS.hubGoVap,
      depotId: IDS.hubQuan1,
      receiverName: 'Trần Thị Thu Hà',
      receiverPhone: '0931000002',
      deliveryAddress: '88 Đồng Khởi, P. Bến Nghé, Quận 1, TP.HCM',
      deliveryLat: 10.7765,
      deliveryLng: 106.7035,
      expectedDeliveryZoneId: IDS.zoneQuan13,
      itemName: 'Bộ serum dưỡng da Vitamin C',
      weightKg: 1.2,
      codAmount: 680000,
      deliveryFee: 28000,
      feePayer: FeePayer.RECEIVER,
      pricingRuleId: IDS.ruleStdInter,
      createdAt: minsAgo(35),
      history: [{ status: OrderStatus.CREATED, note: 'Shop tạo đơn online (tài khoản đăng ký bằng SĐT)', at: minsAgo(35) }],
    });

    addOrder({
      code: 'SE-FM-CRT-03',
      shop: SHOPS.shop4,
      status: OrderStatus.CREATED,
      pickupDepotId: IDS.hubQuan1,
      depotId: IDS.hubGoVap,
      receiverName: 'Lê Quang Khải',
      receiverPhone: '0931000003',
      deliveryAddress: '118 Phan Xích Long, P.2, Phú Nhuận, TP.HCM',
      deliveryLat: 10.7995,
      deliveryLng: 106.6875,
      expectedDeliveryZoneId: IDS.zonePhuNhuan,
      itemName: 'Tai nghe Bluetooth chống ồn ANC',
      weightKg: 0.8,
      codAmount: 890000,
      deliveryFee: 32000,
      serviceType: ServiceType.EXPRESS,
      pricingRuleId: IDS.ruleExpIntra,
      feePayer: FeePayer.SENDER,
      createdAt: minsAgo(20),
      history: [{ status: OrderStatus.CREATED, note: 'Shop tạo đơn hỏa tốc online', at: minsAgo(20) }],
    });

    // 2B. 7 đơn CONFIRMED (DOOR_PICKUP) tại Hub 01 — bấm "Tự động phân công (VRP)" test ngay!
    // (i) 3 đơn cùng Shop 1 (tọa độ lệch <= 15m -> gom thành 1 điểm dừng)
    addOrder({
      code: 'SE-FM-VRP-01',
      shop: SHOPS.shop1,
      status: OrderStatus.CONFIRMED,
      pickupDepotId: IDS.hubGoVap,
      depotId: IDS.hubTanBinh,
      dispatcherId: IDS.dispatcher,
      pickupOverride: {
        senderName: SHOPS.shop1.fullName,
        senderPhone: SHOPS.shop1.phone,
        pickupAddress: SHOPS.shop1.pickupAddress,
        lat: 10.828,
        lng: 106.682,
        expectedZoneId: IDS.zoneGoVap,
      },
      receiverName: 'Phạm Thúy Vy',
      receiverPhone: '0932000001',
      deliveryAddress: '95 Hoàng Hoa Thám, P.13, Tân Bình, TP.HCM',
      deliveryLat: 10.8025,
      deliveryLng: 106.6475,
      expectedDeliveryZoneId: IDS.zoneTanBinh,
      itemName: 'Đầm linen trắng dáng dài',
      weightKg: 3.0,
      codAmount: 490000,
      deliveryFee: 24000,
      feePayer: FeePayer.SENDER,
      createdAt: hoursAgo(3),
      history: [
        { status: OrderStatus.CREATED, note: 'Shop 1 tạo đơn lấy tận nơi', at: hoursAgo(3) },
        { status: OrderStatus.CONFIRMED, note: 'Điều phối đã duyệt đơn về Hub 01 - Gò Vấp', at: hoursAgo(2.5) },
      ],
    });

    addOrder({
      code: 'SE-FM-VRP-02',
      shop: SHOPS.shop1,
      status: OrderStatus.CONFIRMED,
      pickupDepotId: IDS.hubGoVap,
      depotId: IDS.hubGoVap,
      dispatcherId: IDS.dispatcher,
      pickupOverride: {
        senderName: SHOPS.shop1.fullName,
        senderPhone: SHOPS.shop1.phone,
        pickupAddress: SHOPS.shop1.pickupAddress,
        lat: 10.82805,
        lng: 106.68204,
        expectedZoneId: IDS.zoneGoVap,
      },
      receiverName: 'Hoàng Ngọc Diệp',
      receiverPhone: '0932000002',
      deliveryAddress: '64 Hoa Sứ, P.7, Phú Nhuận, TP.HCM',
      deliveryLat: 10.8012,
      deliveryLng: 106.6865,
      expectedDeliveryZoneId: IDS.zonePhuNhuan,
      itemName: 'Set vest công sở cao cấp',
      weightKg: 4.5,
      codAmount: 780000,
      deliveryFee: 26000,
      feePayer: FeePayer.RECEIVER,
      createdAt: hoursAgo(2.9),
      history: [
        { status: OrderStatus.CREATED, note: 'Shop 1 tạo đơn lấy tận nơi', at: hoursAgo(2.9) },
        { status: OrderStatus.CONFIRMED, note: 'Điều phối đã duyệt đơn về Hub 01 - Gò Vấp', at: hoursAgo(2.4) },
      ],
    });

    addOrder({
      code: 'SE-FM-VRP-03',
      shop: SHOPS.shop1,
      status: OrderStatus.CONFIRMED,
      pickupDepotId: IDS.hubGoVap,
      depotId: IDS.hubBinhThanh,
      dispatcherId: IDS.dispatcher,
      pickupOverride: {
        senderName: SHOPS.shop1.fullName,
        senderPhone: SHOPS.shop1.phone,
        pickupAddress: SHOPS.shop1.pickupAddress,
        lat: 10.82798,
        lng: 106.68196,
        expectedZoneId: IDS.zoneGoVap,
      },
      receiverName: 'Đỗ Thị Kim Ngân',
      receiverPhone: '0932000003',
      deliveryAddress: '210 Xô Viết Nghệ Tĩnh, P.21, Bình Thạnh, TP.HCM',
      deliveryLat: 10.802,
      deliveryLng: 106.7125,
      expectedDeliveryZoneId: IDS.zoneBinhThanh,
      itemName: 'Quần jeans ống rộng xanh nhạt',
      weightKg: 2.5,
      codAmount: 360000,
      deliveryFee: 22000,
      feePayer: FeePayer.SENDER,
      createdAt: hoursAgo(2.8),
      history: [
        { status: OrderStatus.CREATED, note: 'Shop 1 tạo đơn lấy tận nơi', at: hoursAgo(2.8) },
        { status: OrderStatus.CONFIRMED, note: 'Điều phối đã duyệt đơn về Hub 01 - Gò Vấp', at: hoursAgo(2.3) },
      ],
    });

    // (ii) 2 đơn Shop 2 (cùng Zone 01 Gò Vấp, khác vị trí Shop 1 -> test tối ưu ghé 2 Shop)
    addOrder({
      code: 'SE-FM-VRP-04',
      shop: SHOPS.shop2,
      status: OrderStatus.CONFIRMED,
      pickupDepotId: IDS.hubGoVap,
      depotId: IDS.hubGoVap,
      dispatcherId: IDS.dispatcher,
      receiverName: 'Bùi Lan Phương',
      receiverPhone: '0932000004',
      deliveryAddress: '412 Lê Đức Thọ, P.16, Gò Vấp, TP.HCM',
      deliveryLat: 10.844,
      deliveryLng: 106.6695,
      expectedDeliveryZoneId: IDS.zoneGoVap,
      itemName: 'Kem chống nắng phổ rộng SPF50+',
      weightKg: 3.5,
      codAmount: 450000,
      deliveryFee: 20000,
      feePayer: FeePayer.SENDER,
      createdAt: hoursAgo(2.7),
      history: [
        { status: OrderStatus.CREATED, note: 'Shop 2 tạo đơn lấy tận nơi', at: hoursAgo(2.7) },
        { status: OrderStatus.CONFIRMED, note: 'Điều phối đã duyệt đơn về Hub 01 - Gò Vấp', at: hoursAgo(2.2) },
      ],
    });

    addOrder({
      code: 'SE-FM-VRP-05',
      shop: SHOPS.shop2,
      status: OrderStatus.CONFIRMED,
      pickupDepotId: IDS.hubGoVap,
      depotId: IDS.hubThuDuc,
      dispatcherId: IDS.dispatcher,
      receiverName: 'Vũ Thị Bảo Trâm',
      receiverPhone: '0932000005',
      deliveryAddress: '86 Đặng Văn Bi, P. Bình Thọ, TP. Thủ Đức, TP.HCM',
      deliveryLat: 10.8465,
      deliveryLng: 106.761,
      expectedDeliveryZoneId: IDS.zoneThuDuc,
      itemName: 'Bộ dầu gội thảo dược phục hồi',
      weightKg: 4.0,
      codAmount: 540000,
      deliveryFee: 28000,
      pricingRuleId: IDS.ruleStdInter,
      feePayer: FeePayer.RECEIVER,
      createdAt: hoursAgo(2.6),
      history: [
        { status: OrderStatus.CREATED, note: 'Shop 2 tạo đơn lấy tận nơi', at: hoursAgo(2.6) },
        { status: OrderStatus.CONFIRMED, note: 'Điều phối đã duyệt đơn về Hub 01 - Gò Vấp', at: hoursAgo(2.1) },
      ],
    });

    // (iii) 1 đơn hàng nặng 80 kg thuộc Shop 3 (gắn Hub 01 -> vượt tải xe máy, tự động chọn xe tải VAN driver4!)
    addOrder({
      code: 'SE-FM-VRP-06',
      shop: SHOPS.shop3,
      status: OrderStatus.CONFIRMED,
      pickupDepotId: IDS.hubGoVap,
      depotId: IDS.hubGoVap,
      dispatcherId: IDS.dispatcher,
      receiverName: 'Nguyễn Hữu Phước',
      receiverPhone: '0932000006',
      deliveryAddress: '550 Phan Văn Trị, P.7, Gò Vấp, TP.HCM',
      deliveryLat: 10.8275,
      deliveryLng: 106.6855,
      expectedDeliveryZoneId: IDS.zoneGoVap,
      itemName: 'Máy giặt cửa ngang Inverter 10kg (Hàng nặng)',
      weightKg: 80.0,
      volumeM3: 0.65,
      codAmount: 2500000,
      deliveryFee: 165000,
      insuranceFee: 12500,
      declaredValue: 2500000,
      feePayer: FeePayer.SENDER,
      notes: 'Hàng cồng kềnh 80kg — bắt buộc xe VAN/Tải đến lấy',
      createdAt: hoursAgo(2.5),
      history: [
        { status: OrderStatus.CREATED, note: 'Shop 3 tạo đơn hàng nặng 80kg', at: hoursAgo(2.5) },
        { status: OrderStatus.CONFIRMED, note: 'Điều phối duyệt đơn nặng về Hub 01 - Gò Vấp (cần xe tải/VAN)', at: hoursAgo(2.0) },
      ],
    });

    // (iv) 1 đơn khác Zone (nằm trong Zone 04 Thủ Đức, gắn Hub 01 -> test Hub Fallback mượn tài xế Hub 01!)
    addOrder({
      code: 'SE-FM-VRP-07',
      shop: SHOPS.shop4,
      status: OrderStatus.CONFIRMED,
      pickupDepotId: IDS.hubGoVap,
      depotId: IDS.hubGoVap,
      dispatcherId: IDS.dispatcher,
      pickupOverride: {
        senderName: 'Chi nhánh Phụ Kiện Thủ Đức (Shop 4)',
        senderPhone: SHOPS.shop4.phone,
        pickupAddress: '22 Võ Văn Ngân, P. Trường Thọ, TP. Thủ Đức, TP.HCM',
        lat: 10.8505,
        lng: 106.758,
        expectedZoneId: IDS.zoneThuDuc,
      },
      receiverName: 'Trương Tấn Lộc',
      receiverPhone: '0932000007',
      deliveryAddress: '190 Nguyễn Oanh, P.17, Gò Vấp, TP.HCM',
      deliveryLat: 10.8388,
      deliveryLng: 106.6782,
      expectedDeliveryZoneId: IDS.zoneGoVap,
      itemName: 'Màn hình máy tính 24 inch IPS',
      weightKg: 5.5,
      codAmount: 1950000,
      deliveryFee: 36000,
      insuranceFee: 9750,
      declaredValue: 1950000,
      pricingRuleId: IDS.ruleStdInter,
      feePayer: FeePayer.SENDER,
      notes: 'Điểm lấy thuộc Zone 04 (khác Zone tài xế Hub 01) để test fallback toàn Hub',
      createdAt: hoursAgo(2.4),
      history: [
        { status: OrderStatus.CREATED, note: 'Shop 4 tạo đơn lấy tại chi nhánh Thủ Đức', at: hoursAgo(2.4) },
        { status: OrderStatus.CONFIRMED, note: 'Điều phối duyệt đơn về Hub 01 - Gò Vấp', at: hoursAgo(1.9) },
      ],
    });

    // 2C. 2 đơn CONFIRMED (DROP_OFF_AT_HUB) -> test scan-inbound thẳng ở /hub-intake
    addOrder({
      code: 'SE-FM-DRP-01',
      shop: SHOPS.shop1,
      status: OrderStatus.CONFIRMED,
      pickupMethod: PickupMethod.DROP_OFF_AT_HUB,
      pickupDepotId: IDS.hubGoVap,
      depotId: IDS.hubQuan1,
      dispatcherId: IDS.dispatcher,
      receiverName: 'Phan Thanh Thảo',
      receiverPhone: '0933000001',
      deliveryAddress: '142 Pasteur, P. Bến Nghé, Quận 1, TP.HCM',
      deliveryLat: 10.779,
      deliveryLng: 106.6975,
      expectedDeliveryZoneId: IDS.zoneQuan13,
      itemName: 'Túi xách da công sở màu kem',
      weightKg: 1.5,
      codAmount: 550000,
      deliveryFee: 24000,
      feePayer: FeePayer.SENDER,
      createdAt: hoursAgo(2.2),
      history: [
        { status: OrderStatus.CREATED, note: 'Shop 1 chọn tự mang hàng ra Hub 01', at: hoursAgo(2.2) },
        { status: OrderStatus.CONFIRMED, note: 'Đã xác nhận đơn Drop-off, chờ Shop mang ra Hub 01 - Gò Vấp', at: hoursAgo(1.8) },
      ],
    });

    addOrder({
      code: 'SE-FM-DRP-02',
      shop: SHOPS.shop2,
      status: OrderStatus.CONFIRMED,
      pickupMethod: PickupMethod.DROP_OFF_AT_HUB,
      pickupDepotId: IDS.hubGoVap,
      depotId: IDS.hubBinhThanh,
      dispatcherId: IDS.dispatcher,
      receiverName: 'Ngô Thị Cẩm Tú',
      receiverPhone: '0933000002',
      deliveryAddress: '90 D2 Nguyễn Gia Trí, P.25, Bình Thạnh, TP.HCM',
      deliveryLat: 10.805,
      deliveryLng: 106.7165,
      expectedDeliveryZoneId: IDS.zoneBinhThanh,
      itemName: 'Son dưỡng môi hữu cơ Nhật Bản',
      weightKg: 0.6,
      codAmount: 240000,
      deliveryFee: 20000,
      feePayer: FeePayer.RECEIVER,
      createdAt: hoursAgo(2.0),
      history: [
        { status: OrderStatus.CREATED, note: 'Shop 2 chọn tự gửi bưu cục Hub 01', at: hoursAgo(2.0) },
        { status: OrderStatus.CONFIRMED, note: 'Đã xác nhận đơn Drop-off tại Hub 01 - Gò Vấp', at: hoursAgo(1.6) },
      ],
    });

    // 2D. 3 đơn đang lấy hàng (PICKUP_ASSIGNED, PICKING_UP, PICKED_UP) kèm pickup_tasks active
    // driver1 đang giữ 5kg + 6kg = 11kg / 50kg (trống 39kg); driver2 đang giữ 6kg / 45kg (trống 39kg)
    const ordAct1 = addOrder({
      code: 'SE-FM-ACT-01',
      shop: SHOPS.shop1,
      status: OrderStatus.PICKUP_ASSIGNED,
      pickupDepotId: IDS.hubGoVap,
      depotId: IDS.hubGoVap,
      pickupDriverId: IDS.driver1,
      dispatcherId: IDS.dispatcher,
      receiverName: 'Lý Minh Trí',
      receiverPhone: '0934000001',
      deliveryAddress: '310 Thống Nhất, P.16, Gò Vấp, TP.HCM',
      deliveryLat: 10.841,
      deliveryLng: 106.665,
      expectedDeliveryZoneId: IDS.zoneGoVap,
      itemName: 'Thùng 10 áo sơ mi lụa cao cấp',
      weightKg: 5.0,
      codAmount: 720000,
      deliveryFee: 26000,
      feePayer: FeePayer.SENDER,
      createdAt: hoursAgo(4),
      history: [
        { status: OrderStatus.CREATED, note: 'Shop 1 tạo đơn lấy tận nơi', at: hoursAgo(4) },
        { status: OrderStatus.CONFIRMED, note: 'Duyệt đơn về Hub 01 - Gò Vấp', at: hoursAgo(3.5) },
        { status: OrderStatus.PICKUP_ASSIGNED, note: 'Phân công tài xế Nguyễn Văn Hùng (59G1-10101) đến lấy hàng', at: hoursAgo(1.5) },
      ],
    });
    allPickupsToSave.push(
      pickupRepo.create({
        id: uuidv4(),
        orderId: ordAct1.id,
        activeOrderId: ordAct1.id,
        driverId: IDS.driver1,
        targetHubId: IDS.hubGoVap,
        assignedBy: IDS.dispatcher,
        status: PickupTaskStatus.ASSIGNED,
        assignedAt: hoursAgo(1.5),
      }),
    );

    const ordAct2 = addOrder({
      code: 'SE-FM-ACT-02',
      shop: SHOPS.shop2,
      status: OrderStatus.PICKING_UP,
      pickupDepotId: IDS.hubGoVap,
      depotId: IDS.hubTanBinh,
      pickupDriverId: IDS.driver1,
      dispatcherId: IDS.dispatcher,
      receiverName: 'Đinh Hoàng Nam',
      receiverPhone: '0934000002',
      deliveryAddress: '128 Trường Chinh, P.12, Tân Bình, TP.HCM',
      deliveryLat: 10.7995,
      deliveryLng: 106.649,
      expectedDeliveryZoneId: IDS.zoneTanBinh,
      itemName: 'Thùng mỹ phẩm chăm sóc da spa',
      weightKg: 6.0,
      codAmount: 950000,
      deliveryFee: 30000,
      feePayer: FeePayer.SENDER,
      createdAt: hoursAgo(4.2),
      history: [
        { status: OrderStatus.CREATED, note: 'Shop 2 tạo đơn lấy tận nơi', at: hoursAgo(4.2) },
        { status: OrderStatus.CONFIRMED, note: 'Duyệt đơn về Hub 01 - Gò Vấp', at: hoursAgo(3.8) },
        { status: OrderStatus.PICKUP_ASSIGNED, note: 'Phân công tài xế Nguyễn Văn Hùng lấy hàng', at: hoursAgo(1.8) },
        { status: OrderStatus.PICKING_UP, note: 'Tài xế Nguyễn Văn Hùng đang di chuyển tới Shop 2', at: minsAgo(40) },
      ],
    });
    allPickupsToSave.push(
      pickupRepo.create({
        id: uuidv4(),
        orderId: ordAct2.id,
        activeOrderId: ordAct2.id,
        driverId: IDS.driver1,
        targetHubId: IDS.hubGoVap,
        assignedBy: IDS.dispatcher,
        status: PickupTaskStatus.PICKING_UP,
        assignedAt: hoursAgo(1.8),
        startedAt: minsAgo(40),
      }),
    );

    const ordAct3 = addOrder({
      code: 'SE-FM-ACT-03',
      shop: SHOPS.shop1,
      status: OrderStatus.PICKED_UP,
      pickupDepotId: IDS.hubGoVap,
      depotId: IDS.hubGoVap,
      pickupDriverId: IDS.driver2,
      dispatcherId: IDS.dispatcher,
      pickedUpAt: minsAgo(25),
      receiverName: 'Cao Thị Hồng Nhung',
      receiverPhone: '0934000003',
      deliveryAddress: '75 Nguyễn Kiệm, P.3, Gò Vấp, TP.HCM',
      deliveryLat: 10.824,
      deliveryLng: 106.6785,
      expectedDeliveryZoneId: IDS.zoneGoVap,
      itemName: 'Kiện giày boot nữ da lộn (6 đôi)',
      weightKg: 6.0,
      codAmount: 840000,
      deliveryFee: 28000,
      feePayer: FeePayer.RECEIVER,
      createdAt: hoursAgo(4.5),
      history: [
        { status: OrderStatus.CREATED, note: 'Shop 1 tạo đơn lấy tận nơi', at: hoursAgo(4.5) },
        { status: OrderStatus.CONFIRMED, note: 'Duyệt đơn về Hub 01 - Gò Vấp', at: hoursAgo(4.0) },
        { status: OrderStatus.PICKUP_ASSIGNED, note: 'Phân công tài xế Lê Thị Mai (59G1-20202)', at: hoursAgo(2.2) },
        { status: OrderStatus.PICKING_UP, note: 'Tài xế đang trên đường tới Shop 1', at: hoursAgo(1.1) },
        { status: OrderStatus.PICKED_UP, note: 'Tài xế đã nhận hàng tại Shop 1, đang mang về Hub 01', at: minsAgo(25) },
      ],
    });
    allPickupsToSave.push(
      pickupRepo.create({
        id: uuidv4(),
        orderId: ordAct3.id,
        activeOrderId: ordAct3.id,
        driverId: IDS.driver2,
        targetHubId: IDS.hubGoVap,
        assignedBy: IDS.dispatcher,
        status: PickupTaskStatus.PICKED_UP,
        assignedAt: hoursAgo(2.2),
        startedAt: hoursAgo(1.1),
        pickedUpAt: minsAgo(25),
      }),
    );

    // ══════════════════════════════════════════════════════════════════════════
    // NHÓM 3: CHẶNG 2 – TEST /hub-intake (5 ĐƠN)
    // ══════════════════════════════════════════════════════════════════════════

    // 3A. 2 đơn PICKED_UP đã bàn giao Hub (PickupTaskStatus.HANDOVER_PENDING) -> quét scan-inbound ngay!
    const ordInb1 = addOrder({
      code: 'SE-HB-INB-01',
      shop: SHOPS.shop1,
      status: OrderStatus.PICKED_UP,
      pickupDepotId: IDS.hubGoVap,
      depotId: IDS.hubGoVap,
      pickupDriverId: IDS.driver3,
      dispatcherId: IDS.dispatcher,
      pickedUpAt: hoursAgo(1.2),
      receiverName: 'Tô Minh Quân',
      receiverPhone: '0935000001',
      deliveryAddress: '205 Lê Văn Thọ, P.9, Gò Vấp, TP.HCM',
      deliveryLat: 10.846,
      deliveryLng: 106.6565,
      expectedDeliveryZoneId: IDS.zoneGoVap,
      itemName: 'Áo len cổ lọ mùa đông',
      weightKg: 3.2,
      codAmount: 390000,
      deliveryFee: 22000,
      feePayer: FeePayer.SENDER,
      createdAt: hoursAgo(5),
      history: [
        { status: OrderStatus.CREATED, note: 'Shop 1 tạo đơn online', at: hoursAgo(5) },
        { status: OrderStatus.CONFIRMED, note: 'Duyệt đơn về Hub 01 - Gò Vấp', at: hoursAgo(4.5) },
        { status: OrderStatus.PICKUP_ASSIGNED, note: 'Phân công tài xế Phạm Quốc Bảo lấy hàng', at: hoursAgo(3) },
        { status: OrderStatus.PICKING_UP, note: 'Tài xế đang đi lấy hàng', at: hoursAgo(2) },
        { status: OrderStatus.PICKED_UP, note: 'Đã bàn giao tại Hub 01 - Gò Vấp, chờ nhân viên quét nhập kho', at: minsAgo(35) },
      ],
    });
    allPickupsToSave.push(
      pickupRepo.create({
        id: uuidv4(),
        orderId: ordInb1.id,
        activeOrderId: ordInb1.id,
        driverId: IDS.driver3,
        targetHubId: IDS.hubGoVap,
        assignedBy: IDS.dispatcher,
        status: PickupTaskStatus.HANDOVER_PENDING,
        assignedAt: hoursAgo(3),
        startedAt: hoursAgo(2),
        pickedUpAt: hoursAgo(1.2),
        handedOverAt: minsAgo(35),
      }),
    );

    const ordInb2 = addOrder({
      code: 'SE-HB-INB-02',
      shop: SHOPS.shop3,
      status: OrderStatus.PICKED_UP,
      pickupDepotId: IDS.hubBinhThanh,
      depotId: IDS.hubBinhThanh,
      pickupDriverId: IDS.driver7,
      dispatcherId: IDS.dispatcher,
      pickedUpAt: hoursAgo(1.1),
      receiverName: 'Vương Thị Mỹ Linh',
      receiverPhone: '0935000002',
      deliveryAddress: '62 Ung Văn Khiêm, P.25, Bình Thạnh, TP.HCM',
      deliveryLat: 10.8075,
      deliveryLng: 106.7185,
      expectedDeliveryZoneId: IDS.zoneBinhThanh,
      itemName: 'Nồi chiên không dầu 6L Philips',
      weightKg: 8.5,
      codAmount: 1450000,
      deliveryFee: 38000,
      insuranceFee: 7250,
      declaredValue: 1450000,
      feePayer: FeePayer.RECEIVER,
      createdAt: hoursAgo(5.2),
      history: [
        { status: OrderStatus.CREATED, note: 'Shop 3 tạo đơn online', at: hoursAgo(5.2) },
        { status: OrderStatus.CONFIRMED, note: 'Duyệt đơn về Hub 02 - Bình Thạnh', at: hoursAgo(4.6) },
        { status: OrderStatus.PICKUP_ASSIGNED, note: 'Phân công tài xế Bùi Thanh Sơn lấy hàng', at: hoursAgo(3.2) },
        { status: OrderStatus.PICKING_UP, note: 'Tài xế đang đi lấy hàng tại Shop 3', at: hoursAgo(2.1) },
        { status: OrderStatus.PICKED_UP, note: 'Đã bàn giao tại Hub 02 - Bình Thạnh, chờ quét nhập kho', at: minsAgo(28) },
      ],
    });
    allPickupsToSave.push(
      pickupRepo.create({
        id: uuidv4(),
        orderId: ordInb2.id,
        activeOrderId: ordInb2.id,
        driverId: IDS.driver7,
        targetHubId: IDS.hubBinhThanh,
        assignedBy: IDS.dispatcher,
        status: PickupTaskStatus.HANDOVER_PENDING,
        assignedAt: hoursAgo(3.2),
        startedAt: hoursAgo(2.1),
        pickedUpAt: hoursAgo(1.1),
        handedOverAt: minsAgo(28),
      }),
    );

    // 3B. 3 đơn AT_HUB -> bấm sort-ready đẩy sang NEW ngay!
    const atHubSpecs = [
      {
        code: 'SE-HB-SRT-01',
        shop: SHOPS.shop1,
        receiverName: 'Hà Quốc Vinh',
        receiverPhone: '0936000001',
        deliveryAddress: '115 Nguyễn Thái Sơn, P.4, Gò Vấp, TP.HCM',
        lat: 10.8245,
        lng: 106.685,
        zoneId: IDS.zoneGoVap,
        itemName: 'Áo thun polo nam cotton',
        weightKg: 2.2,
        codAmount: 310000,
        deliveryFee: 20000,
        feePayer: FeePayer.SENDER,
      },
      {
        code: 'SE-HB-SRT-02',
        shop: SHOPS.shop2,
        receiverName: 'Dương Thanh Mai',
        receiverPhone: '0936000002',
        deliveryAddress: '48 Huỳnh Văn Bánh, P.15, Phú Nhuận, TP.HCM',
        lat: 10.7955,
        lng: 106.6785,
        zoneId: IDS.zonePhuNhuan,
        itemName: 'Nước tẩy trang dịu nhẹ 500ml',
        weightKg: 1.8,
        codAmount: 270000,
        deliveryFee: 22000,
        feePayer: FeePayer.RECEIVER,
      },
      {
        code: 'SE-HB-SRT-03',
        shop: SHOPS.shop4,
        receiverName: 'Châu Minh Nhật',
        receiverPhone: '0936000003',
        deliveryAddress: '84 Bàu Cát, P.14, Tân Bình, TP.HCM',
        lat: 10.7965,
        lng: 106.6425,
        zoneId: IDS.zoneTanBinh,
        itemName: 'Bàn phím cơ không dây 75%',
        weightKg: 3.0,
        codAmount: 1150000,
        deliveryFee: 26000,
        insuranceFee: 5750,
        declaredValue: 1150000,
        feePayer: FeePayer.SENDER,
      },
    ];

    for (const spec of atHubSpecs) {
      const ord = addOrder({
        code: spec.code,
        shop: spec.shop,
        status: OrderStatus.AT_HUB,
        pickupDepotId: IDS.hubGoVap,
        depotId: IDS.hubGoVap,
        pickupDriverId: IDS.driver1,
        dispatcherId: IDS.dispatcher,
        pickedUpAt: hoursAgo(3),
        hubArrivedAt: hoursAgo(1.5),
        receiverName: spec.receiverName,
        receiverPhone: spec.receiverPhone,
        deliveryAddress: spec.deliveryAddress,
        deliveryLat: spec.lat,
        deliveryLng: spec.lng,
        expectedDeliveryZoneId: spec.zoneId,
        itemName: spec.itemName,
        weightKg: spec.weightKg,
        codAmount: spec.codAmount,
        deliveryFee: spec.deliveryFee,
        insuranceFee: spec.insuranceFee ?? 0,
        declaredValue: spec.declaredValue ?? spec.codAmount,
        feePayer: spec.feePayer,
        createdAt: hoursAgo(6),
        history: [
          { status: OrderStatus.CREATED, note: `${spec.shop.fullName} tạo đơn online`, at: hoursAgo(6) },
          { status: OrderStatus.CONFIRMED, note: 'Điều phối duyệt đơn về Hub 01 - Gò Vấp', at: hoursAgo(5) },
          { status: OrderStatus.PICKUP_ASSIGNED, note: 'Phân công tài xế lấy hàng', at: hoursAgo(4) },
          { status: OrderStatus.PICKED_UP, note: 'Tài xế đã lấy hàng thành công', at: hoursAgo(3) },
          { status: OrderStatus.AT_HUB, note: 'Hub 01 - Gò Vấp đã quét nhập kho thành công, chờ phân loại VRP', at: hoursAgo(1.5) },
        ],
      });
      allPickupsToSave.push(
        pickupRepo.create({
          id: uuidv4(),
          orderId: ord.id,
          activeOrderId: null,
          driverId: IDS.driver1,
          targetHubId: IDS.hubGoVap,
          assignedBy: IDS.dispatcher,
          status: PickupTaskStatus.COMPLETED,
          assignedAt: hoursAgo(4),
          startedAt: hoursAgo(3.5),
          pickedUpAt: hoursAgo(3),
          handedOverAt: hoursAgo(2),
          completedAt: hoursAgo(1.5),
        }),
      );
    }

    // ══════════════════════════════════════════════════════════════════════════
    // NHÓM 4: CHẶNG 3 – TEST /vrp (9 ĐƠN NEW TẠI HUB 01)
    // ══════════════════════════════════════════════════════════════════════════

    const vrpNewSpecs = [
      {
        code: 'SE-LM-NEW-01',
        shop: SHOPS.shop1,
        receiverName: 'Nguyễn Thanh Tùng',
        receiverPhone: '0937000001',
        deliveryAddress: '188 Quang Trung, P.10, Gò Vấp, TP.HCM',
        lat: 10.8315,
        lng: 106.669,
        zoneId: IDS.zoneGoVap,
        itemName: 'Áo khoác gió thể thao nam',
        weightKg: 2.5,
        codAmount: 420000,
        deliveryFee: 20000,
        feePayer: FeePayer.SENDER,
      },
      {
        code: 'SE-LM-NEW-02',
        shop: SHOPS.shop2,
        receiverName: 'Trần Ngọc Hân',
        receiverPhone: '0937000002',
        deliveryAddress: '520 Phạm Văn Chiêu, P.16, Gò Vấp, TP.HCM',
        lat: 10.8485,
        lng: 106.655,
        zoneId: IDS.zoneGoVap,
        itemName: 'Combo mặt nạ cấp ẩm Hàn Quốc',
        weightKg: 1.8,
        codAmount: 350000,
        deliveryFee: 20000,
        feePayer: FeePayer.RECEIVER,
      },
      {
        code: 'SE-LM-NEW-03',
        shop: null, // Internal ADMIN order
        receiverName: 'Lê Hoàng Phúc',
        receiverPhone: '0937000003',
        deliveryAddress: '72 Dương Quảng Hàm, P.5, Gò Vấp, TP.HCM',
        lat: 10.831,
        lng: 106.686,
        zoneId: IDS.zoneGoVap,
        itemName: 'Thùng hồ sơ chứng từ kế toán',
        weightKg: 6.5,
        codAmount: 0,
        deliveryFee: 28000,
        feePayer: FeePayer.SENDER,
      },
      {
        code: 'SE-LM-NEW-04',
        shop: SHOPS.shop1,
        receiverName: 'Phạm Bảo Ngọc',
        receiverPhone: '0937000004',
        deliveryAddress: '132 Phan Đình Phùng, P.2, Phú Nhuận, TP.HCM',
        lat: 10.796,
        lng: 106.6845,
        zoneId: IDS.zonePhuNhuan,
        itemName: 'Chân váy xếp ly công sở',
        weightKg: 1.5,
        codAmount: 290000,
        deliveryFee: 22000,
        feePayer: FeePayer.RECEIVER,
      },
      {
        code: 'SE-LM-NEW-05',
        shop: SHOPS.shop4,
        receiverName: 'Đoàn Gia Bảo',
        receiverPhone: '0937000005',
        deliveryAddress: '240 Nguyễn Văn Trỗi, P.8, Phú Nhuận, TP.HCM',
        lat: 10.7985,
        lng: 106.6755,
        zoneId: IDS.zonePhuNhuan,
        itemName: 'Sạc dự phòng 20000mAh sạc nhanh',
        weightKg: 2.0,
        codAmount: 620000,
        deliveryFee: 24000,
        feePayer: FeePayer.SENDER,
      },
      {
        code: 'SE-LM-NEW-06',
        shop: SHOPS.shop2,
        receiverName: 'Võ Thị Thu Thủy',
        receiverPhone: '0937000006',
        deliveryAddress: '310 Cộng Hòa, P.13, Tân Bình, TP.HCM',
        lat: 10.802,
        lng: 106.645,
        zoneId: IDS.zoneTanBinh,
        itemName: 'Tinh chất dưỡng tóc Argan Oil',
        weightKg: 2.4,
        codAmount: 480000,
        deliveryFee: 24000,
        feePayer: FeePayer.SENDER,
      },
      {
        code: 'SE-LM-NEW-07',
        shop: null, // Internal ADMIN order
        receiverName: 'Huỳnh Quốc Dũng',
        receiverPhone: '0937000007',
        deliveryAddress: '66 Út Tịch, P.4, Tân Bình, TP.HCM',
        lat: 10.795,
        lng: 106.659,
        zoneId: IDS.zoneTanBinh,
        itemName: 'Linh kiện máy in văn phòng',
        weightKg: 9.0,
        codAmount: 850000,
        deliveryFee: 34000,
        feePayer: FeePayer.RECEIVER,
      },
      {
        code: 'SE-LM-NEW-08',
        shop: SHOPS.shop3,
        receiverName: 'Mai Anh Tuấn',
        receiverPhone: '0937000008',
        deliveryAddress: '105 Bạch Đằng, P.15, Bình Thạnh, TP.HCM',
        lat: 10.8025,
        lng: 106.706,
        zoneId: IDS.zoneBinhThanh,
        itemName: 'Máy xay sinh tố công suất lớn',
        weightKg: 11.5,
        codAmount: 1250000,
        deliveryFee: 42000,
        insuranceFee: 6250,
        declaredValue: 1250000,
        feePayer: FeePayer.SENDER,
      },
      {
        code: 'SE-LM-NEW-09',
        shop: SHOPS.shop3,
        receiverName: 'Kiều Thị Diễm My',
        receiverPhone: '0937000009',
        deliveryAddress: '280 Nơ Trang Long, P.12, Bình Thạnh, TP.HCM',
        lat: 10.815,
        lng: 106.704,
        zoneId: IDS.zoneBinhThanh,
        itemName: 'Bộ nồi inox 5 đáy xuất khẩu',
        weightKg: 14.0,
        codAmount: 1680000,
        deliveryFee: 48000,
        insuranceFee: 8400,
        declaredValue: 1680000,
        feePayer: FeePayer.RECEIVER,
      },
    ];

    for (const s of vrpNewSpecs) {
      addOrder({
        code: s.code,
        shop: s.shop,
        source: s.shop ? OrderSource.ONLINE : OrderSource.ADMIN,
        status: OrderStatus.NEW,
        pickupMethod: s.shop ? PickupMethod.DOOR_PICKUP : PickupMethod.DROP_OFF_AT_HUB,
        pickupDepotId: IDS.hubGoVap,
        depotId: IDS.hubGoVap,
        dispatcherId: IDS.dispatcher,
        setZoneIdOnOrder: true,
        pickedUpAt: s.shop ? hoursAgo(5) : null,
        hubArrivedAt: hoursAgo(3),
        receiverName: s.receiverName,
        receiverPhone: s.receiverPhone,
        deliveryAddress: s.deliveryAddress,
        deliveryLat: s.lat,
        deliveryLng: s.lng,
        expectedDeliveryZoneId: s.zoneId,
        itemName: s.itemName,
        weightKg: s.weightKg,
        codAmount: s.codAmount,
        deliveryFee: s.deliveryFee,
        insuranceFee: s.insuranceFee ?? 0,
        declaredValue: s.declaredValue ?? s.codAmount,
        feePayer: s.feePayer,
        createdAt: hoursAgo(8),
        history: s.shop
          ? [
              { status: OrderStatus.CREATED, note: `${s.shop.fullName} tạo đơn online`, at: hoursAgo(8) },
              { status: OrderStatus.CONFIRMED, note: 'Điều phối duyệt đơn', at: hoursAgo(7) },
              { status: OrderStatus.PICKED_UP, note: 'Đã lấy hàng từ Shop', at: hoursAgo(5) },
              { status: OrderStatus.AT_HUB, note: 'Đã nhập kho Hub 01 - Gò Vấp', at: hoursAgo(3) },
              { status: OrderStatus.NEW, note: 'Phân loại xong — sẵn sàng chạy VRP giao hàng chặng cuối', at: hoursAgo(2) },
            ]
          : [
              { status: OrderStatus.NEW, note: 'Tạo đơn nội bộ tại Hub 01 - Gò Vấp, sẵn sàng phân tuyến VRP', at: hoursAgo(4) },
            ],
      });
    }

    // ══════════════════════════════════════════════════════════════════════════
    // NHÓM 5: CHẶNG 4 – TUYẾN ĐANG GIAO (driver5 BUSY), FAILED, RETURNING, RETURNED
    // ══════════════════════════════════════════════════════════════════════════

    const ordRun1 = addOrder({
      code: 'SE-LM-RUN-01',
      shop: SHOPS.shop1,
      status: OrderStatus.DELIVERED,
      pickupDepotId: IDS.hubGoVap,
      depotId: IDS.hubGoVap,
      driverId: IDS.driver5,
      dispatcherId: IDS.dispatcher,
      setZoneIdOnOrder: true,
      codSettlementStatus: CodSettlementStatus.COLLECTED_BY_DRIVER,
      receiverName: 'Nguyễn Thị Kim Anh',
      receiverPhone: '0938000001',
      deliveryAddress: '102 Lê Lợi, P.4, Gò Vấp, TP.HCM',
      deliveryLat: 10.826,
      deliveryLng: 106.6815,
      expectedDeliveryZoneId: IDS.zoneGoVap,
      itemName: 'Áo cardigan len mỏng',
      weightKg: 1.5,
      codAmount: 320000,
      deliveryFee: 20000,
      feePayer: FeePayer.SENDER,
      pickedUpAt: hoursAgo(8),
      hubArrivedAt: hoursAgo(6),
      createdAt: hoursAgo(10),
      history: [
        { status: OrderStatus.CREATED, note: 'Shop 1 tạo đơn online', at: hoursAgo(10) },
        { status: OrderStatus.AT_HUB, note: 'Nhập kho Hub 01 - Gò Vấp', at: hoursAgo(6) },
        { status: OrderStatus.NEW, note: 'Phân loại sẵn sàng giao', at: hoursAgo(4) },
        { status: OrderStatus.ASSIGNED, note: 'Phân tuyến giao cho tài xế Võ Minh Tuấn (59G2-50505)', at: hoursAgo(2.5) },
        { status: OrderStatus.IN_TRANSIT, note: 'Tài xế bắt đầu xuất phát giao hàng', at: hoursAgo(2) },
        { status: OrderStatus.DELIVERED, note: 'Giao hàng thành công — tài xế đã thu COD 320.000đ', at: minsAgo(45) },
      ],
    });

    const ordRun2 = addOrder({
      code: 'SE-LM-RUN-02',
      shop: SHOPS.shop2,
      status: OrderStatus.IN_TRANSIT,
      pickupDepotId: IDS.hubGoVap,
      depotId: IDS.hubGoVap,
      driverId: IDS.driver5,
      dispatcherId: IDS.dispatcher,
      setZoneIdOnOrder: true,
      receiverName: 'Lâm Hoàng Anh',
      receiverPhone: '0938000002',
      deliveryAddress: '234 Nguyễn Văn Lượng, P.17, Gò Vấp, TP.HCM',
      deliveryLat: 10.837,
      deliveryLng: 106.674,
      expectedDeliveryZoneId: IDS.zoneGoVap,
      itemName: 'Bộ trang điểm cá nhân 8 món',
      weightKg: 1.8,
      codAmount: 480000,
      deliveryFee: 22000,
      feePayer: FeePayer.RECEIVER,
      pickedUpAt: hoursAgo(8),
      hubArrivedAt: hoursAgo(6),
      createdAt: hoursAgo(10),
      history: [
        { status: OrderStatus.CREATED, note: 'Shop 2 tạo đơn online', at: hoursAgo(10) },
        { status: OrderStatus.AT_HUB, note: 'Nhập kho Hub 01 - Gò Vấp', at: hoursAgo(6) },
        { status: OrderStatus.NEW, note: 'Phân loại sẵn sàng giao', at: hoursAgo(4) },
        { status: OrderStatus.ASSIGNED, note: 'Phân tuyến giao cho tài xế Võ Minh Tuấn', at: hoursAgo(2.5) },
        { status: OrderStatus.IN_TRANSIT, note: 'Tài xế đang đứng trước địa chỉ người nhận', at: minsAgo(15) },
      ],
    });

    const ordRun3 = addOrder({
      code: 'SE-LM-RUN-03',
      shop: SHOPS.shop4,
      status: OrderStatus.ASSIGNED,
      pickupDepotId: IDS.hubGoVap,
      depotId: IDS.hubGoVap,
      driverId: IDS.driver5,
      dispatcherId: IDS.dispatcher,
      setZoneIdOnOrder: true,
      receiverName: 'Quách Tấn Tài',
      receiverPhone: '0938000003',
      deliveryAddress: '89 Phan Huy Ích, P.12, Gò Vấp, TP.HCM',
      deliveryLat: 10.8365,
      deliveryLng: 106.6525,
      expectedDeliveryZoneId: IDS.zoneGoVap,
      itemName: 'Chuột không dây công thái học',
      weightKg: 0.9,
      codAmount: 250000,
      deliveryFee: 20000,
      feePayer: FeePayer.SENDER,
      pickedUpAt: hoursAgo(8),
      hubArrivedAt: hoursAgo(6),
      createdAt: hoursAgo(10),
      history: [
        { status: OrderStatus.CREATED, note: 'Shop 4 tạo đơn online', at: hoursAgo(10) },
        { status: OrderStatus.AT_HUB, note: 'Nhập kho Hub 01 - Gò Vấp', at: hoursAgo(6) },
        { status: OrderStatus.NEW, note: 'Phân loại sẵn sàng giao', at: hoursAgo(4) },
        { status: OrderStatus.ASSIGNED, note: 'Đã xếp điểm dừng #3 trên tuyến tài xế Võ Minh Tuấn', at: hoursAgo(2.5) },
      ],
    });

    // 2 đơn FAILED (sẵn sàng bấm "Bắt đầu hoàn hàng" FAILED -> RETURNING)
    const ordFail1 = addOrder({
      code: 'SE-RT-FLD-01',
      shop: SHOPS.shop1,
      status: OrderStatus.FAILED,
      pickupDepotId: IDS.hubGoVap,
      depotId: IDS.hubGoVap,
      driverId: IDS.driver1,
      dispatcherId: IDS.dispatcher,
      setZoneIdOnOrder: true,
      codSettlementStatus: CodSettlementStatus.NONE,
      receiverName: 'Đặng Văn Kiên',
      receiverPhone: '0939000001',
      deliveryAddress: '390 Thống Nhất, P.16, Gò Vấp, TP.HCM',
      deliveryLat: 10.8425,
      deliveryLng: 106.6635,
      expectedDeliveryZoneId: IDS.zoneGoVap,
      itemName: 'Áo sơ mi linen nam tay dài',
      weightKg: 1.4,
      codAmount: 380000,
      deliveryFee: 22000,
      feePayer: FeePayer.SENDER,
      notes: 'Giao thất bại: Khách hẹn giao lại 3 lần không nghe máy',
      createdAt: hoursAgo(30),
      history: [
        { status: OrderStatus.CREATED, note: 'Shop 1 tạo đơn online', at: hoursAgo(30) },
        { status: OrderStatus.AT_HUB, note: 'Nhập kho Hub 01', at: hoursAgo(26) },
        { status: OrderStatus.NEW, note: 'Phân loại vào VRP', at: hoursAgo(24) },
        { status: OrderStatus.IN_TRANSIT, note: 'Tài xế đang đi giao hàng', at: hoursAgo(18) },
        { status: OrderStatus.FAILED, note: 'Giao thất bại: Khách hẹn giao lại 3 lần không nghe máy', at: hoursAgo(14) },
      ],
    });

    const ordFail2 = addOrder({
      code: 'SE-RT-FLD-02',
      shop: SHOPS.shop2,
      status: OrderStatus.FAILED,
      pickupDepotId: IDS.hubGoVap,
      depotId: IDS.hubGoVap,
      driverId: IDS.driver2,
      dispatcherId: IDS.dispatcher,
      setZoneIdOnOrder: true,
      codSettlementStatus: CodSettlementStatus.NONE,
      receiverName: 'Trần Mỹ Dung',
      receiverPhone: '0939000002',
      deliveryAddress: '175 Nguyễn Văn Công, P.3, Gò Vấp, TP.HCM',
      deliveryLat: 10.8225,
      deliveryLng: 106.676,
      expectedDeliveryZoneId: IDS.zoneGoVap,
      itemName: 'Bộ sữa rửa mặt tạo bọt',
      weightKg: 1.1,
      codAmount: 290000,
      deliveryFee: 20000,
      feePayer: FeePayer.RECEIVER,
      notes: 'Giao thất bại: Người nhận từ chối nhận hàng do đổi ý',
      createdAt: hoursAgo(28),
      history: [
        { status: OrderStatus.CREATED, note: 'Shop 2 tạo đơn online', at: hoursAgo(28) },
        { status: OrderStatus.AT_HUB, note: 'Nhập kho Hub 01', at: hoursAgo(25) },
        { status: OrderStatus.NEW, note: 'Phân loại vào VRP', at: hoursAgo(23) },
        { status: OrderStatus.IN_TRANSIT, note: 'Tài xế đang đi giao hàng', at: hoursAgo(17) },
        { status: OrderStatus.FAILED, note: 'Giao thất bại: Người nhận từ chối nhận hàng do đổi ý', at: hoursAgo(12) },
      ],
    });

    // 1 đơn RETURNING (test nút "Xác nhận đã hoàn về Shop" RETURNING -> RETURNED)
    addOrder({
      code: 'SE-RT-ING-01',
      shop: SHOPS.shop3,
      status: OrderStatus.RETURNING,
      pickupDepotId: IDS.hubBinhThanh,
      depotId: IDS.hubBinhThanh,
      driverId: IDS.driver7,
      dispatcherId: IDS.dispatcher,
      setZoneIdOnOrder: true,
      codSettlementStatus: CodSettlementStatus.NONE,
      returnReason: 'Giao thất bại 3 lần liên tiếp — tài xế đang chuyển hoàn về kho Shop 3 Bình Thạnh',
      receiverName: 'Lê Thanh Bình',
      receiverPhone: '0939000003',
      deliveryAddress: '330 Phan Văn Trị, P.11, Bình Thạnh, TP.HCM',
      deliveryLat: 10.8185,
      deliveryLng: 106.699,
      expectedDeliveryZoneId: IDS.zoneBinhThanh,
      itemName: 'Ấm siêu tốc thủy tinh 1.8L',
      weightKg: 3.0,
      codAmount: 460000,
      deliveryFee: 26000,
      feePayer: FeePayer.SENDER,
      createdAt: hoursAgo(36),
      history: [
        { status: OrderStatus.CREATED, note: 'Shop 3 tạo đơn online', at: hoursAgo(36) },
        { status: OrderStatus.AT_HUB, note: 'Nhập kho Hub 02 - Bình Thạnh', at: hoursAgo(30) },
        { status: OrderStatus.NEW, note: 'Phân loại vào VRP', at: hoursAgo(28) },
        { status: OrderStatus.FAILED, note: 'Giao thất bại 3 lần — sai địa chỉ chi tiết', at: hoursAgo(20) },
        { status: OrderStatus.RETURNING, note: 'Bắt đầu hoàn hàng về Shop 3 Bình Thạnh', at: hoursAgo(6) },
      ],
    });

    // 2 đơn RETURNED (codSettlementStatus = RETURN_FEE_PENDING -> test tự động khấu trừ 50% phí hoàn khi tạo phiếu chi COD!)
    addOrder({
      code: 'SE-RT-DON-01',
      shop: SHOPS.shop1,
      status: OrderStatus.RETURNED,
      pickupDepotId: IDS.hubGoVap,
      depotId: IDS.hubGoVap,
      driverId: IDS.driver1,
      dispatcherId: IDS.dispatcher,
      setZoneIdOnOrder: true,
      codSettlementStatus: CodSettlementStatus.RETURN_FEE_PENDING,
      returnReason: 'Khách bom hàng không nhận — đã hoàn kiện nguyên vẹn về Shop 1',
      receiverName: 'Phùng Văn Hậu',
      receiverPhone: '0939000004',
      deliveryAddress: '88 Lê Quang Định, P.1, Gò Vấp, TP.HCM',
      deliveryLat: 10.8225,
      deliveryLng: 106.6885,
      expectedDeliveryZoneId: IDS.zoneGoVap,
      itemName: 'Áo sơ mi họa tiết vintage',
      weightKg: 1.2,
      codAmount: 350000,
      deliveryFee: 24000, // 50% return fee = 12,000đ
      feePayer: FeePayer.SENDER,
      createdAt: hoursAgo(50),
      history: [
        { status: OrderStatus.CREATED, note: 'Shop 1 tạo đơn online', at: hoursAgo(50) },
        { status: OrderStatus.AT_HUB, note: 'Nhập kho Hub 01', at: hoursAgo(45) },
        { status: OrderStatus.FAILED, note: 'Khách không nhận hàng', at: hoursAgo(34) },
        { status: OrderStatus.RETURNING, note: 'Đang chuyển hoàn về Shop 1', at: hoursAgo(28) },
        { status: OrderStatus.RETURNED, note: 'Đã hoàn trả hàng về Shop 1 — chờ cấn trừ phí hoàn 12.000đ (50% cước)', at: hoursAgo(18) },
      ],
    });

    addOrder({
      code: 'SE-RT-DON-02',
      shop: SHOPS.shop3,
      status: OrderStatus.RETURNED,
      pickupDepotId: IDS.hubBinhThanh,
      depotId: IDS.hubBinhThanh,
      driverId: IDS.driver7,
      dispatcherId: IDS.dispatcher,
      setZoneIdOnOrder: true,
      codSettlementStatus: CodSettlementStatus.RETURN_FEE_PENDING,
      returnReason: 'Người nhận đi công tác xa — đã hoàn trả nguyên vẹn về Kho Gia Dụng Bình Thạnh',
      receiverName: 'Trịnh Công Minh',
      receiverPhone: '0939000005',
      deliveryAddress: '215 Nguyễn Xí, P.13, Bình Thạnh, TP.HCM',
      deliveryLat: 10.8165,
      deliveryLng: 106.7095,
      expectedDeliveryZoneId: IDS.zoneBinhThanh,
      itemName: 'Bộ dao bếp thép không gỉ 6 món',
      weightKg: 3.4,
      codAmount: 650000,
      deliveryFee: 32000, // 50% return fee = 16,000đ
      feePayer: FeePayer.SENDER,
      createdAt: hoursAgo(52),
      history: [
        { status: OrderStatus.CREATED, note: 'Shop 3 tạo đơn online', at: hoursAgo(52) },
        { status: OrderStatus.AT_HUB, note: 'Nhập kho Hub 02', at: hoursAgo(46) },
        { status: OrderStatus.FAILED, note: 'Người nhận đi công tác không nhận được hàng', at: hoursAgo(35) },
        { status: OrderStatus.RETURNING, note: 'Đang chuyển hoàn về Shop 3', at: hoursAgo(26) },
        { status: OrderStatus.RETURNED, note: 'Đã hoàn hàng về Shop 3 — chờ cấn trừ phí hoàn 16.000đ (50% cước)', at: hoursAgo(16) },
      ],
    });

    // ══════════════════════════════════════════════════════════════════════════
    // NHÓM 6: TÀI CHÍNH COD, PHIẾU CHI, THIẾU COD (SHORTFALL) & CÔNG NỢ SHOP
    // ══════════════════════════════════════════════════════════════════════════

    // 6A. 3 đơn DELIVERED đã quyết toán PAID cho Shop 1 (Ca đối soát #1 - driver1, 2 ngày trước)
    const makeDeliveredReconciledOrder = (cfg: {
      code: string;
      shop: ShopProfile;
      driverId: string;
      hubId: string;
      receiverName: string;
      receiverPhone: string;
      deliveryAddress: string;
      lat: number;
      lng: number;
      zoneId: string;
      itemName: string;
      weightKg: number;
      codAmount: number;
      deliveryFee: number;
      feePayer: FeePayer;
      codSettlementStatus: CodSettlementStatus;
      deliveredHoursAgo: number;
    }): Order => {
      const alloc = computeFullReconciledAllocation({
        codAmount: cfg.codAmount,
        deliveryFee: cfg.deliveryFee,
        insuranceFee: 0,
        feePayer: cfg.feePayer,
        driverCollectAmount: computeDriverCollectAmount({
          codAmount: cfg.codAmount,
          deliveryFee: cfg.deliveryFee,
          insuranceFee: 0,
          feePayer: cfg.feePayer,
        }),
      });
      return addOrder({
        code: cfg.code,
        shop: cfg.shop,
        status: OrderStatus.DELIVERED,
        pickupDepotId: cfg.hubId,
        depotId: cfg.hubId,
        driverId: cfg.driverId,
        dispatcherId: IDS.dispatcher,
        setZoneIdOnOrder: true,
        codSettlementStatus: cfg.codSettlementStatus,
        settledShopCodAmount: alloc.settledShopCodAmount,
        platformFeeCollected: alloc.platformFeeCollected,
        receiverName: cfg.receiverName,
        receiverPhone: cfg.receiverPhone,
        deliveryAddress: cfg.deliveryAddress,
        deliveryLat: cfg.lat,
        deliveryLng: cfg.lng,
        expectedDeliveryZoneId: cfg.zoneId,
        itemName: cfg.itemName,
        weightKg: cfg.weightKg,
        codAmount: cfg.codAmount,
        deliveryFee: cfg.deliveryFee,
        feePayer: cfg.feePayer,
        pickedUpAt: hoursAgo(cfg.deliveredHoursAgo + 6),
        hubArrivedAt: hoursAgo(cfg.deliveredHoursAgo + 4),
        createdAt: hoursAgo(cfg.deliveredHoursAgo + 8),
        history: [
          { status: OrderStatus.CREATED, note: `${cfg.shop.fullName} tạo đơn online`, at: hoursAgo(cfg.deliveredHoursAgo + 8) },
          { status: OrderStatus.CONFIRMED, note: 'Điều phối xác nhận đơn', at: hoursAgo(cfg.deliveredHoursAgo + 7) },
          { status: OrderStatus.PICKED_UP, note: 'Đã lấy hàng từ Shop', at: hoursAgo(cfg.deliveredHoursAgo + 6) },
          { status: OrderStatus.AT_HUB, note: 'Nhập kho Hub', at: hoursAgo(cfg.deliveredHoursAgo + 4) },
          { status: OrderStatus.NEW, note: 'Phân loại sẵn sàng giao', at: hoursAgo(cfg.deliveredHoursAgo + 3) },
          { status: OrderStatus.ASSIGNED, note: 'Phân tuyến giao hàng', at: hoursAgo(cfg.deliveredHoursAgo + 2) },
          { status: OrderStatus.IN_TRANSIT, note: 'Tài xế đang giao hàng', at: hoursAgo(cfg.deliveredHoursAgo + 1) },
          { status: OrderStatus.DELIVERED, note: 'Giao hàng thành công và đã đối soát COD tại Hub', at: hoursAgo(cfg.deliveredHoursAgo) },
        ],
      });
    };

    const paidOrdersShop1 = [
      makeDeliveredReconciledOrder({
        code: 'SE-FN-PAID-01',
        shop: SHOPS.shop1,
        driverId: IDS.driver1,
        hubId: IDS.hubGoVap,
        receiverName: 'Nguyễn Thị Thảo Nguyên',
        receiverPhone: '0941000001',
        deliveryAddress: '245 Quang Trung, P.10, Gò Vấp, TP.HCM',
        lat: 10.834,
        lng: 106.667,
        zoneId: IDS.zoneGoVap,
        itemName: 'Váy dự tiệc lụa satin',
        weightKg: 1.5,
        codAmount: 500000,
        deliveryFee: 22000,
        feePayer: FeePayer.SENDER,
        codSettlementStatus: CodSettlementStatus.PAID_TO_SENDER,
        deliveredHoursAgo: 48,
      }),
      makeDeliveredReconciledOrder({
        code: 'SE-FN-PAID-02',
        shop: SHOPS.shop1,
        driverId: IDS.driver1,
        hubId: IDS.hubGoVap,
        receiverName: 'Trần Bảo Trân',
        receiverPhone: '0941000002',
        deliveryAddress: '112 Lê Văn Thọ, P.11, Gò Vấp, TP.HCM',
        lat: 10.842,
        lng: 106.6585,
        zoneId: IDS.zoneGoVap,
        itemName: 'Áo blazer nữ thanh lịch',
        weightKg: 1.8,
        codAmount: 350000,
        deliveryFee: 20000,
        feePayer: FeePayer.RECEIVER,
        codSettlementStatus: CodSettlementStatus.PAID_TO_SENDER,
        deliveredHoursAgo: 47,
      }),
      makeDeliveredReconciledOrder({
        code: 'SE-FN-PAID-03',
        shop: SHOPS.shop1,
        driverId: IDS.driver1,
        hubId: IDS.hubGoVap,
        receiverName: 'Lê Ngọc Anh',
        receiverPhone: '0941000003',
        deliveryAddress: '86 Nguyễn Oanh, P.7, Gò Vấp, TP.HCM',
        lat: 10.8315,
        lng: 106.6795,
        zoneId: IDS.zoneGoVap,
        itemName: 'Quần tây nữ ống suông',
        weightKg: 1.6,
        codAmount: 450000,
        deliveryFee: 25000,
        feePayer: FeePayer.SENDER,
        codSettlementStatus: CodSettlementStatus.PAID_TO_SENDER,
        deliveredHoursAgo: 46,
      }),
    ];

    // 6B. 2 đơn DELIVERED thuộc phiếu chi CONFIRMED cho Shop 2 (chờ Admin đánh dấu PAID)
    const confirmedPayoutOrdersShop2 = [
      makeDeliveredReconciledOrder({
        code: 'SE-FN-CONF-01',
        shop: SHOPS.shop2,
        driverId: IDS.driver2,
        hubId: IDS.hubGoVap,
        receiverName: 'Phạm Thị Ngọc Huyền',
        receiverPhone: '0942000001',
        deliveryAddress: '322 Phan Văn Trị, P.11, Gò Vấp, TP.HCM',
        lat: 10.8295,
        lng: 106.6835,
        zoneId: IDS.zoneGoVap,
        itemName: 'Bộ dưỡng trắng da ban đêm',
        weightKg: 1.3,
        codAmount: 600000,
        deliveryFee: 24000,
        feePayer: FeePayer.SENDER,
        codSettlementStatus: CodSettlementStatus.PAYOUT_PROCESSING,
        deliveredHoursAgo: 26,
      }),
      makeDeliveredReconciledOrder({
        code: 'SE-FN-CONF-02',
        shop: SHOPS.shop2,
        driverId: IDS.driver2,
        hubId: IDS.hubGoVap,
        receiverName: 'Ngô Minh Thư',
        receiverPhone: '0942000002',
        deliveryAddress: '70 Nguyễn Thái Sơn, P.3, Gò Vấp, TP.HCM',
        lat: 10.8235,
        lng: 106.6825,
        zoneId: IDS.zoneGoVap,
        itemName: 'Nước hoa nữ hương hoa nhài 50ml',
        weightKg: 0.9,
        codAmount: 400000,
        deliveryFee: 20000,
        feePayer: FeePayer.RECEIVER,
        codSettlementStatus: CodSettlementStatus.PAYOUT_PROCESSING,
        deliveredHoursAgo: 25,
      }),
    ];

    // 6C. 5 đơn DELIVERED trạng thái RECONCILED_AT_HUB (sẵn sàng bấm "+ Tạo phiếu chi COD" cho Shop 1, Shop 3 & Shop 4!)
    const readyPayoutOrders = [
      makeDeliveredReconciledOrder({
        code: 'SE-FN-RDY-01',
        shop: SHOPS.shop1,
        driverId: IDS.driver2,
        hubId: IDS.hubGoVap,
        receiverName: 'Bùi Thị Bích Ngọc',
        receiverPhone: '0943000001',
        deliveryAddress: '198 Thống Nhất, P.10, Gò Vấp, TP.HCM',
        lat: 10.838,
        lng: 106.6665,
        zoneId: IDS.zoneGoVap,
        itemName: 'Áo dài cách tân lụa tơ tằm',
        weightKg: 1.4,
        codAmount: 520000,
        deliveryFee: 22000,
        feePayer: FeePayer.SENDER,
        codSettlementStatus: CodSettlementStatus.RECONCILED_AT_HUB,
        deliveredHoursAgo: 22,
      }),
      makeDeliveredReconciledOrder({
        code: 'SE-FN-RDY-02',
        shop: SHOPS.shop1,
        driverId: IDS.driver2,
        hubId: IDS.hubGoVap,
        receiverName: 'Vũ Thị Khánh Linh',
        receiverPhone: '0943000002',
        deliveryAddress: '64 Phan Xích Long, P.1, Phú Nhuận, TP.HCM',
        lat: 10.8005,
        lng: 106.686,
        zoneId: IDS.zonePhuNhuan,
        itemName: 'Túi tote vải canvas thêu tay',
        weightKg: 1.1,
        codAmount: 380000,
        deliveryFee: 20000,
        feePayer: FeePayer.RECEIVER,
        codSettlementStatus: CodSettlementStatus.RECONCILED_AT_HUB,
        deliveredHoursAgo: 21,
      }),
      makeDeliveredReconciledOrder({
        code: 'SE-FN-RDY-03',
        shop: SHOPS.shop3,
        driverId: IDS.driver2,
        hubId: IDS.hubBinhThanh,
        receiverName: 'Trần Quốc Trung',
        receiverPhone: '0943000003',
        deliveryAddress: '122 Đinh Bộ Lĩnh, P.26, Bình Thạnh, TP.HCM',
        lat: 10.8115,
        lng: 106.7105,
        zoneId: IDS.zoneBinhThanh,
        itemName: 'Máy hút bụi cầm tay không dây',
        weightKg: 4.2,
        codAmount: 750000,
        deliveryFee: 28000,
        feePayer: FeePayer.SENDER,
        codSettlementStatus: CodSettlementStatus.RECONCILED_AT_HUB,
        deliveredHoursAgo: 20,
      }),
      makeDeliveredReconciledOrder({
        code: 'SE-FN-RDY-04',
        shop: SHOPS.shop3,
        driverId: IDS.driver2,
        hubId: IDS.hubBinhThanh,
        receiverName: 'Lý Thị Thanh Hương',
        receiverPhone: '0943000004',
        deliveryAddress: '88 Phan Chu Trinh, P.12, Bình Thạnh, TP.HCM',
        lat: 10.8048,
        lng: 106.701,
        zoneId: IDS.zoneBinhThanh,
        itemName: 'Bình giữ nhiệt inox 1.2L',
        weightKg: 1.9,
        codAmount: 420000,
        deliveryFee: 25000,
        feePayer: FeePayer.RECEIVER,
        codSettlementStatus: CodSettlementStatus.RECONCILED_AT_HUB,
        deliveredHoursAgo: 19,
      }),
      makeDeliveredReconciledOrder({
        code: 'SE-FN-RDY-05',
        shop: SHOPS.shop4,
        driverId: IDS.driver2,
        hubId: IDS.hubQuan1,
        receiverName: 'Hồ Minh Triết',
        receiverPhone: '0943000005',
        deliveryAddress: '52 Nam Kỳ Khởi Nghĩa, P. Nguyễn Thái Bình, Quận 1, TP.HCM',
        lat: 10.7715,
        lng: 106.701,
        zoneId: IDS.zoneQuan13,
        itemName: 'Cáp sạc Type-C 100W bọc dù',
        weightKg: 0.5,
        codAmount: 350000,
        deliveryFee: 22000,
        feePayer: FeePayer.SENDER,
        codSettlementStatus: CodSettlementStatus.RECONCILED_AT_HUB,
        deliveredHoursAgo: 18,
      }),
    ];

    // 6D. 2 đơn Shortfall (1 SHIFT_SHORTFALL + 1 POD_SHORTFALL) -> test /dashboard/finance/shortfalls
    const ordShiftShortfall = addOrder({
      code: 'SE-FN-SHF-01',
      shop: SHOPS.shop3,
      status: OrderStatus.DELIVERED,
      pickupDepotId: IDS.hubBinhThanh,
      depotId: IDS.hubBinhThanh,
      driverId: IDS.driver7,
      dispatcherId: IDS.dispatcher,
      setZoneIdOnOrder: true,
      codSettlementStatus: CodSettlementStatus.SHORTFALL_PENDING_REVIEW,
      shortfallAmount: 0, // SHIFT_SHORTFALL keeps orders.shortfall_amount = 0; discrepancy is in shifts table
      settledShopCodAmount: null,
      platformFeeCollected: null,
      receiverName: 'Nguyễn Hoàng Sơn',
      receiverPhone: '0944000001',
      deliveryAddress: '170 Xô Viết Nghệ Tĩnh, P.21, Bình Thạnh, TP.HCM',
      deliveryLat: 10.8012,
      deliveryLng: 106.712,
      expectedDeliveryZoneId: IDS.zoneBinhThanh,
      itemName: 'Lò nướng điện 35L đối lưu',
      weightKg: 9.2,
      codAmount: 600000,
      deliveryFee: 25000,
      feePayer: FeePayer.SENDER,
      pickedUpAt: hoursAgo(30),
      hubArrivedAt: hoursAgo(28),
      createdAt: hoursAgo(32),
      history: [
        { status: OrderStatus.CREATED, note: 'Shop 3 tạo đơn online', at: hoursAgo(32) },
        { status: OrderStatus.AT_HUB, note: 'Nhập kho Hub 02 - Bình Thạnh', at: hoursAgo(28) },
        { status: OrderStatus.DELIVERED, note: 'Tài xế Bùi Thanh Sơn thu đủ 600.000đ tại POD nhưng nộp thiếu 150.000đ khi chốt ca -> chờ Admin xử lý thiếu COD', at: hoursAgo(22) },
      ],
    });

    const ordPodShortfall = addOrder({
      code: 'SE-FN-SHF-02',
      shop: SHOPS.shop4,
      status: OrderStatus.DELIVERED,
      pickupDepotId: IDS.hubQuan1,
      depotId: IDS.hubQuan1,
      driverId: IDS.driver9,
      dispatcherId: IDS.dispatcher,
      setZoneIdOnOrder: true,
      codSettlementStatus: CodSettlementStatus.SHORTFALL_PENDING_REVIEW,
      shortfallAmount: 50000, // POD collected 250k / expected 300k
      settledShopCodAmount: null,
      platformFeeCollected: null,
      receiverName: 'Lê Văn Đạt',
      receiverPhone: '0944000002',
      deliveryAddress: '28 Hai Bà Trưng, P. Bến Nghé, Quận 1, TP.HCM',
      deliveryLat: 10.777,
      deliveryLng: 106.704,
      expectedDeliveryZoneId: IDS.zoneQuan13,
      itemName: 'Loa Bluetooth mini chống nước',
      weightKg: 1.0,
      codAmount: 300000,
      deliveryFee: 20000,
      feePayer: FeePayer.SENDER,
      pickedUpAt: hoursAgo(29),
      hubArrivedAt: hoursAgo(27),
      createdAt: hoursAgo(31),
      history: [
        { status: OrderStatus.CREATED, note: 'Shop 4 tạo đơn online', at: hoursAgo(31) },
        { status: OrderStatus.AT_HUB, note: 'Nhập kho Hub 03 - Quận 1', at: hoursAgo(27) },
        { status: OrderStatus.DELIVERED, note: 'Giao hàng thành công — tài xế chỉ thu được 250.000đ / 300.000đ tại POD (thiếu 50.000đ) -> chờ Admin đối soát', at: hoursAgo(21) },
      ],
    });

    // 6E. 2 đơn RETURNED lịch sử của Shop 4 -> sinh phiếu chi DEBT_CARRIED_FORWARD & công nợ dương 40,000đ trong shop_debt_ledgers
    const debtReturnOrdersShop4 = [
      addOrder({
        code: 'SE-FN-DBT-01',
        shop: SHOPS.shop4,
        status: OrderStatus.RETURNED,
        pickupDepotId: IDS.hubQuan1,
        depotId: IDS.hubQuan1,
        driverId: IDS.driver9,
        dispatcherId: IDS.dispatcher,
        setZoneIdOnOrder: true,
        codSettlementStatus: CodSettlementStatus.SETTLED_BY_OFFSET,
        returnReason: 'Người nhận đặt nhầm mẫu — hoàn hàng về Shop 4 Q1',
        receiverName: 'Phạm Hữu Nghĩa',
        receiverPhone: '0945000001',
        deliveryAddress: '110 Cách Mạng Tháng 8, P. Võ Thị Sáu, Quận 3, TP.HCM',
        deliveryLat: 10.7775,
        deliveryLng: 106.688,
        expectedDeliveryZoneId: IDS.zoneQuan13,
        itemName: 'Ốp lưng MagSafe iPhone 16 Pro',
        weightKg: 0.4,
        codAmount: 220000,
        deliveryFee: 40000, // 50% return fee = 20,000đ
        serviceType: ServiceType.EXPRESS,
        pricingRuleId: IDS.ruleExpIntra,
        feePayer: FeePayer.SENDER,
        createdAt: hoursAgo(120),
        history: [
          { status: OrderStatus.CREATED, note: 'Shop 4 tạo đơn hỏa tốc', at: hoursAgo(120) },
          { status: OrderStatus.FAILED, note: 'Người nhận từ chối nhận hàng', at: hoursAgo(105) },
          { status: OrderStatus.RETURNING, note: 'Đang chuyển hoàn về Shop 4', at: hoursAgo(100) },
          { status: OrderStatus.RETURNED, note: 'Đã hoàn hàng về Shop 4 — quyết toán phí hoàn 20.000đ vào kỳ nợ PO-20261201-DEBT04', at: hoursAgo(96) },
        ],
      }),
      addOrder({
        code: 'SE-FN-DBT-02',
        shop: SHOPS.shop4,
        status: OrderStatus.RETURNED,
        pickupDepotId: IDS.hubQuan1,
        depotId: IDS.hubQuan1,
        driverId: IDS.driver9,
        dispatcherId: IDS.dispatcher,
        setZoneIdOnOrder: true,
        codSettlementStatus: CodSettlementStatus.SETTLED_BY_OFFSET,
        returnReason: 'Không liên hệ được người nhận — hoàn hàng về Shop 4 Q1',
        receiverName: 'Nguyễn Minh Quân',
        receiverPhone: '0945000002',
        deliveryAddress: '78 Võ Văn Tần, P. Võ Thị Sáu, Quận 3, TP.HCM',
        deliveryLat: 10.7755,
        deliveryLng: 106.6915,
        expectedDeliveryZoneId: IDS.zoneQuan13,
        itemName: 'Hub chuyển đổi USB-C 7-in-1',
        weightKg: 0.6,
        codAmount: 480000,
        deliveryFee: 40000, // 50% return fee = 20,000đ
        serviceType: ServiceType.EXPRESS,
        pricingRuleId: IDS.ruleExpIntra,
        feePayer: FeePayer.SENDER,
        createdAt: hoursAgo(118),
        history: [
          { status: OrderStatus.CREATED, note: 'Shop 4 tạo đơn hỏa tốc', at: hoursAgo(118) },
          { status: OrderStatus.FAILED, note: 'Không liên hệ được người nhận', at: hoursAgo(103) },
          { status: OrderStatus.RETURNING, note: 'Đang chuyển hoàn về Shop 4', at: hoursAgo(99) },
          { status: OrderStatus.RETURNED, note: 'Đã hoàn hàng về Shop 4 — quyết toán phí hoàn 20.000đ vào kỳ nợ PO-20261201-DEBT04', at: hoursAgo(95) },
        ],
      }),
    ];

    // ══════════════════════════════════════════════════════════════════════════
    // NHÓM 6: ĐƠN TOÀN QUỐC & TRUNG CHUYỂN LIÊN KHO (8 ĐƠN + 2 CHUYẾN TRANSFER)
    // ══════════════════════════════════════════════════════════════════════════

    // 6A. 2 đơn AT_HUB tại Hub Gò Vấp có đích Hà Nội / Đà Nẵng (test phân loại -> READY_FOR_TRANSFER)
    addOrder({
      code: 'SE-NW-SRT-01',
      shop: SHOPS.shop1,
      status: OrderStatus.AT_HUB,
      pickupDepotId: IDS.hubGoVap,
      currentDepotId: IDS.hubGoVap,
      depotId: IDS.hubHaNoi,
      receiverName: 'Nguyễn Minh Đức',
      receiverPhone: '0981001001',
      deliveryAddress: '65 Trần Thái Tông, Quận Cầu Giấy, TP. Hà Nội',
      deliveryLat: 21.0324,
      deliveryLng: 105.7889,
      itemName: 'Áo khoác dạ dáng dài Hà Nội',
      weightKg: 1.8,
      codAmount: 780000,
      deliveryFee: 70000,
      serviceType: ServiceType.STANDARD,
      pricingRuleId: IDS.ruleStdInterRegion,
      feePayer: FeePayer.SENDER,
      hubArrivedAt: hoursAgo(3),
      createdAt: hoursAgo(8),
      history: [
        { status: OrderStatus.CREATED, note: 'Shop 1 tạo đơn liên miền TP.HCM → Hà Nội', at: hoursAgo(8) },
        { status: OrderStatus.CONFIRMED, note: 'Đã xác nhận đơn hàng', at: hoursAgo(7) },
        { status: OrderStatus.AT_HUB, note: 'Hàng đã nhập kho Hub 01 - Gò Vấp', at: hoursAgo(3) },
      ],
    });

    addOrder({
      code: 'SE-NW-SRT-02',
      shop: SHOPS.shop2,
      status: OrderStatus.AT_HUB,
      pickupDepotId: IDS.hubGoVap,
      currentDepotId: IDS.hubGoVap,
      depotId: IDS.hubDaNang,
      receiverName: 'Trần Thị Thu Thảo',
      receiverPhone: '0981001002',
      deliveryAddress: '124 Bạch Đằng, Quận Hải Châu, TP. Đà Nẵng',
      deliveryLat: 16.0678,
      deliveryLng: 108.2242,
      itemName: 'Bộ serum dưỡng ẩm mùa hè',
      weightKg: 1.2,
      codAmount: 540000,
      deliveryFee: 50000,
      serviceType: ServiceType.STANDARD,
      pricingRuleId: IDS.ruleStdInterRegion,
      feePayer: FeePayer.RECEIVER,
      hubArrivedAt: hoursAgo(2.5),
      createdAt: hoursAgo(7),
      history: [
        { status: OrderStatus.CREATED, note: 'Shop 2 tạo đơn liên miền TP.HCM → Đà Nẵng', at: hoursAgo(7) },
        { status: OrderStatus.CONFIRMED, note: 'Đã xác nhận đơn hàng', at: hoursAgo(6) },
        { status: OrderStatus.AT_HUB, note: 'Hàng đã nhập kho Hub 01 - Gò Vấp', at: hoursAgo(2.5) },
      ],
    });

    // 6B. 3 đơn READY_FOR_TRANSFER chưa xếp chuyến (2 đi Hà Nội, 1 đi Đà Nẵng) — test Tab 1 /transfers
    addOrder({
      code: 'SE-NW-RFT-01',
      shop: SHOPS.shop1,
      status: OrderStatus.READY_FOR_TRANSFER,
      pickupDepotId: IDS.hubGoVap,
      currentDepotId: IDS.hubGoVap,
      depotId: IDS.hubHaNoi,
      dispatcherId: IDS.dispatcher,
      receiverName: 'Lê Hoàng Bách',
      receiverPhone: '0981002001',
      deliveryAddress: '18 Hoàng Quốc Việt, Quận Cầu Giấy, TP. Hà Nội',
      deliveryLat: 21.0462,
      deliveryLng: 105.7924,
      itemName: 'Set vest công sở nam size L',
      weightKg: 2.5,
      codAmount: 1250000,
      deliveryFee: 78000,
      insuranceFee: 6000,
      declaredValue: 1250000,
      serviceType: ServiceType.STANDARD,
      pricingRuleId: IDS.ruleStdInterRegion,
      feePayer: FeePayer.SENDER,
      hubArrivedAt: hoursAgo(6),
      createdAt: hoursAgo(12),
      history: [
        { status: OrderStatus.CREATED, note: 'Shop 1 tạo đơn liên miền TP.HCM → Hà Nội', at: hoursAgo(12) },
        { status: OrderStatus.AT_HUB, note: 'Hàng đã nhập kho Hub 01 - Gò Vấp', at: hoursAgo(6) },
        {
          status: OrderStatus.READY_FOR_TRANSFER,
          note: 'Đã phân loại tại Hub 01 - Gò Vấp, chờ trung chuyển đến Hub Hà Nội - Cầu Giấy',
          at: hoursAgo(4),
        },
      ],
    });

    addOrder({
      code: 'SE-NW-RFT-02',
      shop: SHOPS.shop4,
      status: OrderStatus.READY_FOR_TRANSFER,
      pickupDepotId: IDS.hubGoVap,
      currentDepotId: IDS.hubGoVap,
      depotId: IDS.hubHaNoi,
      dispatcherId: IDS.dispatcher,
      receiverName: 'Phạm Khánh Linh',
      receiverPhone: '0981002002',
      deliveryAddress: '215 Nguyễn Trãi, Quận Thanh Xuân, TP. Hà Nội',
      deliveryLat: 20.9964,
      deliveryLng: 105.8091,
      itemName: 'Tai nghe chống ồn Bluetooth Pro',
      weightKg: 1.0,
      codAmount: 950000,
      deliveryFee: 109000,
      serviceType: ServiceType.EXPRESS,
      pricingRuleId: IDS.ruleExpInterRegion,
      feePayer: FeePayer.RECEIVER,
      hubArrivedAt: hoursAgo(5.5),
      createdAt: hoursAgo(11),
      history: [
        { status: OrderStatus.CREATED, note: 'Shop 4 tạo đơn hỏa tốc liên miền TP.HCM → Hà Nội', at: hoursAgo(11) },
        { status: OrderStatus.AT_HUB, note: 'Hàng đã nhập kho Hub 01 - Gò Vấp', at: hoursAgo(5.5) },
        {
          status: OrderStatus.READY_FOR_TRANSFER,
          note: 'Đã phân loại tại Hub 01 - Gò Vấp, chờ trung chuyển đến Hub Hà Nội - Cầu Giấy',
          at: hoursAgo(3.5),
        },
      ],
    });

    addOrder({
      code: 'SE-NW-RFT-03',
      shop: SHOPS.shop3,
      status: OrderStatus.READY_FOR_TRANSFER,
      pickupDepotId: IDS.hubGoVap,
      currentDepotId: IDS.hubGoVap,
      depotId: IDS.hubDaNang,
      dispatcherId: IDS.dispatcher,
      receiverName: 'Đỗ Quang Hải',
      receiverPhone: '0981002003',
      deliveryAddress: '52 Nguyễn Chí Thanh, Quận Hải Châu, TP. Đà Nẵng',
      deliveryLat: 16.0715,
      deliveryLng: 108.2219,
      itemName: 'Ấm siêu tốc giữ nhiệt 2L',
      weightKg: 3.0,
      codAmount: 420000,
      deliveryFee: 58000,
      serviceType: ServiceType.STANDARD,
      pricingRuleId: IDS.ruleStdInterRegion,
      feePayer: FeePayer.SENDER,
      hubArrivedAt: hoursAgo(5),
      createdAt: hoursAgo(10),
      history: [
        { status: OrderStatus.CREATED, note: 'Shop 3 tạo đơn liên miền TP.HCM → Đà Nẵng', at: hoursAgo(10) },
        { status: OrderStatus.AT_HUB, note: 'Hàng đã nhập kho Hub 01 - Gò Vấp', at: hoursAgo(5) },
        {
          status: OrderStatus.READY_FOR_TRANSFER,
          note: 'Đã phân loại tại Hub 01 - Gò Vấp, chờ trung chuyển đến Hub Đà Nẵng - Hải Châu',
          at: hoursAgo(3),
        },
      ],
    });

    // 6C. 2 đơn IN_TRANSFER nằm trên chuyến xe tải đang chạy TRF-20261207-HN01 (test Xác nhận nhập kho đích)
    const ordInTransfer1 = addOrder({
      code: 'SE-NW-ITR-01',
      shop: SHOPS.shop1,
      status: OrderStatus.IN_TRANSFER,
      pickupDepotId: IDS.hubGoVap,
      currentDepotId: IDS.hubGoVap,
      depotId: IDS.hubHaNoi,
      dispatcherId: IDS.dispatcher,
      receiverName: 'Vũ Thị Minh Nguyệt',
      receiverPhone: '0981003001',
      deliveryAddress: '45 Kim Mã, Quận Ba Đình, TP. Hà Nội',
      deliveryLat: 21.0315,
      deliveryLng: 105.8185,
      itemName: 'Đầm dự tiệc lụa cao cấp',
      weightKg: 1.5,
      codAmount: 1450000,
      deliveryFee: 70000,
      insuranceFee: 7000,
      declaredValue: 1450000,
      serviceType: ServiceType.STANDARD,
      pricingRuleId: IDS.ruleStdInterRegion,
      feePayer: FeePayer.SENDER,
      hubArrivedAt: hoursAgo(22),
      createdAt: hoursAgo(28),
      history: [
        { status: OrderStatus.CREATED, note: 'Shop 1 tạo đơn liên miền TP.HCM → Hà Nội', at: hoursAgo(28) },
        { status: OrderStatus.AT_HUB, note: 'Hàng đã nhập kho Hub 01 - Gò Vấp', at: hoursAgo(22) },
        {
          status: OrderStatus.READY_FOR_TRANSFER,
          note: 'Đã phân loại tại Hub 01 - Gò Vấp, chờ trung chuyển đến Hub Hà Nội - Cầu Giấy',
          at: hoursAgo(20),
        },
        {
          status: OrderStatus.IN_TRANSFER,
          note: 'Đang trung chuyển từ Hub 01 - Gò Vấp đến Hub Hà Nội - Cầu Giấy - Xe 51C-889.12 (TRF-20261207-HN01)',
          at: hoursAgo(16),
        },
      ],
    });

    const ordInTransfer2 = addOrder({
      code: 'SE-NW-ITR-02',
      shop: SHOPS.shop4,
      status: OrderStatus.IN_TRANSFER,
      pickupDepotId: IDS.hubGoVap,
      currentDepotId: IDS.hubGoVap,
      depotId: IDS.hubHaNoi,
      dispatcherId: IDS.dispatcher,
      receiverName: 'Hoàng Gia Bảo',
      receiverPhone: '0981003002',
      deliveryAddress: '89 Cầu Giấy, Quận Cầu Giấy, TP. Hà Nội',
      deliveryLat: 21.0318,
      deliveryLng: 105.7988,
      itemName: 'Bàn phím cơ không dây 87 phím',
      weightKg: 2.2,
      codAmount: 1890000,
      deliveryFee: 78000,
      insuranceFee: 9000,
      declaredValue: 1890000,
      serviceType: ServiceType.STANDARD,
      pricingRuleId: IDS.ruleStdInterRegion,
      feePayer: FeePayer.RECEIVER,
      hubArrivedAt: hoursAgo(21),
      createdAt: hoursAgo(27),
      history: [
        { status: OrderStatus.CREATED, note: 'Shop 4 tạo đơn liên miền TP.HCM → Hà Nội', at: hoursAgo(27) },
        { status: OrderStatus.AT_HUB, note: 'Hàng đã nhập kho Hub 01 - Gò Vấp', at: hoursAgo(21) },
        {
          status: OrderStatus.READY_FOR_TRANSFER,
          note: 'Đã phân loại tại Hub 01 - Gò Vấp, chờ trung chuyển đến Hub Hà Nội - Cầu Giấy',
          at: hoursAgo(19),
        },
        {
          status: OrderStatus.IN_TRANSFER,
          note: 'Đang trung chuyển từ Hub 01 - Gò Vấp đến Hub Hà Nội - Cầu Giấy - Xe 51C-889.12 (TRF-20261207-HN01)',
          at: hoursAgo(16),
        },
      ],
    });

    // 6D. 1 đơn đã trung chuyển đến Hub Hà Nội (ARRIVED -> AT_HUB -> NEW), sẵn sàng chạy VRP tại Hub Hà Nội
    const ordArrivedHn = addOrder({
      code: 'SE-NW-ARR-01',
      shop: SHOPS.shop1,
      status: OrderStatus.NEW,
      pickupDepotId: IDS.hubGoVap,
      currentDepotId: IDS.hubHaNoi,
      depotId: IDS.hubHaNoi,
      dispatcherId: IDS.dispatcher,
      receiverName: 'Bùi Phương Thảo',
      receiverPhone: '0981004001',
      deliveryAddress: '102 Xuân Thủy, Quận Cầu Giấy, TP. Hà Nội',
      deliveryLat: 21.0365,
      deliveryLng: 105.7845,
      itemName: 'Áo len cashmere cao cấp',
      weightKg: 1.3,
      codAmount: 650000,
      deliveryFee: 70000,
      serviceType: ServiceType.STANDARD,
      pricingRuleId: IDS.ruleStdInterRegion,
      feePayer: FeePayer.SENDER,
      hubArrivedAt: hoursAgo(4),
      createdAt: hoursAgo(48),
      history: [
        { status: OrderStatus.CREATED, note: 'Shop 1 tạo đơn liên miền TP.HCM → Hà Nội', at: hoursAgo(48) },
        { status: OrderStatus.AT_HUB, note: 'Hàng đã nhập kho Hub 01 - Gò Vấp', at: hoursAgo(42) },
        {
          status: OrderStatus.READY_FOR_TRANSFER,
          note: 'Đã phân loại tại Hub 01 - Gò Vấp, chờ trung chuyển đến Hub Hà Nội - Cầu Giấy',
          at: hoursAgo(40),
        },
        {
          status: OrderStatus.IN_TRANSFER,
          note: 'Đang trung chuyển từ Hub 01 - Gò Vấp đến Hub Hà Nội - Cầu Giấy - Xe 29C-778.99 (TRF-20261206-HN00)',
          at: hoursAgo(36),
        },
        {
          status: OrderStatus.AT_HUB,
          note: 'Đã đến Hub Hà Nội - Cầu Giấy (nhập kho đích từ chuyến TRF-20261206-HN00)',
          at: hoursAgo(4),
        },
        {
          status: OrderStatus.NEW,
          note: 'Đã phân loại tại Hub Hà Nội - Cầu Giấy — sẵn sàng tối ưu tuyến giao hàng (VRP)',
          at: hoursAgo(3),
        },
      ],
    });

    // Save all Orders, Histories, and PickupTasks
    await orderRepo.save(allOrdersToSave);
    await historyRepo.save(allHistoriesToSave);
    await pickupRepo.save(allPickupsToSave);

    // Save 2 demo Hub Transfers (1 IN_TRANSIT + 1 ARRIVED)
    const trfInTransit = transferRepo.create({
      id: uuidv4(),
      code: 'TRF-20261207-HN01',
      fromDepotId: IDS.hubGoVap,
      toDepotId: IDS.hubHaNoi,
      direction: HubTransferDirection.FORWARD,
      vehiclePlate: '51C-889.12',
      driverName: 'Lê Minh Trường',
      driverPhone: '0909888112',
      status: HubTransferStatus.IN_TRANSIT,
      note: 'Chuyến xe tải tuyến Bắc - Nam (TP.HCM → Hà Nội), niêm phong chì #BN-2026',
      departedAt: hoursAgo(16),
      arrivedAt: null,
      createdBy: IDS.dispatcher,
      createdAt: hoursAgo(18),
      updatedAt: hoursAgo(16),
    });

    const trfArrived = transferRepo.create({
      id: uuidv4(),
      code: 'TRF-20261206-HN00',
      fromDepotId: IDS.hubGoVap,
      toDepotId: IDS.hubHaNoi,
      direction: HubTransferDirection.FORWARD,
      vehiclePlate: '29C-778.99',
      driverName: 'Nguyễn Hữu Thắng',
      driverPhone: '0909777223',
      status: HubTransferStatus.ARRIVED,
      note: 'Chuyến đêm Bắc - Nam đã cập bến đầy đủ kiện tại Hub Hà Nội',
      departedAt: hoursAgo(36),
      arrivedAt: hoursAgo(4),
      createdBy: IDS.dispatcher,
      createdAt: hoursAgo(38),
      updatedAt: hoursAgo(4),
    });

    await transferRepo.save([trfInTransit, trfArrived]);
    await transferItemRepo.save([
      transferItemRepo.create({
        id: uuidv4(),
        transferId: trfInTransit.id,
        orderId: ordInTransfer1.id,
        activeOrderId: ordInTransfer1.id,
        createdAt: hoursAgo(18),
      }),
      transferItemRepo.create({
        id: uuidv4(),
        transferId: trfInTransit.id,
        orderId: ordInTransfer2.id,
        activeOrderId: ordInTransfer2.id,
        createdAt: hoursAgo(18),
      }),
      transferItemRepo.create({
        id: uuidv4(),
        transferId: trfArrived.id,
        orderId: ordArrivedHn.id,
        activeOrderId: null, // ARRIVED -> cleared active_order_id
        createdAt: hoursAgo(38),
      }),
    ]);

    // ── 3. Save Routes, Stops, PODs, Closed Shifts ────────────────────────────

    // 3A. Active IN_PROGRESS Route for driver5 (BUSY)
    const activeRoute = routeRepo.create({
      id: uuidv4(),
      depotId: IDS.hubGoVap,
      driverId: IDS.driver5,
      shiftId: openShiftByDriver.get(IDS.driver5)!.id,
      dispatcherId: IDS.dispatcher,
      routeDate: todayIsoDate(),
      totalDistanceKm: 9.4,
      totalEstimatedTimeMin: 48,
      status: 'IN_PROGRESS',
      polyline: JSON.stringify([
        [10.8326, 106.6675],
        [10.826, 106.6815],
        [10.837, 106.674],
        [10.8365, 106.6525],
        [10.8326, 106.6675],
      ]),
      startTime: hoursAgo(2),
      endTime: null,
    });
    await routeRepo.save(activeRoute);

    const stopRun1 = stopRepo.create({
      id: uuidv4(),
      routeId: activeRoute.id,
      orderId: ordRun1.id,
      sequenceNo: 1,
      arrivedAt: minsAgo(50),
      status: 'COMPLETED',
    });
    const stopRun2 = stopRepo.create({
      id: uuidv4(),
      routeId: activeRoute.id,
      orderId: ordRun2.id,
      sequenceNo: 2,
      arrivedAt: minsAgo(15),
      status: 'ARRIVED',
    });
    const stopRun3 = stopRepo.create({
      id: uuidv4(),
      routeId: activeRoute.id,
      orderId: ordRun3.id,
      sequenceNo: 3,
      arrivedAt: null,
      status: 'PENDING',
    });
    await stopRepo.save([stopRun1, stopRun2, stopRun3]);

    await podRepo.save(
      podRepo.create({
        id: uuidv4(),
        stopId: stopRun1.id,
        photoUrl: null,
        codCollected: Number(ordRun1.driverCollectAmount),
        failureReason: null,
        rescheduledDate: null,
        confirmedAt: minsAgo(45),
      }),
    );

    // 3B. Closed Reconciled Shift #1 (driver1, 2 days ago — Shop 1 paidOrders + 1 failed order)
    const shift1CodTotal = roundMoney(
      paidOrdersShop1.reduce((s, o) => s + Number(o.driverCollectAmount), 0),
    );
    const closedShift1 = shiftRepo.create({
      id: uuidv4(),
      driverId: IDS.driver1,
      startTime: hoursAgo(54),
      endTime: hoursAgo(45),
      status: ShiftStatus.CLOSED,
      startingCashCod: 300000,
      currentLatitude: 10.8326,
      currentLongitude: 106.6675,
      codCollected: shift1CodTotal,
      codSubmitted: shift1CodTotal, // 100% matched
      reconciledBy: IDS.admin,
      reconciledAt: hoursAgo(44),
    });
    await shiftRepo.save(closedShift1);

    const routeShift1 = routeRepo.create({
      id: uuidv4(),
      depotId: IDS.hubGoVap,
      driverId: IDS.driver1,
      shiftId: closedShift1.id,
      dispatcherId: IDS.dispatcher,
      routeDate: daysAgoIsoDate(2),
      totalDistanceKm: 14.2,
      totalEstimatedTimeMin: 68,
      status: 'COMPLETED',
      startTime: hoursAgo(52),
      endTime: hoursAgo(45.5),
    });
    await routeRepo.save(routeShift1);

    for (let i = 0; i < paidOrdersShop1.length; i++) {
      const ord = paidOrdersShop1[i];
      const st = stopRepo.create({
        id: uuidv4(),
        routeId: routeShift1.id,
        orderId: ord.id,
        sequenceNo: i + 1,
        arrivedAt: hoursAgo(48 - i),
        status: 'COMPLETED',
      });
      await stopRepo.save(st);
      await podRepo.save(
        podRepo.create({
          id: uuidv4(),
          stopId: st.id,
          photoUrl: null,
          codCollected: Number(ord.driverCollectAmount),
          failureReason: null,
          confirmedAt: hoursAgo(48 - i),
        }),
      );
    }

    // Add FAILED stop for ordFail1 in a historical completed route
    const stopFail1 = stopRepo.create({
      id: uuidv4(),
      routeId: routeShift1.id,
      orderId: ordFail1.id,
      sequenceNo: paidOrdersShop1.length + 1,
      arrivedAt: hoursAgo(14.5),
      status: 'FAILED',
    });
    await stopRepo.save(stopFail1);
    await podRepo.save(
      podRepo.create({
        id: uuidv4(),
        stopId: stopFail1.id,
        photoUrl: null,
        codCollected: 0,
        failureReason: 'Khách hẹn giao lại 3 lần không nghe máy',
        confirmedAt: hoursAgo(14),
      }),
    );

    // 3C. Closed Reconciled Shift #2 (driver2, yesterday — Shop 2 confirmedPayout + 5 readyPayout + 1 failed order)
    const shift2DeliveredOrders = [...confirmedPayoutOrdersShop2, ...readyPayoutOrders];
    const shift2CodTotal = roundMoney(
      shift2DeliveredOrders.reduce((s, o) => s + Number(o.driverCollectAmount), 0),
    );
    const closedShift2 = shiftRepo.create({
      id: uuidv4(),
      driverId: IDS.driver2,
      startTime: hoursAgo(30),
      endTime: hoursAgo(17),
      status: ShiftStatus.CLOSED,
      startingCashCod: 500000,
      currentLatitude: 10.8326,
      currentLongitude: 106.6675,
      codCollected: shift2CodTotal,
      codSubmitted: shift2CodTotal, // 100% matched
      reconciledBy: IDS.admin,
      reconciledAt: hoursAgo(16),
    });
    await shiftRepo.save(closedShift2);

    const routeShift2 = routeRepo.create({
      id: uuidv4(),
      depotId: IDS.hubGoVap,
      driverId: IDS.driver2,
      shiftId: closedShift2.id,
      dispatcherId: IDS.dispatcher,
      routeDate: daysAgoIsoDate(1),
      totalDistanceKm: 24.6,
      totalEstimatedTimeMin: 112,
      status: 'COMPLETED',
      startTime: hoursAgo(28),
      endTime: hoursAgo(17.5),
    });
    await routeRepo.save(routeShift2);

    for (let i = 0; i < shift2DeliveredOrders.length; i++) {
      const ord = shift2DeliveredOrders[i];
      const st = stopRepo.create({
        id: uuidv4(),
        routeId: routeShift2.id,
        orderId: ord.id,
        sequenceNo: i + 1,
        arrivedAt: hoursAgo(26 - i),
        status: 'COMPLETED',
      });
      await stopRepo.save(st);
      await podRepo.save(
        podRepo.create({
          id: uuidv4(),
          stopId: st.id,
          photoUrl: null,
          codCollected: Number(ord.driverCollectAmount),
          failureReason: null,
          confirmedAt: hoursAgo(26 - i),
        }),
      );
    }

    const stopFail2 = stopRepo.create({
      id: uuidv4(),
      routeId: routeShift2.id,
      orderId: ordFail2.id,
      sequenceNo: shift2DeliveredOrders.length + 1,
      arrivedAt: hoursAgo(12.5),
      status: 'FAILED',
    });
    await stopRepo.save(stopFail2);
    await podRepo.save(
      podRepo.create({
        id: uuidv4(),
        stopId: stopFail2.id,
        photoUrl: null,
        codCollected: 0,
        failureReason: 'Người nhận từ chối nhận hàng do đổi ý',
        confirmedAt: hoursAgo(12),
      }),
    );

    // 3D. Shortfall Shift #3a (SHIFT_SHORTFALL: driver7 collected 600k at POD, submitted only 450k -> thiếu 150k)
    const closedShiftShortfallA = shiftRepo.create({
      id: uuidv4(),
      driverId: IDS.driver7,
      startTime: hoursAgo(27),
      endTime: hoursAgo(20),
      status: ShiftStatus.CLOSED,
      startingCashCod: 200000,
      currentLatitude: 10.8018,
      currentLongitude: 106.7112,
      codCollected: 600000,
      codSubmitted: 450000, // 150,000 VND shift shortfall!
      reconciledBy: IDS.admin,
      reconciledAt: hoursAgo(19.5),
    });
    await shiftRepo.save(closedShiftShortfallA);

    const routeShortfallA = routeRepo.create({
      id: uuidv4(),
      depotId: IDS.hubBinhThanh,
      driverId: IDS.driver7,
      shiftId: closedShiftShortfallA.id,
      dispatcherId: IDS.dispatcher,
      routeDate: daysAgoIsoDate(1),
      totalDistanceKm: 6.8,
      totalEstimatedTimeMin: 34,
      status: 'COMPLETED',
      startTime: hoursAgo(25),
      endTime: hoursAgo(21),
    });
    await routeRepo.save(routeShortfallA);

    const stopShfA = stopRepo.create({
      id: uuidv4(),
      routeId: routeShortfallA.id,
      orderId: ordShiftShortfall.id,
      sequenceNo: 1,
      arrivedAt: hoursAgo(22.2),
      status: 'COMPLETED',
    });
    await stopRepo.save(stopShfA);
    await podRepo.save(
      podRepo.create({
        id: uuidv4(),
        stopId: stopShfA.id,
        photoUrl: null,
        codCollected: 600000, // Collected full 600k at POD
        failureReason: null,
        confirmedAt: hoursAgo(22),
      }),
    );

    // 3E. Shortfall Shift #3b (POD_SHORTFALL: driver9 collected 250k / 300k at POD, submitted 250k -> thiếu 50k tại POD)
    const closedShiftShortfallB = shiftRepo.create({
      id: uuidv4(),
      driverId: IDS.driver9,
      startTime: hoursAgo(26),
      endTime: hoursAgo(19),
      status: ShiftStatus.CLOSED,
      startingCashCod: 200000,
      currentLatitude: 10.7725,
      currentLongitude: 106.698,
      codCollected: 250000,
      codSubmitted: 250000, // Shift matched POD, shortfall happened at POD (50,000 VND)
      reconciledBy: IDS.admin,
      reconciledAt: hoursAgo(18.5),
    });
    await shiftRepo.save(closedShiftShortfallB);

    const routeShortfallB = routeRepo.create({
      id: uuidv4(),
      depotId: IDS.hubQuan1,
      driverId: IDS.driver9,
      shiftId: closedShiftShortfallB.id,
      dispatcherId: IDS.dispatcher,
      routeDate: daysAgoIsoDate(1),
      totalDistanceKm: 5.4,
      totalEstimatedTimeMin: 28,
      status: 'COMPLETED',
      startTime: hoursAgo(24),
      endTime: hoursAgo(20),
    });
    await routeRepo.save(routeShortfallB);

    const stopShfB = stopRepo.create({
      id: uuidv4(),
      routeId: routeShortfallB.id,
      orderId: ordPodShortfall.id,
      sequenceNo: 1,
      arrivedAt: hoursAgo(21.2),
      status: 'COMPLETED',
    });
    await stopRepo.save(stopShfB);
    await podRepo.save(
      podRepo.create({
        id: uuidv4(),
        stopId: stopShfB.id,
        photoUrl: null,
        codCollected: 250000, // Collected 50k short at POD
        failureReason: null,
        confirmedAt: hoursAgo(21),
      }),
    );

    // ── 4. COD Payouts & Shop Debt Ledger (strictly via cod-accounting.util.ts) ──

    // 4A. PAID Payout for Shop 1 (3 delivered orders)
    const paidItemsCalc = paidOrdersShop1.map((o) => ({
      order: o,
      calc: computePayoutItemAmounts(o),
    }));
    const paidSummary = computePayoutPeriodSummary(
      paidItemsCalc.map((x) => x.calc),
      0,
    );

    const payoutPaid = payoutRepo.create({
      id: uuidv4(),
      code: 'PO-20261204-DEMO01',
      customerId: SHOPS.shop1.id,
      activeCustomerId: null, // Terminal PAID state -> NULL per CHECK constraint
      status: CodPayoutStatus.PAID,
      totalOrders: paidSummary.totalOrders,
      totalCodCollected: paidSummary.totalCodCollected,
      totalShippingFee: paidSummary.totalShippingFee,
      totalReturnFee: paidSummary.totalReturnFee,
      grossPeriodNet: paidSummary.grossPeriodNet,
      previousDebtBroughtForward: paidSummary.previousDebtBroughtForward,
      debtDeductedAmount: paidSummary.debtDeductedAmount,
      newDebtCarriedForward: paidSummary.newDebtCarriedForward,
      netPayoutAmount: paidSummary.netPayoutAmount,
      bankName: SHOPS.shop1.bankName,
      bankAccountNo: SHOPS.shop1.bankAccountNo,
      bankAccountHolder: SHOPS.shop1.bankAccountHolder,
      paymentReference: 'VCB-FT263380001122',
      cancelledReason: null,
      createdBy: IDS.admin,
      confirmedBy: IDS.admin,
      confirmedAt: hoursAgo(42),
      paidAt: hoursAgo(40),
      createdAt: hoursAgo(43),
      updatedAt: hoursAgo(40),
    });
    await payoutRepo.save(payoutPaid);

    await payoutItemRepo.save(
      paidItemsCalc.map(({ order, calc }) =>
        payoutItemRepo.create({
          id: uuidv4(),
          payoutId: payoutPaid.id,
          orderId: order.id,
          activeOrderId: order.id,
          orderStatusSnapshot: calc.orderStatusSnapshot,
          codAmountSnapshot: calc.codAmountSnapshot,
          settledShopCodAmount: calc.settledShopCodAmount,
          shippingFeeDeducted: calc.shippingFeeDeducted,
          returnFeeDeducted: calc.returnFeeDeducted,
          netItemAmount: calc.netItemAmount,
          createdAt: hoursAgo(43),
        }),
      ),
    );

    // 4B. CONFIRMED Payout for Shop 2 (waiting for Admin to mark PAID on Web!)
    const confItemsCalc = confirmedPayoutOrdersShop2.map((o) => ({
      order: o,
      calc: computePayoutItemAmounts(o),
    }));
    const confSummary = computePayoutPeriodSummary(
      confItemsCalc.map((x) => x.calc),
      0,
    );

    const payoutConfirmed = payoutRepo.create({
      id: uuidv4(),
      code: 'PO-20261205-DEMO02',
      customerId: SHOPS.shop2.id,
      activeCustomerId: SHOPS.shop2.id, // Open CONFIRMED payout -> equals customerId per CHECK constraint
      status: CodPayoutStatus.CONFIRMED,
      totalOrders: confSummary.totalOrders,
      totalCodCollected: confSummary.totalCodCollected,
      totalShippingFee: confSummary.totalShippingFee,
      totalReturnFee: confSummary.totalReturnFee,
      grossPeriodNet: confSummary.grossPeriodNet,
      previousDebtBroughtForward: confSummary.previousDebtBroughtForward,
      debtDeductedAmount: confSummary.debtDeductedAmount,
      newDebtCarriedForward: confSummary.newDebtCarriedForward,
      netPayoutAmount: confSummary.netPayoutAmount,
      bankName: SHOPS.shop2.bankName,
      bankAccountNo: SHOPS.shop2.bankAccountNo,
      bankAccountHolder: SHOPS.shop2.bankAccountHolder,
      paymentReference: null,
      cancelledReason: null,
      createdBy: IDS.admin,
      confirmedBy: IDS.admin,
      confirmedAt: hoursAgo(12),
      paidAt: null,
      createdAt: hoursAgo(14),
      updatedAt: hoursAgo(12),
    });
    await payoutRepo.save(payoutConfirmed);

    await payoutItemRepo.save(
      confItemsCalc.map(({ order, calc }) =>
        payoutItemRepo.create({
          id: uuidv4(),
          payoutId: payoutConfirmed.id,
          orderId: order.id,
          activeOrderId: order.id,
          orderStatusSnapshot: calc.orderStatusSnapshot,
          codAmountSnapshot: calc.codAmountSnapshot,
          settledShopCodAmount: calc.settledShopCodAmount,
          shippingFeeDeducted: calc.shippingFeeDeducted,
          returnFeeDeducted: calc.returnFeeDeducted,
          netItemAmount: calc.netItemAmount,
          createdAt: hoursAgo(14),
        }),
      ),
    );

    // 4C. DEBT_CARRIED_FORWARD Payout + ShopDebtLedger entry (+40,000 VND) for Shop 4
    const debtItemsCalc = debtReturnOrdersShop4.map((o) => ({
      order: o,
      calc: computePayoutItemAmounts(o),
    }));
    const debtSummary = computePayoutPeriodSummary(
      debtItemsCalc.map((x) => x.calc),
      0,
    );

    const payoutDebtShop4 = payoutRepo.create({
      id: uuidv4(),
      code: 'PO-20261201-DEBT04',
      customerId: SHOPS.shop4.id,
      activeCustomerId: null, // Terminal DEBT_CARRIED_FORWARD -> NULL
      status: CodPayoutStatus.DEBT_CARRIED_FORWARD,
      totalOrders: debtSummary.totalOrders,
      totalCodCollected: debtSummary.totalCodCollected,
      totalShippingFee: debtSummary.totalShippingFee,
      totalReturnFee: debtSummary.totalReturnFee,
      grossPeriodNet: debtSummary.grossPeriodNet,
      previousDebtBroughtForward: debtSummary.previousDebtBroughtForward,
      debtDeductedAmount: debtSummary.debtDeductedAmount,
      newDebtCarriedForward: debtSummary.newDebtCarriedForward,
      netPayoutAmount: debtSummary.netPayoutAmount,
      bankName: SHOPS.shop4.bankName,
      bankAccountNo: SHOPS.shop4.bankAccountNo,
      bankAccountHolder: SHOPS.shop4.bankAccountHolder,
      paymentReference: null,
      cancelledReason: null,
      createdBy: IDS.admin,
      confirmedBy: IDS.admin,
      confirmedAt: hoursAgo(92),
      paidAt: hoursAgo(90),
      createdAt: hoursAgo(94),
      updatedAt: hoursAgo(90),
    });
    await payoutRepo.save(payoutDebtShop4);

    await payoutItemRepo.save(
      debtItemsCalc.map(({ order, calc }) =>
        payoutItemRepo.create({
          id: uuidv4(),
          payoutId: payoutDebtShop4.id,
          orderId: order.id,
          activeOrderId: order.id,
          orderStatusSnapshot: calc.orderStatusSnapshot,
          codAmountSnapshot: calc.codAmountSnapshot,
          settledShopCodAmount: calc.settledShopCodAmount,
          shippingFeeDeducted: calc.shippingFeeDeducted,
          returnFeeDeducted: calc.returnFeeDeducted,
          netItemAmount: calc.netItemAmount,
          createdAt: hoursAgo(94),
        }),
      ),
    );

    await debtRepo.save(
      debtRepo.create({
        id: uuidv4(),
        customerId: SHOPS.shop4.id,
        payoutId: payoutDebtShop4.id,
        entryType: ShopDebtEntryType.DEBT_ACCRUED,
        amount: debtSummary.newDebtCarriedForward, // +40,000 VND
        balanceAfter: debtSummary.newDebtCarriedForward, // 40,000 VND
        referenceCode: payoutDebtShop4.code,
        note: 'Phát sinh công nợ phí hoàn hàng (2 đơn hoàn x 20.000đ) từ kỳ quyết toán PO-20261201-DEBT04',
        createdBy: IDS.admin,
        createdAt: hoursAgo(90),
      }),
    );

    console.log(
      `[SEED] Inserted ${allOrdersToSave.length} unique orders, ${allHistoriesToSave.length} status histories, ` +
        `${allPickupsToSave.length} pickup tasks, 3 COD payouts, and 1 positive Shop debt ledger entry.`,
    );
  } finally {
    await dataSource.destroy();
  }

  await flushRedisCache();
  console.log('[DONE] Clean 3PL demo seed completed successfully!');
}

run().catch((err) => {
  console.error('[SEED ERROR]', err);
  process.exit(1);
});
