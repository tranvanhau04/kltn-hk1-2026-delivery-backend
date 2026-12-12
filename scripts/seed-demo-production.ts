/**
 * SmartExpress — Production Demo Seeder (100% Full-Table & Multi-Platform Coverage)
 *
 * Supports:
 *  - MYSQL_PUBLIC_URL / DATABASE_URL  OR  DB_HOST / DB_PORT / DB_USER / DB_PASSWORD / DB_NAME
 *  - Optional automatic Redis cache flush via REDIS_PUBLIC_URL / REDIS_URL (or REDIS_HOST + REDIS_PASSWORD)
 *
 * Usage:
 *   $env:MYSQL_PUBLIC_URL="mysql://root:PASS@HOST:PORT/railway"
 *   $env:REDIS_PUBLIC_URL="redis://default:PASS@HOST:PORT"
 *   npx ts-node scripts/seed-demo-production.ts
 */

import * as fs from 'fs';
import * as path from 'path';
import * as crypto from 'crypto';
import * as bcrypt from 'bcrypt';
import mysql, { Connection, RowDataPacket } from 'mysql2/promise';
import Redis from 'ioredis';

// ─── Load .env only for unset variables (never override explicit env vars!) ──
function loadDotEnvFallback(): void {
  const envPath = path.resolve(process.cwd(), '.env');
  if (!fs.existsSync(envPath)) return;
  const content = fs.readFileSync(envPath, 'utf-8');
  for (const rawLine of content.split(/\r?\n/)) {
    const line = rawLine.trim();
    if (!line || line.startsWith('#')) continue;
    const eqIdx = line.indexOf('=');
    if (eqIdx === -1) continue;
    const key = line.slice(0, eqIdx).trim();
    let val = line.slice(eqIdx + 1).trim();
    if ((val.startsWith('"') && val.endsWith('"')) || (val.startsWith("'") && val.endsWith("'"))) {
      val = val.slice(1, -1);
    }
    if (key && process.env[key] === undefined) {
      process.env[key] = val;
    }
  }
}
loadDotEnvFallback();

// ─── Deterministic PRNG (Mulberry32) ─────────────────────────────────────────
function createRng(seed: number): () => number {
  let a = seed >>> 0;
  return function () {
    a |= 0;
    a = (a + 0x6d2b79f5) | 0;
    let t = Math.imul(a ^ (a >>> 15), 1 | a);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}
const rng = createRng(20261201);
const randInt = (min: number, max: number) => Math.floor(rng() * (max - min + 1)) + min;
const randFloat = (min: number, max: number, d = 2) => Number((min + rng() * (max - min)).toFixed(d));
const pick = <T>(arr: readonly T[]): T => arr[Math.floor(rng() * arr.length)];

function pad2(n: number): string {
  return String(n).padStart(2, '0');
}
function formatSqlDateTime(d: Date): string {
  return `${d.getFullYear()}-${pad2(d.getMonth() + 1)}-${pad2(d.getDate())} ${pad2(d.getHours())}:${pad2(d.getMinutes())}:${pad2(d.getSeconds())}`;
}
function formatSqlDate(d: Date): string {
  return `${d.getFullYear()}-${pad2(d.getMonth() + 1)}-${pad2(d.getDate())}`;
}
function makeUuid(prefix8: string, seq: number): string {
  return `${prefix8}-0000-4000-8000-${String(seq).padStart(12, '0')}`;
}
function sha256Hex(s: string): string {
  return crypto.createHash('sha256').update(s).digest('hex');
}
function haversineKm(lat1: number, lng1: number, lat2: number, lng2: number): number {
  const R = 6371;
  const toRad = (v: number) => (v * Math.PI) / 180;
  const dLat = toRad(lat2 - lat1);
  const dLng = toRad(lng2 - lng1);
  const a = Math.sin(dLat / 2) ** 2 + Math.cos(toRad(lat1)) * Math.cos(toRad(lat2)) * Math.sin(dLng / 2) ** 2;
  return R * 2 * Math.atan2(Math.sqrt(a), Math.sqrt(1 - a));
}
function buildPolyline(points: [number, number][]): string {
  const out: [number, number][] = [];
  for (let i = 0; i < points.length; i++) {
    out.push([Number(points[i][0].toFixed(5)), Number(points[i][1].toFixed(5))]);
    if (i < points.length - 1) {
      const midLat = (points[i][0] + points[i + 1][0]) / 2 + 0.0005;
      const midLng = (points[i][1] + points[i + 1][1]) / 2 - 0.0004;
      out.push([Number(midLat.toFixed(5)), Number(midLng.toFixed(5))]);
    }
  }
  return JSON.stringify(out);
}

type SqlVal = string | number | boolean | null;
async function batchInsert(
  conn: Connection,
  table: string,
  columns: string[],
  rows: SqlVal[][],
  batchSize = 200,
): Promise<void> {
  if (!rows.length) return;
  const colList = columns.map((c) => `\`${c}\``).join(', ');
  const single = `(${columns.map(() => '?').join(', ')})`;
  for (let i = 0; i < rows.length; i += batchSize) {
    const chunk = rows.slice(i, i + batchSize);
    const placeholders = chunk.map(() => single).join(', ');
    const flat: SqlVal[] = [];
    for (const r of chunk) flat.push(...r);
    await conn.query(`INSERT INTO \`${table}\` (${colList}) VALUES ${placeholders}`, flat);
  }
}

// ─── Real AWS S3 POD Object Keys (uploaded to S3 bucket smartexpress-pod; Railway serves Presigned URLs!) ──
const POD_PHOTO_URLS = [
  'pod/demo-pod-1.jpg',
  'pod/demo-pod-2.jpg',
  'pod/demo-pod-3.jpg',
  'pod/demo-pod-4.jpg',
  'pod/demo-pod-5.jpg',
  'pod/demo-pod-6.jpg',
];

// ─── Reference Geography: 1 Region, 5 HCMC Depots, 6 GeoJSON Zones ──────────
const REGION_HCM = {
  id: 'region00-0000-0000-0000-000000000001',
  code: 'HCM',
  name: 'TP. Hồ Chí Minh',
  description: 'Vùng vận hành trọng điểm TP. Hồ Chí Minh — 5 Hub điều phối nội thành và TP. Thủ Đức.',
};

const DEPOTS = [
  { id: 'depot000-0000-0000-0000-000000000001', name: 'Hub 01 - Gò Vấp', address: '190 Quang Trung, Phường 10, Quận Gò Vấp, TP.HCM', lat: 10.8326, lng: 106.6675, capacity: 2500, phone: '02838941101', zoneIdx: 0 },
  { id: 'depot000-0000-0000-0000-000000000002', name: 'Hub 02 - Bình Thạnh', address: '475A Điện Biên Phủ, Phường 25, Quận Bình Thạnh, TP.HCM', lat: 10.8018, lng: 106.7112, capacity: 2200, phone: '02838992202', zoneIdx: 1 },
  { id: 'depot000-0000-0000-0000-000000000003', name: 'Hub 03 - Quận 1 Bến Thành', address: '136 Lê Lợi, Phường Bến Thành, Quận 1, TP.HCM', lat: 10.7725, lng: 106.6980, capacity: 1800, phone: '02838223303', zoneIdx: 2 },
  { id: 'depot000-0000-0000-0000-000000000004', name: 'Hub 04 - Thủ Đức Linh Chiểu', address: '216 Võ Văn Ngân, Phường Linh Chiểu, TP. Thủ Đức, TP.HCM', lat: 10.8512, lng: 106.7621, capacity: 2800, phone: '02838964404', zoneIdx: 3 },
  { id: 'depot000-0000-0000-0000-000000000005', name: 'Hub 05 - Tân Bình Cộng Hòa', address: '364 Cộng Hòa, Phường 13, Quận Tân Bình, TP.HCM', lat: 10.8012, lng: 106.6558, capacity: 2400, phone: '02838105505', zoneIdx: 4 },
];

interface ZoneSeed {
  id: string;
  name: string;
  polygon: [number, number][]; // [lng, lat]
  points: { street: string; ward: string; district: string; lat: number; lng: number }[];
}

const ZONES: ZoneSeed[] = [
  {
    id: 'zone0000-0000-0000-0000-000000000001',
    name: 'Zone 01 - Quận Gò Vấp',
    polygon: [[106.646, 10.821], [106.668, 10.8185], [106.6905, 10.822], [106.691, 10.846], [106.674, 10.8555], [106.648, 10.851], [106.646, 10.821]],
    points: [
      { street: 'Quang Trung', ward: 'Phường 10', district: 'Quận Gò Vấp', lat: 10.8315, lng: 106.6660 },
      { street: 'Nguyễn Oanh', ward: 'Phường 7', district: 'Quận Gò Vấp', lat: 10.8365, lng: 106.6768 },
      { street: 'Phan Văn Trị', ward: 'Phường 5', district: 'Quận Gò Vấp', lat: 10.8278, lng: 106.6845 },
      { street: 'Nguyễn Văn Bảo', ward: 'Phường 4', district: 'Quận Gò Vấp', lat: 10.8225, lng: 106.6865 },
      { street: 'Lê Đức Thọ', ward: 'Phường 16', district: 'Quận Gò Vấp', lat: 10.8455, lng: 106.6675 },
      { street: 'Thống Nhất', ward: 'Phường 11', district: 'Quận Gò Vấp', lat: 10.8390, lng: 106.6590 },
      { street: 'Phạm Văn Chiêu', ward: 'Phường 14', district: 'Quận Gò Vấp', lat: 10.8460, lng: 106.6535 },
    ],
  },
  {
    id: 'zone0000-0000-0000-0000-000000000002',
    name: 'Zone 02 - Quận Bình Thạnh',
    polygon: [[106.693, 10.790], [106.726, 10.790], [106.731, 10.816], [106.709, 10.825], [106.693, 10.817], [106.693, 10.790]],
    points: [
      { street: 'Điện Biên Phủ', ward: 'Phường 25', district: 'Quận Bình Thạnh', lat: 10.8012, lng: 106.7120 },
      { street: 'Xô Viết Nghệ Tĩnh', ward: 'Phường 26', district: 'Quận Bình Thạnh', lat: 10.8075, lng: 106.7105 },
      { street: 'Phan Đăng Lưu', ward: 'Phường 3', district: 'Quận Bình Thạnh', lat: 10.8035, lng: 106.6985 },
      { street: 'Nơ Trang Long', ward: 'Phường 13', district: 'Quận Bình Thạnh', lat: 10.8155, lng: 106.7035 },
      { street: 'Ung Văn Khiêm', ward: 'Phường 25', district: 'Quận Bình Thạnh', lat: 10.8068, lng: 106.7205 },
    ],
  },
  {
    id: 'zone0000-0000-0000-0000-000000000003',
    name: 'Zone 03 - Quận 1 & Quận 3',
    polygon: [[106.680, 10.762], [106.708, 10.762], [106.711, 10.789], [106.682, 10.791], [106.678, 10.775], [106.680, 10.762]],
    points: [
      { street: 'Lê Lợi', ward: 'Phường Bến Thành', district: 'Quận 1', lat: 10.7735, lng: 106.6995 },
      { street: 'Nguyễn Huệ', ward: 'Phường Bến Nghé', district: 'Quận 1', lat: 10.7745, lng: 106.7035 },
      { street: 'Hai Bà Trưng', ward: 'Phường Đa Kao', district: 'Quận 1', lat: 10.7848, lng: 106.6968 },
      { street: 'Võ Văn Tần', ward: 'Phường 6', district: 'Quận 3', lat: 10.7755, lng: 106.6885 },
      { street: 'Nam Kỳ Khởi Nghĩa', ward: 'Phường 8', district: 'Quận 3', lat: 10.7830, lng: 106.6880 },
    ],
  },
  {
    id: 'zone0000-0000-0000-0000-000000000004',
    name: 'Zone 04 - TP. Thủ Đức',
    polygon: [[106.736, 10.822], [106.788, 10.822], [106.792, 10.872], [106.742, 10.874], [106.734, 10.848], [106.736, 10.822]],
    points: [
      { street: 'Võ Văn Ngân', ward: 'Phường Linh Chiểu', district: 'TP. Thủ Đức', lat: 10.8505, lng: 106.7630 },
      { street: 'Kha Vạn Cân', ward: 'Phường Linh Tây', district: 'TP. Thủ Đức', lat: 10.8548, lng: 106.7525 },
      { street: 'Phạm Văn Đồng', ward: 'Phường Hiệp Bình Chánh', district: 'TP. Thủ Đức', lat: 10.8345, lng: 106.7460 },
      { street: 'Đặng Văn Bi', ward: 'Phường Trường Thọ', district: 'TP. Thủ Đức', lat: 10.8425, lng: 106.7645 },
      { street: 'Lê Văn Việt', ward: 'Phường Hiệp Phú', district: 'TP. Thủ Đức', lat: 10.8455, lng: 106.7795 },
    ],
  },
  {
    id: 'zone0000-0000-0000-0000-000000000005',
    name: 'Zone 05 - Quận Tân Bình',
    polygon: [[106.634, 10.784], [106.669, 10.784], [106.672, 10.816], [106.638, 10.816], [106.632, 10.800], [106.634, 10.784]],
    points: [
      { street: 'Cộng Hòa', ward: 'Phường 13', district: 'Quận Tân Bình', lat: 10.8018, lng: 106.6525 },
      { street: 'Hoàng Văn Thụ', ward: 'Phường 4', district: 'Quận Tân Bình', lat: 10.7995, lng: 106.6635 },
      { street: 'Trường Chinh', ward: 'Phường 14', district: 'Quận Tân Bình', lat: 10.8065, lng: 106.6435 },
      { street: 'Lý Thường Kiệt', ward: 'Phường 7', district: 'Quận Tân Bình', lat: 10.7895, lng: 106.6545 },
      { street: 'Âu Cơ', ward: 'Phường 10', district: 'Quận Tân Bình', lat: 10.7935, lng: 106.6445 },
    ],
  },
  {
    id: 'zone0000-0000-0000-0000-000000000006',
    name: 'Zone 06 - Quận Phú Nhuận',
    polygon: [[106.671, 10.791], [106.692, 10.791], [106.692, 10.814], [106.671, 10.814], [106.671, 10.791]],
    points: [
      { street: 'Phan Xích Long', ward: 'Phường 2', district: 'Quận Phú Nhuận', lat: 10.7985, lng: 106.6868 },
      { street: 'Nguyễn Văn Trỗi', ward: 'Phường 11', district: 'Quận Phú Nhuận', lat: 10.7965, lng: 106.6765 },
      { street: 'Hoàng Văn Thụ', ward: 'Phường 9', district: 'Quận Phú Nhuận', lat: 10.8005, lng: 106.6785 },
      { street: 'Lê Văn Sỹ', ward: 'Phường 14', district: 'Quận Phú Nhuận', lat: 10.7935, lng: 106.6755 },
    ],
  },
];

// ─── Staff Users (includes BOTH dieupoi01 AND dispatcher1..3 + admin) ────────
const STAFF_USERS = [
  { id: 'u0000000-0000-0000-0000-000000000001', fullName: 'Trần Văn Hậu', email: 'admin@smartexpress.vn', phone: '0901000001', role: 'ADMIN' },
  { id: 'u0000000-0000-0000-0000-000000000021', fullName: 'Tô Hoàng Thành', email: 'dieupoi01@smartexpress.vn', phone: '0901000021', role: 'DISPATCHER' },
  { id: 'u0000000-0000-0000-0000-000000000002', fullName: 'Lê Hoàng Nam', email: 'dispatcher1@smartexpress.vn', phone: '0901000002', role: 'DISPATCHER' },
  { id: 'u0000000-0000-0000-0000-000000000003', fullName: 'Nguyễn Thị Minh Thư', email: 'dispatcher2@smartexpress.vn', phone: '0901000003', role: 'DISPATCHER' },
  { id: 'u0000000-0000-0000-0000-000000000004', fullName: 'Phạm Quốc Bảo', email: 'dispatcher3@smartexpress.vn', phone: '0901000004', role: 'DISPATCHER' },
];

// ─── 25 Drivers (5 per Hub, 4 ONLINE_READY per Hub for VRP + 1 BUSY or ONLINE_READY) ──
const DRIVER_NAMES = [
  'Ngô Văn Tài', 'Đặng Quốc Huy', 'Võ Thanh Tùng', 'Bùi Minh Đức', 'Hoàng Gia Khánh',
  'Trương Công Danh', 'Phan Hữu Nghĩa', 'Lý Trọng Tấn', 'Dương Hải Đăng', 'Nguyễn Tấn Phát',
  'Đinh Xuân Trường', 'Lâm Văn Khải', 'Cao Minh Trí', 'Huỳnh Bảo Long', 'Vũ Đức Mạnh',
  'Trịnh Ngọc Sơn', 'Hồ Quang Vinh', 'Mai Thanh Bình', 'Châu Hoàng Phúc', 'Tạ Đình Kiên',
  'Lương Văn Toàn', 'Phùng Gia Bảo', 'Đoàn Quốc Anh', 'Nguyễn Minh Nhật', 'Thái Văn Hào',
];

interface DriverSeed {
  id: string;
  fullName: string;
  email: string;
  phone: string;
  depotIdx: number;
  zoneIdx: number;
  plate: string;
  vehicleType: 'MOTORBIKE' | 'VAN_500KG' | 'TRUCK_1TON';
  maxWeightKg: number;
  maxVolumeM3: number;
  shiftStatus: 'ONLINE_READY' | 'BUSY' | 'OFFLINE';
  tierWeight: number; // for realistic revenue ranking spread
}

const DRIVERS: DriverSeed[] = DRIVER_NAMES.map((fullName, idx) => {
  const num = idx + 1;
  const depotIdx = Math.floor(idx / 5); // 0..4 (5 drivers/hub)
  const localIdx = idx % 5; // 0..4
  // Every hub has at least 4 drivers assigned to its primary zone; last driver of Hub 3 & 5 can cover Zone 6 (Phú Nhuận)
  const zoneIdx = (depotIdx === 2 && localIdx === 4) || (depotIdx === 4 && localIdx === 4) ? 5 : depotIdx;
  const vTypes: Array<{ vt: 'MOTORBIKE' | 'VAN_500KG' | 'TRUCK_1TON'; w: number; v: number }> = [
    { vt: 'MOTORBIKE', w: 55, v: 0.30 },
    { vt: 'MOTORBIKE', w: 65, v: 0.35 },
    { vt: 'VAN_500KG', w: 500, v: 3.20 },
    { vt: 'VAN_500KG', w: 550, v: 3.50 },
    { vt: 'TRUCK_1TON', w: 1000, v: 6.50 },
  ];
  const spec = vTypes[localIdx];
  // driver01 (idx 0) & driver06 (idx 5) & driver11 (idx 10) & driver16 (idx 15) are BUSY on live routes;
  // Remaining 4 drivers per hub (21 drivers) are ONLINE_READY -> every hub has 4 ready drivers for VRP!
  const isBusyLive = idx === 0 || idx === 5 || idx === 10 || idx === 15;
  const shiftStatus: 'ONLINE_READY' | 'BUSY' | 'OFFLINE' = isBusyLive ? 'BUSY' : idx === 24 ? 'OFFLINE' : 'ONLINE_READY';
  const prefixes = ['59G1', '59S2', '59T1', '59X3', '59P1'];
  const plate = `${prefixes[depotIdx]}-${String(210 + idx * 17).slice(0, 3)}.${pad2(num)}`;
  return {
    id: `u0000000-0000-0000-0000-000000000${String(100 + num)}`,
    fullName,
    email: `driver${pad2(num)}@smartexpress.vn`,
    phone: `0902100${String(100 + num)}`,
    depotIdx,
    zoneIdx,
    plate,
    vehicleType: spec.vt,
    maxWeightKg: spec.w,
    maxVolumeM3: spec.v,
    shiftStatus,
    tierWeight: Math.max(1, 26 - idx), // top drivers get noticeably higher volume
  };
});

// ─── 10 Repeat VIP Customers (for rich Top Customers report!) ────────────────
const VIP_CUSTOMERS = [
  { name: 'Hasaki Beauty & Clinic Gò Vấp', phone: '0908112201', zoneIdx: 0 },
  { name: 'Điện Máy Minh Tuấn Bình Thạnh', phone: '0908112202', zoneIdx: 1 },
  { name: 'Thời Trang Gumac Lê Lợi Q1', phone: '0908112203', zoneIdx: 2 },
  { name: 'Nhà Sách Fahasa Thủ Đức', phone: '0908112204', zoneIdx: 3 },
  { name: 'CellphoneS Cộng Hòa Tân Bình', phone: '0908112205', zoneIdx: 4 },
  { name: 'Guardian Phan Xích Long', phone: '0908112206', zoneIdx: 5 },
  { name: 'Shop Mẹ & Bé Con Cưng GV', phone: '0908112207', zoneIdx: 0 },
  { name: 'Thế Giới Skinfood Q3', phone: '0908112208', zoneIdx: 2 },
  { name: 'Kho Gia Dụng Lock&Lock Thủ Đức', phone: '0908112209', zoneIdx: 3 },
  { name: 'Công Ty Dược Phẩm Pharmacity HCM', phone: '0908112210', zoneIdx: 1 },
];

const RECEIVER_NAMES = [
  'Nguyễn Hoàng Minh', 'Trần Thị Bích Ngọc', 'Lê Quốc Khánh', 'Phạm Thu Hà',
  'Võ Văn Hùng', 'Đặng Thị Mai Lan', 'Bùi Anh Tuấn', 'Hoàng Thị Thanh Trúc',
  'Ngô Thanh Phong', 'Dương Thảo Vy', 'Trương Gia Huy', 'Phan Thị Hồng Nhung',
];

const FAILURE_REASONS = [
  'Khách hàng không nghe máy sau 3 cuộc gọi',
  'Sai địa chỉ giao hàng / không tìm thấy số nhà',
  'Khách hẹn giao lại vào khung giờ chiều',
  'Người nhận đi vắng, nhờ giao lại hôm sau',
  'Khách từ chối nhận hàng do đổi ý',
];

const CANCEL_REASONS = [
  'Người gửi hủy đơn trước khi xuất kho',
  'Đơn trùng lặp hệ thống',
  'Khách đổi phương thức nhận tại cửa hàng',
];

function genAddressInZone(zoneIdx: number) {
  const z = ZONES[zoneIdx];
  const pt = pick(z.points);
  const houseNo = randInt(12, 488);
  const lat = Number((pt.lat + randFloat(-0.0025, 0.0025, 5)).toFixed(6));
  const lng = Number((pt.lng + randFloat(-0.0025, 0.0025, 5)).toFixed(6));
  return {
    address: `${houseNo} ${pt.street}, ${pt.ward}, ${pt.district}, TP.HCM`,
    lat,
    lng,
  };
}

function createMysqlConnection(): Promise<Connection> {
  const url = process.env.MYSQL_PUBLIC_URL || process.env.MYSQL_URL || process.env.DATABASE_URL;
  if (url) {
    console.log(`→ Connecting via MYSQL_PUBLIC_URL (${url.replace(/:[^:@]+@/, ':***@')})`);
    return mysql.createConnection(url);
  }
  const host = process.env.DB_HOST || '127.0.0.1';
  const port = Number(process.env.DB_PORT || 3306);
  const user = process.env.DB_USERNAME || process.env.DB_USER || 'root';
  const password = process.env.DB_PASSWORD || process.env.DB_PASS || '';
  const database = process.env.DB_DATABASE || process.env.DB_NAME || 'delivery_db';
  console.log(`→ Connecting via DB_HOST=${host}:${port}/${database}`);
  return mysql.createConnection({ host, port, user, password, database, charset: 'utf8mb4' });
}

async function flushRedisIfConfigured(): Promise<void> {
  const redisUrl = process.env.REDIS_PUBLIC_URL || process.env.REDIS_URL;
  const host = process.env.REDIS_HOST;
  if (!redisUrl && !host) {
    console.log('ℹ No REDIS_PUBLIC_URL/REDIS_HOST set — skipping Redis FLUSHDB.');
    return;
  }
  let client: Redis | null = null;
  try {
    client = redisUrl
      ? new Redis(redisUrl, { maxRetriesPerRequest: 2, connectTimeout: 8000 })
      : new Redis({
          host,
          port: Number(process.env.REDIS_PORT || 6379),
          password: process.env.REDIS_PASSWORD || undefined,
          maxRetriesPerRequest: 2,
          connectTimeout: 8000,
        });
    await client.flushdb();
    console.log('✓ Redis cache flushed (FLUSHDB) successfully!');
  } catch (err) {
    console.warn('⚠ Could not flush Redis (non-fatal):', err instanceof Error ? err.message : String(err));
  } finally {
    if (client) client.disconnect();
  }
}

async function main(): Promise<void> {
  const t0 = Date.now();
  console.log('========================================================================');
  console.log('🚀 SMARTEXPRESS — FULL PRODUCTION DEMO SEEDER (100% ALL TABLES & APIS)');
  console.log('========================================================================');

  const conn = await createMysqlConnection();

  try {
    const [tblRows] = await conn.query<RowDataPacket[]>('SHOW TABLES');
    const existingTables = new Set<string>(tblRows.map((r) => String(Object.values(r)[0])));
    console.log(`✓ Detected ${existingTables.size} tables:`, [...existingTables].sort().join(', '));

    // Ensure chk_shift_status allows PENDING_SETTLEMENT if present
    try {
      const [createRows] = await conn.query<RowDataPacket[]>('SHOW CREATE TABLE `shifts`');
      const ddl = String(Object.values(createRows[0])[1] || '');
      if (ddl.includes('chk_shift_status') && !ddl.includes('PENDING_SETTLEMENT')) {
        await conn.query('ALTER TABLE `shifts` DROP CHECK `chk_shift_status`');
        await conn.query("ALTER TABLE `shifts` ADD CONSTRAINT `chk_shift_status` CHECK (`status` IN ('OPEN', 'PENDING_SETTLEMENT', 'CLOSED'))");
        console.log('✓ Upgraded chk_shift_status to allow PENDING_SETTLEMENT');
      }
    } catch {
      // Ignore if MySQL variant doesn't use named check constraint
    }

    // ── 0. Cleanly truncate all tables ──
    await conn.query('SET FOREIGN_KEY_CHECKS = 0');
    const resetOrder = [
      'tracking_logs', 'proof_of_deliveries', 'stops', 'routes',
      'order_status_histories', 'orders', 'shifts', 'zone_drivers',
      'zones', 'drivers', 'password_resets', 'notifications', 'reports',
      'users', 'depots', 'regions',
    ];
    for (const t of resetOrder) {
      if (existingTables.has(t)) await conn.query(`TRUNCATE TABLE \`${t}\``);
    }
    console.log('✓ Truncated all tables cleanly');

    const now = new Date();
    const todayStr = formatSqlDate(now);
    const earlyStr = formatSqlDateTime(new Date(now.getTime() - 95 * 24 * 3600 * 1000));
    const nowStr = formatSqlDateTime(now);

    // ── 1. Regions ──
    if (existingTables.has('regions')) {
      await batchInsert(conn, 'regions', ['id', 'code', 'name', 'description', 'created_at', 'updated_at'], [
        [REGION_HCM.id, REGION_HCM.code, REGION_HCM.name, REGION_HCM.description, earlyStr, nowStr],
      ]);
    }

    // ── 2. Depots (5 HCMC Hubs) ──
    await batchInsert(
      conn,
      'depots',
      ['id', 'region_id', 'name', 'address', 'latitude', 'longitude', 'capacity', 'contact_phone'],
      DEPOTS.map((d) => [d.id, REGION_HCM.id, d.name, d.address, d.lat, d.lng, d.capacity, d.phone]),
    );

    // ── 3 & 4. Users (30: 1 Admin + 4 Dispatchers incl. dieupoi01 + 25 Drivers) & Drivers ──
    const passwordHash = await bcrypt.hash('123456', 10);
    const userRows: SqlVal[][] = [];
    for (const s of STAFF_USERS) {
      userRows.push([s.id, s.fullName, s.email, s.phone, passwordHash, s.role, 'ACTIVE', earlyStr, nowStr]);
    }
    for (const d of DRIVERS) {
      userRows.push([d.id, d.fullName, d.email, d.phone, passwordHash, 'DRIVER', 'ACTIVE', earlyStr, nowStr]);
    }
    await batchInsert(
      conn,
      'users',
      ['id', 'full_name', 'email', 'phone', 'password_hash', 'role', 'status', 'created_at', 'updated_at'],
      userRows,
    );

    await batchInsert(
      conn,
      'drivers',
      ['user_id', 'depot_id', 'license_plate', 'vehicle_type', 'max_weight_kg', 'max_volume_m3', 'current_shift_status'],
      DRIVERS.map((d) => [d.id, DEPOTS[d.depotIdx].id, d.plate, d.vehicleType, d.maxWeightKg, d.maxVolumeM3, d.shiftStatus]),
    );

    // ── 5 & 6. Zones (6 GeoJSON polygons) & ZoneDrivers (25 strict 1-to-1) ──
    await batchInsert(
      conn,
      'zones',
      ['id', 'name', 'boundary_geojson', 'created_at'],
      ZONES.map((z) => [z.id, z.name, JSON.stringify({ type: 'Polygon', coordinates: [z.polygon] }), earlyStr]),
    );
    await batchInsert(
      conn,
      'zone_drivers',
      ['zone_id', 'driver_id', 'assigned_at'],
      DRIVERS.map((d) => [ZONES[d.zoneIdx].id, d.id, earlyStr]),
    );

    // ── Accumulators for Operational Tables ──
    const orderRows: SqlVal[][] = [];
    const historyRows: SqlVal[][] = [];
    const shiftRows: SqlVal[][] = [];
    const routeRows: SqlVal[][] = [];
    const stopRows: SqlVal[][] = [];
    const podRows: SqlVal[][] = [];
    const trackingRows: SqlVal[][] = [];

    let orderSeq = 1;
    let histSeq = 1;
    let shiftSeq = 1;
    let routeSeq = 1;
    let stopSeq = 1;
    let podSeq = 1;
    let trackSeq = 1;

    const primaryDispatcher = STAFF_USERS[1]; // dieupoi01@smartexpress.vn
    const allDispatchers = STAFF_USERS.filter((u) => u.role === 'DISPATCHER');

    // Weighted driver selector so Top Drivers chart shows clear realistic ranking tiers
    const weightedDriverPool: DriverSeed[] = [];
    for (const d of DRIVERS) {
      const reps = Math.max(1, Math.round(d.tierWeight / 4));
      for (let r = 0; r < reps; r++) weightedDriverPool.push(d);
    }

    // ── 7A. 90 Continuous Days Historical Data (Sep, Oct, Nov, and Today 01/12/2026!) ──
    // Includes daysAgo = 90 down to daysAgo = 0 (today morning completed shifts) so:
    //  - 7d / 30d / 90d / period=week / period=month ALL have rich DELIVERED orders & shifts!
    //  - AI Analyst OLS + Z-Score has 90 continuous days with zero gaps and realistic Sat/Sun peaks!
    const driver01 = DRIVERS[0];
    let driver01ClosedShiftCount = 0;

    for (let daysAgo = 89; daysAgo >= 0; daysAgo--) {
      const dayBase = new Date(now.getTime() - daysAgo * 24 * 3600 * 1000);
      const isToday = daysAgo === 0;
      // Put timestamps strictly BEFORE `now` on today so created_at <= end
      const baseHour = isToday ? Math.max(6, now.getHours() - 4) : 8;
      dayBase.setHours(baseHour, 15, 0, 0);
      const dateStr = formatSqlDate(dayBase);
      const compactDate = dateStr.replace(/-/g, '');
      const dow = dayBase.getDay(); // 0=Sun, 6=Sat

      // Slight upward growth trend across 90 days + Saturday peak (great for OLS + Z-Score!)
      const growthBonus = Math.floor((89 - daysAgo) / 25);
      const weekendSpike = dow === 6 ? 4 : dow === 5 ? 2 : 0;
      const dailyTotal = isToday ? 14 : 7 + growthBonus + weekendSpike; // ~860 total historical orders!

      // Pick 2 drivers per day (ensure driver01 works at least 14 days in last 35 days for shift-history!)
      const dayDrivers: DriverSeed[] = [];
      if (!isToday && daysAgo <= 35 && daysAgo % 2 === 1 && driver01ClosedShiftCount < 15) {
        dayDrivers.push(driver01);
        driver01ClosedShiftCount++;
      } else {
        dayDrivers.push(pick(weightedDriverPool));
      }
      let secondDrv = pick(weightedDriverPool);
      if (secondDrv.id === dayDrivers[0].id) secondDrv = DRIVERS[(DRIVERS.indexOf(secondDrv) + 1) % DRIVERS.length];
      if (!isToday || secondDrv.id !== driver01.id) dayDrivers.push(secondDrv);

      const perDriver = Math.max(3, Math.ceil(dailyTotal / dayDrivers.length));

      for (const drv of dayDrivers) {
        // Avoid duplicating driver01 on today (driver01 has dedicated live section 7C below!)
        if (isToday && drv.id === driver01.id) continue;

        const depot = DEPOTS[drv.depotIdx];
        const dispatcher = pick(allDispatchers);
        const shiftId = makeUuid('5b1f0000', shiftSeq++);
        const routeId = makeUuid('f0070000', routeSeq++);

        const shiftStart = new Date(dayBase.getTime() + randInt(0, 20) * 60 * 1000);
        const routeStart = new Date(shiftStart.getTime() + 10 * 60 * 1000);
        let totalCodCollected = 0;
        let totalDistKm = 0;
        let prevLat = depot.lat;
        let prevLng = depot.lng;
        const polyPts: [number, number][] = [[depot.lat, depot.lng]];

        for (let sIdx = 0; sIdx < perDriver; sIdx++) {
          const customer = VIP_CUSTOMERS[(orderSeq + sIdx) % VIP_CUSTOMERS.length];
          const addr = genAddressInZone(drv.zoneIdx);
          const orderId = makeUuid('0fde0000', orderSeq);
          const code = `SE-${compactDate}-${String(orderSeq).padStart(4, '0')}`;
          orderSeq++;

          const weightKg = randFloat(1.5, 18.0, 2);
          const volumeM3 = Number((weightKg * 0.005).toFixed(3));
          const deliveryFee = 22000 + Math.round(weightKg * 2800 / 1000) * 1000; // 25k–75k VND
          const codAmount = sIdx % 5 === 0 ? 0 : randInt(15, 145) * 10000; // 150k–1.45M VND

          // ~96.5% DELIVERED in historical completed routes -> overall successRate across ALL orders ~86.5%!
          const isFailed = !isToday && sIdx === perDriver - 1 && daysAgo % 5 === 0;
          const status = isFailed ? 'FAILED' : 'DELIVERED';

          const tCreated = new Date(shiftStart.getTime() - randInt(15, 45) * 60 * 1000);
          const tArrived = new Date(routeStart.getTime() + (sIdx + 1) * (isToday ? 14 : 20) * 60 * 1000);
          const tDone = new Date(Math.min(now.getTime() - 5 * 60 * 1000, tArrived.getTime() + 4 * 60 * 1000));

          orderRows.push([
            orderId, code, depot.id, drv.id, dispatcher.id, ZONES[drv.zoneIdx].id,
            pick(RECEIVER_NAMES), `09${randInt(10000000, 99999999)}`,
            addr.address, addr.lat, addr.lng,
            weightKg, volumeM3, codAmount,
            customer.name, customer.phone, deliveryFee,
            status === 'DELIVERED' ? 'Giao giờ hành chính' : 'Gọi trước khi giao',
            status, formatSqlDateTime(tCreated), formatSqlDateTime(tDone),
          ]);

          // Status history (NEW -> ASSIGNED -> DELIVERED/FAILED)
          historyRows.push([makeUuid('b1570000', histSeq++), orderId, 'NEW', formatSqlDateTime(tCreated), `Tạo đơn từ ${customer.name}`]);
          historyRows.push([makeUuid('b1570000', histSeq++), orderId, 'ASSIGNED', formatSqlDateTime(shiftStart), `Phân tuyến cho ${drv.fullName}`]);
          historyRows.push([
            makeUuid('b1570000', histSeq++), orderId, status, formatSqlDateTime(tDone),
            status === 'DELIVERED' ? `Giao thành công — COD ${codAmount.toLocaleString('vi-VN')}đ` : pick(FAILURE_REASONS),
          ]);

          const stopId = makeUuid('57090000', stopSeq++);
          stopRows.push([
            stopId, routeId, orderId, sIdx + 1,
            formatSqlDateTime(tArrived),
            status === 'DELIVERED' ? 'COMPLETED' : 'FAILED',
          ]);

          const collected = status === 'DELIVERED' ? codAmount : 0;
          totalCodCollected += collected;

          podRows.push([
            makeUuid('90d00000', podSeq++),
            stopId,
            POD_PHOTO_URLS[(podSeq + sIdx) % POD_PHOTO_URLS.length],
            collected,
            status === 'FAILED' ? pick(FAILURE_REASONS) : null,
            null,
            formatSqlDateTime(tDone),
          ]);

          totalDistKm += haversineKm(prevLat, prevLng, addr.lat, addr.lng) * 1.3;
          prevLat = addr.lat;
          prevLng = addr.lng;
          polyPts.push([addr.lat, addr.lng]);
        }

        totalDistKm += haversineKm(prevLat, prevLng, depot.lat, depot.lng) * 1.3;
        polyPts.push([depot.lat, depot.lng]);

        const routeEnd = new Date(Math.min(now.getTime() - 4 * 60 * 1000, routeStart.getTime() + perDriver * 18 * 60 * 1000));
        const shiftEnd = new Date(Math.min(now.getTime() - 2 * 60 * 1000, routeEnd.getTime() + 12 * 60 * 1000));

        // Shift statuses:
        //  - 7 recent shifts (daysAgo 0..6) in PENDING_SETTLEMENT (5 exact + 2 slight discrepancy for live demo!)
        //  - All other historical shifts (165+ shifts!) in CLOSED with valid reconciled_by = primaryDispatcher.id
        const isPendingSettlement = daysAgo <= 5 && shiftSeq % 2 === 0;
        let shiftStatus: 'CLOSED' | 'PENDING_SETTLEMENT' = 'CLOSED';
        let codSubmitted = totalCodCollected;
        let reconciledBy: string | null = primaryDispatcher.id;
        let reconciledAt: string | null = formatSqlDateTime(new Date(Math.min(now.getTime(), shiftEnd.getTime() + 15 * 60 * 1000)));

        if (isPendingSettlement) {
          shiftStatus = 'PENDING_SETTLEMENT';
          reconciledBy = null;
          reconciledAt = null;
          if (totalCodCollected >= 300000 && shiftSeq % 4 === 0) {
            codSubmitted = totalCodCollected - 50000; // slight COD shortage for demo!
          }
        }

        shiftRows.push([
          shiftId, drv.id, formatSqlDateTime(shiftStart), formatSqlDateTime(shiftEnd),
          shiftStatus, 500000, depot.lat, depot.lng,
          totalCodCollected, codSubmitted, reconciledBy, reconciledAt,
          formatSqlDateTime(shiftStart), formatSqlDateTime(shiftEnd),
        ]);

        routeRows.push([
          routeId, depot.id, drv.id, shiftId, dispatcher.id, dateStr,
          Number(Math.max(5.5, totalDistKm).toFixed(2)),
          Math.max(40, Math.round(totalDistKm * 3.1 + perDriver * 7)),
          'COMPLETED', buildPolyline(polyPts),
          formatSqlDateTime(routeStart), formatSqlDateTime(routeEnd),
          formatSqlDateTime(shiftStart), formatSqlDateTime(routeEnd),
        ]);
      }
    }

    // ── 7B. CANCELLED Orders (15 orders across last 14 days -> Tab CANCELLED populated!) ──
    for (let i = 0; i < 15; i++) {
      const daysAgo = randInt(0, 14);
      const depotIdx = i % 5;
      const addr = genAddressInZone(depotIdx);
      const cust = VIP_CUSTOMERS[i % VIP_CUSTOMERS.length];
      const t = new Date(now.getTime() - daysAgo * 24 * 3600 * 1000 - randInt(20, 120) * 60 * 1000);
      const orderId = makeUuid('0fde0000', orderSeq);
      const code = `SE-${formatSqlDate(t).replace(/-/g, '')}-C${String(orderSeq).padStart(3, '0')}`;
      orderSeq++;

      orderRows.push([
        orderId, code, DEPOTS[depotIdx].id, null, primaryDispatcher.id, ZONES[depotIdx].id,
        pick(RECEIVER_NAMES), `09${randInt(10000000, 99999999)}`,
        addr.address, addr.lat, addr.lng,
        randFloat(1.0, 10.0, 2), 0.02, randInt(10, 60) * 10000,
        cust.name, cust.phone, 28000, pick(CANCEL_REASONS),
        'CANCELLED', formatSqlDateTime(t), formatSqlDateTime(new Date(t.getTime() + 10 * 60 * 1000)),
      ]);
      historyRows.push([makeUuid('b1570000', histSeq++), orderId, 'NEW', formatSqlDateTime(t), 'Tạo đơn mới']);
      historyRows.push([makeUuid('b1570000', histSeq++), orderId, 'CANCELLED', formatSqlDateTime(new Date(t.getTime() + 10 * 60 * 1000)), pick(CANCEL_REASONS)]);
    }

    // ── 7C. VRP Demo Pool: 16 NEW orders per Hub × ALL 5 Hubs = 80 NEW orders strictly inside GeoJSON polygons! ──
    for (let dIdx = 0; dIdx < DEPOTS.length; dIdx++) {
      const depot = DEPOTS[dIdx];
      const zoneIdx = depot.zoneIdx;
      for (let i = 0; i < 16; i++) {
        const addr = genAddressInZone(zoneIdx);
        const cust = VIP_CUSTOMERS[(dIdx * 2 + i) % VIP_CUSTOMERS.length];
        const t = new Date(now.getTime() - randInt(10, 110) * 60 * 1000);
        const orderId = makeUuid('0fde0000', orderSeq);
        const code = `SE-${todayStr.replace(/-/g, '')}-H${dIdx + 1}-${pad2(i + 1)}`;
        orderSeq++;

        const weightKg = i < 10 ? randFloat(2.0, 12.0, 2) : randFloat(18.0, 42.0, 2);
        const volumeM3 = Number((weightKg * 0.0055).toFixed(3));
        const deliveryFee = 25000 + Math.round(weightKg * 2500 / 1000) * 1000;
        const codAmount = i % 4 === 0 ? 0 : randInt(18, 120) * 10000;

        orderRows.push([
          orderId, code, depot.id, null, primaryDispatcher.id, ZONES[zoneIdx].id,
          pick(RECEIVER_NAMES), `09${randInt(10000000, 99999999)}`,
          addr.address, addr.lat, addr.lng,
          weightKg, volumeM3, codAmount,
          cust.name, cust.phone, deliveryFee,
          `Đơn mới sẵn sàng tối ưu VRP — ${depot.name}`,
          'NEW', formatSqlDateTime(t), formatSqlDateTime(t),
        ]);
        historyRows.push([makeUuid('b1570000', histSeq++), orderId, 'NEW', formatSqlDateTime(t), `Nhập kho ${depot.name}, chờ tối ưu VRP`]);
      }
    }

    // ── 7D. LIVE TODAY — Mobile Demo Driver (driver01@smartexpress.vn) ──
    // 1 active OPEN shift TODAY + 1 IN_PROGRESS route TODAY with 12 stops in Gò Vấp:
    //   • 6 COMPLETED (DELIVERED today with valid HTTPS POD + earnings > 0)
    //   • 4 Cần giao (1 ARRIVED/IN_TRANSIT + 3 PENDING/ASSIGNED — mix of COD > 0 and COD = 0)
    //   • 2 FAILED (with clear failure reasons)
    const demoShiftId = 'shift000-live-0000-0000-000000000101';
    const demoRouteId = 'route000-live-0000-0000-000000000101';
    const demoShiftStart = new Date(now.getTime() - 150 * 60 * 1000);
    const demoRouteStart = new Date(now.getTime() - 135 * 60 * 1000);
    const hub1 = DEPOTS[0];

    const demoSpecs: Array<{
      stopStatus: 'COMPLETED' | 'ARRIVED' | 'PENDING' | 'FAILED';
      orderStatus: 'DELIVERED' | 'IN_TRANSIT' | 'ASSIGNED' | 'FAILED';
      receiver: string;
      address: string;
      lat: number;
      lng: number;
      cod: number;
      fee: number;
      failReason?: string;
    }> = [
      // 6 COMPLETED (Đã xong hôm nay)
      { stopStatus: 'COMPLETED', orderStatus: 'DELIVERED', receiver: 'Nguyễn Minh Khôi', address: '125 Quang Trung, Phường 10, Quận Gò Vấp, TP.HCM', lat: 10.8318, lng: 106.6665, cod: 450000, fee: 35000 },
      { stopStatus: 'COMPLETED', orderStatus: 'DELIVERED', receiver: 'Trần Thị Lan Anh', address: '88 Nguyễn Oanh, Phường 7, Quận Gò Vấp, TP.HCM', lat: 10.8358, lng: 106.6758, cod: 620000, fee: 42000 },
      { stopStatus: 'COMPLETED', orderStatus: 'DELIVERED', receiver: 'Lê Văn Hùng', address: '210 Phan Văn Trị, Phường 5, Quận Gò Vấp, TP.HCM', lat: 10.8275, lng: 106.6840, cod: 0, fee: 32000 },
      { stopStatus: 'COMPLETED', orderStatus: 'DELIVERED', receiver: 'Phạm Ngọc Diễm', address: '12 Nguyễn Văn Bảo, Phường 4, Quận Gò Vấp, TP.HCM', lat: 10.8222, lng: 106.6874, cod: 380000, fee: 38000 },
      { stopStatus: 'COMPLETED', orderStatus: 'DELIVERED', receiver: 'Võ Hoàng Long', address: '342 Thống Nhất, Phường 11, Quận Gò Vấp, TP.HCM', lat: 10.8392, lng: 106.6588, cod: 510000, fee: 45000 },
      { stopStatus: 'COMPLETED', orderStatus: 'DELIVERED', receiver: 'Bùi Thị Thanh Tâm', address: '95 Lê Đức Thọ, Phường 16, Quận Gò Vấp, TP.HCM', lat: 10.8448, lng: 106.6672, cod: 290000, fee: 36000 },
      // 4 Cần giao (1 ARRIVED/IN_TRANSIT + 3 PENDING/ASSIGNED — mix COD > 0 and 0đ!)
      { stopStatus: 'ARRIVED', orderStatus: 'IN_TRANSIT', receiver: 'Đặng Quốc Cường', address: '412 Nguyễn Oanh, Phường 6, Quận Gò Vấp, TP.HCM', lat: 10.8384, lng: 106.6782, cod: 540000, fee: 40000 },
      { stopStatus: 'PENDING', orderStatus: 'IN_TRANSIT', receiver: 'Hoàng Thị Yến Nhi', address: '275 Quang Trung, Phường 10, Quận Gò Vấp, TP.HCM', lat: 10.8335, lng: 106.6642, cod: 0, fee: 30000 },
      { stopStatus: 'PENDING', orderStatus: 'ASSIGNED', receiver: 'Trương Tấn Đạt', address: '160 Phạm Văn Chiêu, Phường 14, Quận Gò Vấp, TP.HCM', lat: 10.8456, lng: 106.6542, cod: 780000, fee: 48000 },
      { stopStatus: 'PENDING', orderStatus: 'ASSIGNED', receiver: 'Phan Mỹ Linh', address: '54 Phan Văn Trị, Phường 7, Quận Gò Vấp, TP.HCM', lat: 10.8294, lng: 106.6815, cod: 320000, fee: 35000 },
      // 2 Lỗi / Hẹn (FAILED)
      { stopStatus: 'FAILED', orderStatus: 'FAILED', receiver: 'Ngô Bảo Châu', address: '318 Lê Văn Thọ, Phường 11, Quận Gò Vấp, TP.HCM', lat: 10.8415, lng: 106.6565, cod: 410000, fee: 34000, failReason: 'Khách hàng không nghe máy sau 3 cuộc gọi' },
      { stopStatus: 'FAILED', orderStatus: 'FAILED', receiver: 'Dương Minh Quân', address: '77 Cây Trâm, Phường 8, Quận Gò Vấp, TP.HCM', lat: 10.8430, lng: 106.6518, cod: 260000, fee: 32000, failReason: 'Khách hẹn giao lại vào khung giờ chiều' },
    ];

    let demoCodCollected = 0;
    const demoPoly: [number, number][] = [[hub1.lat, hub1.lng]];

    for (let i = 0; i < demoSpecs.length; i++) {
      const sp = demoSpecs[i];
      const orderId = makeUuid('0fde0000', orderSeq);
      const code = `SE-${todayStr.replace(/-/g, '')}-DRV01-${pad2(i + 1)}`;
      orderSeq++;
      const cust = VIP_CUSTOMERS[i % VIP_CUSTOMERS.length];
      const tCreated = new Date(demoShiftStart.getTime() - 20 * 60 * 1000);
      const tArr = sp.stopStatus === 'PENDING' ? null : new Date(demoRouteStart.getTime() + (i + 1) * 14 * 60 * 1000);
      const tUpd = tArr ? new Date(Math.min(now.getTime() - 2 * 60 * 1000, tArr.getTime() + 3 * 60 * 1000)) : demoRouteStart;

      orderRows.push([
        orderId, code, hub1.id, driver01.id, primaryDispatcher.id, ZONES[0].id,
        sp.receiver, `0909888${pad2(i + 10)}`, sp.address, sp.lat, sp.lng,
        randFloat(1.5, 6.5, 2), 0.025, sp.cod,
        cust.name, cust.phone, sp.fee,
        sp.cod > 0 ? `Thu hộ COD ${sp.cod.toLocaleString('vi-VN')}đ` : 'Đơn đã thanh toán trước (0đ COD)',
        sp.orderStatus, formatSqlDateTime(tCreated), formatSqlDateTime(tUpd),
      ]);

      historyRows.push([makeUuid('b1570000', histSeq++), orderId, 'NEW', formatSqlDateTime(tCreated), 'Tạo đơn mới']);
      historyRows.push([makeUuid('b1570000', histSeq++), orderId, 'ASSIGNED', formatSqlDateTime(demoRouteStart), `Phân tuyến cho ${driver01.fullName}`]);
      if (sp.orderStatus !== 'ASSIGNED') {
        historyRows.push([makeUuid('b1570000', histSeq++), orderId, sp.orderStatus, formatSqlDateTime(tUpd), sp.failReason ?? `Cập nhật trạng thái ${sp.orderStatus}`]);
      }

      const stopId = makeUuid('57090000', stopSeq++);
      stopRows.push([
        stopId, demoRouteId, orderId, i + 1,
        tArr ? formatSqlDateTime(tArr) : null,
        sp.stopStatus,
      ]);

      if (sp.stopStatus === 'COMPLETED' || sp.stopStatus === 'FAILED') {
        const col = sp.stopStatus === 'COMPLETED' ? sp.cod : 0;
        demoCodCollected += col;
        podRows.push([
          makeUuid('90d00000', podSeq++), stopId,
          POD_PHOTO_URLS[i % POD_PHOTO_URLS.length],
          col, sp.failReason ?? null, null,
          formatSqlDateTime(tUpd),
        ]);
      }
      demoPoly.push([sp.lat, sp.lng]);
    }
    demoPoly.push([hub1.lat, hub1.lng]);

    shiftRows.push([
      demoShiftId, driver01.id, formatSqlDateTime(demoShiftStart), null,
      'OPEN', 500000, 10.8384, 106.6782,
      demoCodCollected, 0, null, null,
      formatSqlDateTime(demoShiftStart), nowStr,
    ]);
    routeRows.push([
      demoRouteId, hub1.id, driver01.id, demoShiftId, primaryDispatcher.id, todayStr,
      18.6, 132, 'IN_PROGRESS', buildPolyline(demoPoly),
      formatSqlDateTime(demoRouteStart), null,
      formatSqlDateTime(demoShiftStart), nowStr,
    ]);

    // ── 7E. 3 More Live IN_PROGRESS Routes (Hub 2, 3, 4) -> enriches ASSIGNED & IN_TRANSIT tabs + Live Map! ──
    for (const liveIdx of [5, 10, 15]) {
      const drv = DRIVERS[liveIdx];
      const depot = DEPOTS[drv.depotIdx];
      const sId = makeUuid('5b1f9900', liveIdx);
      const rId = makeUuid('f0079900', liveIdx);
      const sStart = new Date(now.getTime() - 105 * 60 * 1000);
      const rStart = new Date(now.getTime() - 90 * 60 * 1000);
      let sCod = 0;
      const pts: [number, number][] = [[depot.lat, depot.lng]];

      // 6 stops per live route: 1 COMPLETED, 2 IN_TRANSIT, 3 ASSIGNED -> totals ~10 IN_TRANSIT & ~12 ASSIGNED!
      for (let k = 0; k < 6; k++) {
        const addr = genAddressInZone(drv.zoneIdx);
        const orderId = makeUuid('0fde0000', orderSeq);
        const code = `SE-${todayStr.replace(/-/g, '')}-LV${liveIdx}-${pad2(k + 1)}`;
        orderSeq++;
        const cust = VIP_CUSTOMERS[(liveIdx + k) % VIP_CUSTOMERS.length];
        const cod = k % 3 === 0 ? 0 : randInt(20, 95) * 10000;
        const fee = 35000;
        const oSt = k === 0 ? 'DELIVERED' : k <= 2 ? 'IN_TRANSIT' : 'ASSIGNED';
        const sSt = k === 0 ? 'COMPLETED' : k === 1 ? 'ARRIVED' : 'PENDING';
        const tArr = k <= 1 ? new Date(rStart.getTime() + (k + 1) * 20 * 60 * 1000) : null;
        const tUpd = tArr ?? rStart;

        orderRows.push([
          orderId, code, depot.id, drv.id, primaryDispatcher.id, ZONES[drv.zoneIdx].id,
          pick(RECEIVER_NAMES), `09${randInt(10000000, 99999999)}`,
          addr.address, addr.lat, addr.lng,
          randFloat(2, 12, 2), 0.03, cod,
          cust.name, cust.phone, fee, 'Đang trên tuyến giao hàng',
          oSt, formatSqlDateTime(sStart), formatSqlDateTime(tUpd),
        ]);
        historyRows.push([makeUuid('b1570000', histSeq++), orderId, oSt, formatSqlDateTime(tUpd), `Trạng thái ${oSt}`]);
        const stId = makeUuid('57090000', stopSeq++);
        stopRows.push([stId, rId, orderId, k + 1, tArr ? formatSqlDateTime(tArr) : null, sSt]);
        if (k === 0) {
          sCod += cod;
          podRows.push([makeUuid('90d00000', podSeq++), stId, POD_PHOTO_URLS[(liveIdx + k) % POD_PHOTO_URLS.length], cod, null, null, formatSqlDateTime(tUpd)]);
        }
        pts.push([addr.lat, addr.lng]);
      }
      pts.push([depot.lat, depot.lng]);

      shiftRows.push([
        sId, drv.id, formatSqlDateTime(sStart), null, 'OPEN', 500000,
        pts[2][0], pts[2][1], sCod, 0, null, null, formatSqlDateTime(sStart), nowStr,
      ]);
      routeRows.push([
        rId, depot.id, drv.id, sId, primaryDispatcher.id, todayStr,
        14.2, 95, 'IN_PROGRESS', buildPolyline(pts), formatSqlDateTime(rStart), null, formatSqlDateTime(sStart), nowStr,
      ]);
    }

    // ── 7F. Active OPEN Shifts (12+ total OPEN today) & Fresh Live Tracking GPS Pings for 22 Drivers! ──
    const liveShiftByDriver = new Map<string, string>([
      [driver01.id, demoShiftId],
      [DRIVERS[5].id, makeUuid('5b1f9900', 5)],
      [DRIVERS[10].id, makeUuid('5b1f9900', 10)],
      [DRIVERS[15].id, makeUuid('5b1f9900', 15)],
    ]);

    for (let i = 0; i < DRIVERS.length; i++) {
      const drv = DRIVERS[i];
      if (drv.shiftStatus === 'OFFLINE') continue;

      let activeShiftId = liveShiftByDriver.get(drv.id) ?? null;
      const pos = genAddressInZone(drv.zoneIdx);

      // Give 12 more ONLINE_READY drivers an active OPEN shift today (total 16 OPEN shifts today!)
      if (!activeShiftId && i < 16) {
        activeShiftId = makeUuid('5b1f8800', i + 1);
        const openStart = new Date(now.getTime() - randInt(35, 115) * 60 * 1000);
        shiftRows.push([
          activeShiftId, drv.id, formatSqlDateTime(openStart), null,
          'OPEN', 500000, pos.lat, pos.lng, 0, 0, null, null,
          formatSqlDateTime(openStart), nowStr,
        ]);
      }

      // 2 fresh GPS pings per active driver within last 90 seconds (today 01/12/2026!)
      const ping1 = new Date(now.getTime() - randInt(45, 95) * 1000);
      const ping2 = new Date(now.getTime() - randInt(5, 35) * 1000);
      const latNow = drv.id === driver01.id ? 10.8384 : pos.lat;
      const lngNow = drv.id === driver01.id ? 106.6782 : pos.lng;
      const batt = randInt(68, 98);
      trackingRows.push([makeUuid('7fac0000', trackSeq++), drv.id, activeShiftId, Number((latNow - 0.0008).toFixed(6)), Number((lngNow - 0.0006).toFixed(6)), Math.min(100, batt + 1), formatSqlDateTime(ping1), formatSqlDateTime(ping1)]);
      trackingRows.push([makeUuid('7fac0000', trackSeq++), drv.id, activeShiftId, latNow, lngNow, batt, formatSqlDateTime(ping2), formatSqlDateTime(ping2)]);
    }

    // ── Persist Operational Tables ──
    await batchInsert(
      conn,
      'orders',
      [
        'id', 'code', 'depot_id', 'driver_id', 'dispatcher_id', 'zone_id',
        'receiver_name', 'receiver_phone', 'delivery_address', 'latitude', 'longitude',
        'weight_kg', 'volume_m3', 'cod_amount', 'sender_name', 'sender_phone',
        'delivery_fee', 'notes', 'status', 'created_at', 'updated_at',
      ],
      orderRows,
    );
    await batchInsert(conn, 'order_status_histories', ['id', 'order_id', 'status', 'timestamp', 'note'], historyRows);
    await batchInsert(
      conn,
      'shifts',
      [
        'id', 'driver_id', 'start_time', 'end_time', 'status', 'starting_cash_cod',
        'current_latitude', 'current_longitude', 'cod_collected', 'cod_submitted',
        'reconciled_by', 'reconciled_at', 'created_at', 'updated_at',
      ],
      shiftRows,
    );
    await batchInsert(
      conn,
      'routes',
      [
        'id', 'depot_id', 'driver_id', 'shift_id', 'dispatcher_id', 'route_date',
        'total_distance_km', 'total_estimated_time_min', 'status', 'polyline',
        'start_time', 'end_time', 'created_at', 'updated_at',
      ],
      routeRows,
    );
    await batchInsert(conn, 'stops', ['id', 'route_id', 'order_id', 'sequence_no', 'arrived_at', 'status'], stopRows);
    await batchInsert(
      conn,
      'proof_of_deliveries',
      ['id', 'stop_id', 'photo_url', 'cod_collected', 'failure_reason', 'rescheduled_date', 'confirmed_at'],
      podRows,
    );
    await batchInsert(conn, 'tracking_logs', ['id', 'driver_id', 'shift_id', 'latitude', 'longitude', 'battery_level', 'timestamp', 'created_at'], trackingRows);

    // ── 8. password_resets (5 audit records) ──
    if (existingTables.has('password_resets')) {
      const prRows: SqlVal[][] = [
        'admin@smartexpress.vn', 'dieupoi01@smartexpress.vn', 'dispatcher1@smartexpress.vn', 'driver01@smartexpress.vn', 'driver02@smartexpress.vn',
      ].map((email, idx) => {
        const cr = new Date(now.getTime() - (idx + 1) * 3 * 24 * 3600 * 1000);
        const ex = new Date(cr.getTime() + 15 * 60 * 1000);
        return [makeUuid('9a550000', idx + 1), email, sha256Hex(`otp-${idx}`), sha256Hex(`tok-${idx}`), formatSqlDateTime(ex), 1, formatSqlDateTime(cr)];
      });
      await batchInsert(conn, 'password_resets', ['id', 'email', 'otp_hash', 'token_hash', 'expires_at', 'is_used', 'created_at'], prRows);
    }

    // ── 9. Auxiliary Tables (notifications & reports if present in DB) ──
    if (existingTables.has('notifications')) {
      const notifRows: SqlVal[][] = [];
      let nSeq = 1;
      const driverNotifs = [
        ['Phân tuyến mới Gò Vấp (12 điểm dừng)', 'Điều phối viên Tô Hoàng Thành vừa giao tuyến hôm nay gồm 12 điểm dừng tại Zone 01 - Quận Gò Vấp.', 'info'],
        ['Hoàn thành 6/12 điểm dừng', 'Bạn đã giao thành công 6 đơn và thu hộ 2.250.000đ COD trong ca hôm nay.', 'success'],
        ['Lưu ý điểm dừng #7 có COD 540.000đ', 'Đơn giao cho Đặng Quốc Cường (412 Nguyễn Oanh) cần thu hộ 540.000đ tiền mặt.', 'warning'],
        ['Đối soát ca trước thành công', 'Ca làm việc ngày hôm trước đã được duyệt đối soát khớp 100% số tiền COD.', 'success'],
        ['Bật định vị GPS nền ổn định', 'Tín hiệu GPS nền đang hoạt động tốt, pin còn trên 80%.', 'info'],
      ];
      for (const [title, msg, type] of driverNotifs) {
        notifRows.push([makeUuid('a0710000', nSeq++), driver01.id, title, msg, type, 0, nowStr]);
      }
      const dispNotifs = [
        ['5 Hub sẵn sàng chạy tối ưu VRP', 'Mỗi kho trong 5 Hub TP.HCM hiện có 16 đơn NEW nằm đúng đa giác GeoJSON cùng 4 tài xế sẵn sàng.', 'info'],
        ['Có ca chờ đối soát COD (PENDING_SETTLEMENT)', 'Hiện có các ca đã đóng chờ kế toán/điều phối viên xác nhận chốt quỹ COD, bao gồm ca có chênh lệch nhẹ.', 'warning'],
        ['Cảnh báo AI Z-Score ngày cao điểm', 'AI Analyst ghi nhận xu hướng tăng trưởng đơn hàng ổn định và dự báo cao điểm cuối tuần.', 'warning'],
        ['24/25 tài xế đang trực tuyến GPS', 'Bản đồ Live Tracking TP.HCM đang cập nhật tọa độ thời gian thực ổn định qua Socket.IO + Redis.', 'success'],
        ['Báo cáo đối soát tuần sẵn sàng xuất Excel', 'Dữ liệu 4 tab phân tích doanh thu, Top tài xế và Top khách hàng đã đồng bộ 90 ngày gần nhất.', 'info'],
      ];
      for (const [title, msg, type] of dispNotifs) {
        notifRows.push([makeUuid('a0710000', nSeq++), primaryDispatcher.id, title, msg, type, 0, nowStr]);
      }
      await batchInsert(conn, 'notifications', ['id', 'user_id', 'title', 'message', 'type', 'is_read', 'created_at'], notifRows);
    }

    if (existingTables.has('reports')) {
      const repRows: SqlVal[][] = [];
      for (let w = 12; w >= 1; w--) {
        const wEnd = new Date(now.getTime() - (w - 1) * 7 * 24 * 3600 * 1000);
        const wStart = new Date(wEnd.getTime() - 6 * 24 * 3600 * 1000);
        const tot = 65 + (12 - w) * 3;
        const ok = Math.round(tot * 0.88);
        repRows.push([makeUuid('fe900000', 13 - w), primaryDispatcher.id, formatSqlDate(wStart), formatSqlDate(wEnd), tot, ok, ok * 640000]);
      }
      await batchInsert(conn, 'reports', ['id', 'dispatcher_id', 'from_date', 'to_date', 'total_orders', 'successful_orders', 'total_cod_collected'], repRows);
    }

    await conn.query('SET FOREIGN_KEY_CHECKS = 1');

    // ── 10. Print SHOW TABLES COUNT(*) Report ──
    console.log('\n========================================================================');
    console.log('📊 VERIFICATION: SHOW TABLES — COUNT(*) FOR EVERY TABLE');
    console.log('========================================================================');
    let anyZero = false;
    for (const tbl of [...existingTables].sort()) {
      const [cRows] = await conn.query<RowDataPacket[]>(`SELECT COUNT(*) AS cnt FROM \`${tbl}\``);
      const cnt = Number(cRows[0].cnt);
      const status = cnt > 0 ? 'PASS' : 'FAIL (=0!)';
      if (cnt === 0) anyZero = true;
      console.log(`  [${status}] ${tbl.padEnd(26)} : ${cnt}`);
    }

    const [stRows] = await conn.query<RowDataPacket[]>('SELECT status, COUNT(*) AS cnt FROM orders GROUP BY status ORDER BY cnt DESC');
    console.log('\n📦 Orders by status:');
    for (const r of stRows) console.log(`  • ${String(r.status).padEnd(14)} : ${r.cnt}`);

    const [shRows] = await conn.query<RowDataPacket[]>('SELECT status, COUNT(*) AS cnt FROM shifts GROUP BY status ORDER BY cnt DESC');
    console.log('\n🕒 Shifts by status:');
    for (const r of shRows) console.log(`  • ${String(r.status).padEnd(20)} : ${r.cnt}`);

    if (anyZero) {
      throw new Error('One or more tables still have COUNT(*) = 0!');
    }
    console.log(`\n✅ Seed completed cleanly in ${((Date.now() - t0) / 1000).toFixed(2)}s!`);
  } finally {
    await conn.end();
  }

  await flushRedisIfConfigured();
}

main().catch((err) => {
  console.error('❌ Seed failed:', err);
  process.exit(1);
});
