/* eslint-disable @typescript-eslint/no-explicit-any */
import 'dotenv/config';
import * as bcrypt from 'bcrypt';
import mysql from 'mysql2/promise';
import { v4 as uuidv4 } from 'uuid';

const HUB_1 = 'depot000-0000-0000-0000-000000000001'; // Hub 01 - Gò Vấp
const HUB_2 = 'depot000-0000-0000-0000-000000000002'; // Hub 02 - Bình Thạnh
const DEMO_CONFIRMED_PAYOUT = 'deff145a-aa36-4867-bf12-638eae810d88';

function mulberry32(seed: number): () => number {
  let t = seed >>> 0;
  return () => {
    t += 0x6d2b79f5;
    let r = Math.imul(t ^ (t >>> 15), 1 | t);
    r ^= r + Math.imul(r ^ (r >>> 7), 61 | r);
    return ((r ^ (r >>> 14)) >>> 0) / 4294967296;
  };
}

async function main() {
  const db = await mysql.createConnection({
    host: process.env.DB_HOST || '127.0.0.1',
    port: process.env.DB_PORT ? parseInt(process.env.DB_PORT, 10) : 3308,
    user: process.env.DB_USER || 'root',
    password: process.env.DB_PASSWORD || 'sapassword',
    database: process.env.DB_NAME || 'delivery_db',
  });

  // 1. Seed 2nd Dispatcher assigned to Hub 02 - Bình Thạnh (idempotent)
  const passwordHash = await bcrypt.hash('123456', 10);
  await db.query(
    `INSERT INTO users (id, full_name, email, phone, password_hash, role, depot_id, status)
     VALUES ('u0000000-0000-0000-0000-000000000099', 'Nguyễn Thị Bích Ngọc', 'dispatcher.bt@smartexpress.vn', '0900000099', ?, 'DISPATCHER', ?, 'ACTIVE')
     ON DUPLICATE KEY UPDATE depot_id = VALUES(depot_id), full_name = VALUES(full_name)`,
    [passwordHash, HUB_2],
  );
  console.log('[Phase 1] Seeded dispatcher.bt@smartexpress.vn -> Hub 02 - Bình Thạnh');

  // 2. Seed 45 realistic historical completed delivery stops across 6 routes for ETA training
  const [drivers]: any = await db.query(
    "SELECT user_id, depot_id, vehicle_type, max_weight_kg FROM drivers WHERE depot_id IN (?, ?) LIMIT 4",
    [HUB_1, HUB_2],
  );
  const [customers]: any = await db.query(
    "SELECT id FROM users WHERE role = 'CUSTOMER' LIMIT 2",
  );
  const customerId = customers[0]?.id ?? null;

  // Clean previous synthetic ETA seed if re-running
  await db.query("DELETE FROM stops WHERE id LIKE 'eta-seed-stop-%'");
  await db.query("DELETE FROM routes WHERE id LIKE 'eta-seed-route-%'");
  await db.query("DELETE FROM orders WHERE code LIKE 'SE-ETA-%'");

  const rng = mulberry32(20261222);
  const nowMs = Date.now();
  const totalStopsToSeed = 60;
  const stopsPerRoute = 5;
  const numRoutes = Math.ceil(totalStopsToSeed / stopsPerRoute);
  let seededStops = 0;

  for (let rIdx = 0; rIdx < numRoutes; rIdx++) {
    const driver = drivers[rIdx % drivers.length];
    const isVan =
      Number(driver.max_weight_kg) >= 500 ||
      String(driver.vehicle_type).toUpperCase().includes('VAN');
    const routeId = `eta-seed-route-${String(rIdx + 1).padStart(2, '0')}`;

    const daysAgo = 24 - rIdx * 2;
    const isMorningRush = rIdx % 2 === 0;
    const departDate = new Date(nowMs - daysAgo * 86400_000);
    // Morning rush 07:30 ICT (00:30 UTC) vs midday off-peak 11:00 ICT (04:00 UTC)
    departDate.setUTCHours(isMorningRush ? 0 : 4, isMorningRush ? 30 : 0, 0, 0);
    const routeDateStr = departDate.toISOString().slice(0, 10);

    const countInRoute = Math.min(stopsPerRoute, totalStopsToSeed - seededStops);
    const routeDistKm = Number((8 + countInRoute * 3.1 + rng() * 5).toFixed(2));
    const baseTotalMin = Number(((routeDistKm / 30) * 60 + countInRoute * 8).toFixed(2));

    await db.query(
      `INSERT INTO routes (id, depot_id, driver_id, route_date, total_distance_km, total_estimated_time_min, status, start_time, end_time, created_at)
       VALUES (?, ?, ?, ?, ?, ?, 'COMPLETED', ?, ?, ?)`,
      [
        routeId,
        driver.depot_id,
        driver.user_id,
        routeDateStr,
        routeDistKm,
        baseTotalMin,
        departDate,
        new Date(departDate.getTime() + (baseTotalMin + 45) * 60_000),
        departDate,
      ],
    );

    let cumulativeActualMin = 0;
    for (let sIdx = 1; sIdx <= countInRoute; sIdx++) {
      seededStops++;
      const orderId = `eta-seed-ord-${String(seededStops).padStart(3, '0')}`;
      const orderCode = `SE-ETA-${String(seededStops).padStart(3, '0')}`;
      const stopId = `eta-seed-stop-${String(seededStops).padStart(3, '0')}`;
      const weightKg = isVan ? Number((22 + rng() * 25).toFixed(2)) : Number((1 + rng() * 7).toFixed(2));
      const lat = 10.78 + rng() * 0.08;
      const lng = 106.64 + rng() * 0.08;

      const legBaselineMin = Number((5 + rng() * 9).toFixed(2));
      const rushFactor = isMorningRush ? 1.52 : 1.08;
      const recencyShift = daysAgo < 7 ? 1.1 : 1.0;
      const serviceMin = isVan ? 12 : 9.5;
      const legActualMin =
        recencyShift * (legBaselineMin * rushFactor + serviceMin) + (rng() - 0.5) * 3.5;
      cumulativeActualMin += Math.max(6, legActualMin);

      const plannedEtaMin = (isMorningRush ? 7 * 60 + 30 : 11 * 60) + Math.round(sIdx * (legBaselineMin + 8));
      const arrivedAt = new Date(departDate.getTime() + Math.round(cumulativeActualMin) * 60_000);
      const predictedEtaAt = new Date(departDate.getTime() + Math.round(sIdx * (legBaselineMin + 8)) * 60_000);

      await db.query(
        `INSERT INTO orders (
           id, code, customer_id, depot_id, pickup_depot_id, current_depot_id, driver_id,
           receiver_name, receiver_phone, delivery_address, latitude, longitude,
           weight_kg, volume_m3, cod_amount, delivery_fee, source, status, estimated_delivery_at, created_at, updated_at
         ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 'ONLINE', 'DELIVERED', ?, ?, ?)`,
        [
          orderId,
          orderCode,
          customerId,
          driver.depot_id,
          driver.depot_id,
          driver.depot_id,
          driver.user_id,
          `Khách Demo ETA #${seededStops}`,
          `0933000${String(seededStops).padStart(3, '0')}`,
          `${10 + seededStops} Quang Trung, Gò Vấp, TP.HCM`,
          lat,
          lng,
          weightKg,
          0.02,
          250000,
          25000,
          predictedEtaAt,
          departDate,
          arrivedAt,
        ],
      );

      await db.query(
        `INSERT INTO stops (id, route_id, order_id, sequence_no, arrived_at, planned_eta_min, predicted_eta_at, baseline_duration_min, eta_model_version, status)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, 'vrp-baseline-v1', 'COMPLETED')`,
        [
          stopId,
          routeId,
          orderId,
          sIdx,
          arrivedAt,
          plannedEtaMin,
          predictedEtaAt,
          Number((sIdx * legBaselineMin).toFixed(2)),
        ],
      );
    }
  }
  console.log(`[Phase 3] Seeded ${seededStops} historical completed stops across ${numRoutes} routes.`);

  // Update estimated_delivery_at on currently NEW orders so Public Tracking shows realistic ETA
  const etaPreview = new Date(Date.now() + 2 * 3600_000 + 15 * 60_000);
  await db.query(
    "UPDATE orders SET estimated_delivery_at = ? WHERE status IN ('NEW', 'ASSIGNED', 'IN_TRANSIT') AND estimated_delivery_at IS NULL",
    [etaPreview],
  );

  // 3. Seed realistic SePay webhook audit history (without touching DEMO02 CONFIRMED status!)
  const [paidPayoutRows]: any = await db.query(
    "SELECT id, code, net_payout_amount, bank_name, bank_account_no FROM cod_payouts WHERE status = 'PAID' LIMIT 1",
  );
  const paidPayout = paidPayoutRows[0];

  await db.query("DELETE FROM bank_transactions WHERE external_tx_id LIKE 'SEED-SP-%'");

  const txSeeds = [
    {
      provider: 'SEPAY',
      externalTxId: 'SEED-SP-MATCH-001',
      direction: 'OUT',
      amount: paidPayout ? Number(paidPayout.net_payout_amount) : 1250000,
      transferContent: paidPayout
        ? `SEPAYOUT ${paidPayout.code.replace(/[^A-Za-z0-9]/g, '').toUpperCase()} tat toan COD`
        : 'SEPAYOUT PO20261205DEMO01',
      accountNo: paidPayout?.bank_account_no ?? '0123456789',
      gateway: paidPayout?.bank_name ?? 'Vietcombank',
      transactionAt: new Date(nowMs - 3 * 3600_000),
      matchedType: paidPayout ? 'COD_PAYOUT' : null,
      matchedId: paidPayout?.id ?? null,
      status: 'MATCHED',
      errorNote: null,
    },
    {
      provider: 'SEPAY',
      externalTxId: 'SEED-SP-MISMATCH-002',
      direction: 'OUT',
      amount: 900000,
      transferContent: 'SEPAYOUT PO20261205DEMO02 chuyen thieu',
      accountNo: '1903556677882',
      gateway: 'Techcombank',
      transactionAt: new Date(nowMs - 2 * 3600_000),
      matchedType: 'COD_PAYOUT',
      matchedId: DEMO_CONFIRMED_PAYOUT,
      status: 'AMOUNT_MISMATCH',
      errorNote: 'Sai lệch số tiền: nhận 900.000 VNĐ nhưng phiếu chi PO-20261205-DEMO02 yêu cầu 976.000 VNĐ.',
    },
    {
      provider: 'SEPAY',
      externalTxId: 'SEED-SP-DUP-003',
      direction: 'OUT',
      amount: paidPayout ? Number(paidPayout.net_payout_amount) : 1250000,
      transferContent: paidPayout
        ? `SEPAYOUT ${paidPayout.code.replace(/[^A-Za-z0-9]/g, '').toUpperCase()} (replay)`
        : 'SEPAYOUT PO20261205DEMO01 (replay)',
      accountNo: paidPayout?.bank_account_no ?? '0123456789',
      gateway: paidPayout?.bank_name ?? 'Vietcombank',
      transactionAt: new Date(nowMs - 110 * 60_000),
      matchedType: paidPayout ? 'COD_PAYOUT' : null,
      matchedId: paidPayout?.id ?? null,
      status: 'DUPLICATE',
      errorNote: 'Webhook trùng lặp mã giao dịch, đã bỏ qua an toàn (idempotent).',
    },
    {
      provider: 'SEPAY',
      externalTxId: 'SEED-SP-UNMATCH-004',
      direction: 'IN',
      amount: 350000,
      transferContent: 'Nguyen Van A chuyen tien van chuyen T12',
      accountNo: '0908887776',
      gateway: 'MBBank',
      transactionAt: new Date(nowMs - 65 * 60_000),
      matchedType: null,
      matchedId: null,
      status: 'UNMATCHED',
      errorNote: 'Không tìm thấy mã đối soát hợp lệ (SEPAYOUT <code>) trong nội dung chuyển khoản.',
    },
    {
      provider: 'MOCK',
      externalTxId: 'SEED-SP-FAIL-005',
      direction: 'OUT',
      amount: 500000,
      transferContent: 'SEPAYOUT PO20261201CANCELLED',
      accountNo: '9988776655',
      gateway: 'ACB',
      transactionAt: new Date(nowMs - 25 * 60_000),
      matchedType: null,
      matchedId: null,
      status: 'FAILED',
      errorNote: 'Không tìm thấy phiếu chi PO20261201CANCELLED ở trạng thái CONFIRMED.',
    },
  ];

  for (const tx of txSeeds) {
    await db.query(
      `INSERT INTO bank_transactions (
         id, provider, external_tx_id, direction, amount, transfer_content, account_no, gateway,
         transaction_at, raw_payload, matched_type, matched_id, status, error_note
       ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      [
        uuidv4(),
        tx.provider,
        tx.externalTxId,
        tx.direction,
        tx.amount,
        tx.transferContent,
        tx.accountNo,
        tx.gateway,
        tx.transactionAt,
        JSON.stringify({ referenceCode: tx.externalTxId, content: tx.transferContent, transferAmount: tx.amount }),
        tx.matchedType,
        tx.matchedId,
        tx.status,
        tx.errorNote,
      ],
    );
  }
  console.log(`[Phase 4] Seeded ${txSeeds.length} bank_transactions audit rows.`);

  await db.end();
}

main().catch((err) => {
  console.error('Seed failed:', err);
  process.exit(1);
});
