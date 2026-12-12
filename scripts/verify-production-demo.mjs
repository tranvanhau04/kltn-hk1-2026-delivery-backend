/**
 * SmartExpress — Production Demo API & DB Verifier (PASS/FAIL Matrix)
 *
 * Usage:
 *   node scripts/verify-production-demo.mjs
 *   (Optional: set MYSQL_PUBLIC_URL to also include SHOW TABLES COUNT(*) check)
 */

const BASE = process.env.API_BASE_URL || 'https://kltn-hk1-2026-delivery-backend-production.up.railway.app/api';

const results = [];
function record(category, name, ok, detail) {
  results.push({ category, name, ok, detail });
  const tag = ok ? 'PASS' : 'FAIL';
  console.log(`[${tag}] [${category}] ${name} — ${detail}`);
}

async function api(method, path, { body, token } = {}) {
  const headers = { Accept: 'application/json' };
  if (body !== undefined) headers['Content-Type'] = 'application/json';
  if (token) headers['Authorization'] = `Bearer ${token}`;
  const res = await fetch(`${BASE}${path}`, {
    method,
    headers,
    body: body !== undefined ? JSON.stringify(body) : undefined,
  });
  let data = null;
  const text = await res.text();
  try { data = JSON.parse(text); } catch { data = text; }
  return { status: res.status, data };
}

async function login(email, password = '123456') {
  const r = await api('POST', '/auth/login', { body: { email, password } });
  const token = r.data?.access_token || r.data?.accessToken || r.data?.data?.access_token;
  const userId = r.data?.user?.id;
  return { status: r.status, token, userId };
}

async function run() {
  console.log('========================================================================');
  console.log(`🔍 VERIFYING PRODUCTION APIS: ${BASE}`);
  console.log('========================================================================\n');

  // 0. Optional DB SHOW TABLES verification if MYSQL_PUBLIC_URL provided
  if (process.env.MYSQL_PUBLIC_URL || process.env.DATABASE_URL) {
    const mysql = await import('mysql2/promise');
    const conn = await mysql.default.createConnection(process.env.MYSQL_PUBLIC_URL || process.env.DATABASE_URL);
    try {
      const [tblRows] = await conn.query('SHOW TABLES');
      const tables = tblRows.map((r) => String(Object.values(r)[0])).sort();
      for (const tbl of tables) {
        const [c] = await conn.query(`SELECT COUNT(*) AS cnt FROM \`${tbl}\``);
        const cnt = Number(c[0].cnt);
        record('DB', `TABLE ${tbl}`, cnt > 0, `COUNT(*) = ${cnt}`);
      }
    } finally {
      await conn.end();
    }
  }

  // 1. Login Accounts
  const admin = await login('admin@smartexpress.vn');
  record('AUTH', 'Login admin@smartexpress.vn', admin.status === 200 && !!admin.token, `HTTP ${admin.status}`);

  const disp = await login('dieupoi01@smartexpress.vn');
  record('AUTH', 'Login dieupoi01@smartexpress.vn', disp.status === 200 && !!disp.token, `HTTP ${disp.status}`);

  const drv = await login('driver01@smartexpress.vn');
  record('AUTH', 'Login driver01@smartexpress.vn', drv.status === 200 && !!drv.token, `HTTP ${drv.status}, id=${drv.userId}`);

  if (!disp.token || !drv.token || !admin.token) {
    console.error('❌ Cannot continue verification without valid login tokens.');
    process.exit(1);
  }

  // 2. Web Admin / Dispatcher APIs
  const dash = await api('GET', '/reports/dashboard', { token: disp.token });
  record(
    'WEB',
    'GET /reports/dashboard',
    dash.status === 200 && dash.data.totalOrders > 0 && dash.data.totalCOD > 0 && dash.data.successRate >= 80,
    `orders=${dash.data.totalOrders}, successRate=${dash.data.successRate}%, totalCOD=${dash.data.totalCOD}`,
  );

  // /reports/kpis for 7d (week), 30d (month), 90d (custom)
  const now = new Date();
  const d90 = new Date(now.getTime() - 89 * 24 * 3600 * 1000).toISOString().slice(0, 10);
  const d30 = new Date(now.getTime() - 29 * 24 * 3600 * 1000).toISOString().slice(0, 10);
  const d7 = new Date(now.getTime() - 6 * 24 * 3600 * 1000).toISOString().slice(0, 10);
  const today = now.toISOString().slice(0, 10);

  for (const [label, q] of [
    ['week (current)', '/reports/kpis?period=week'],
    ['month (current)', '/reports/kpis?period=month'],
    ['7d custom', `/reports/kpis?period=custom&startDate=${d7}&endDate=${today}`],
    ['30d custom', `/reports/kpis?period=custom&startDate=${d30}&endDate=${today}`],
    ['90d custom', `/reports/kpis?period=custom&startDate=${d90}&endDate=${today}`],
  ]) {
    const k = await api('GET', q, { token: disp.token });
    const shifts = k.data?.shiftOverview || [];
    record(
      'WEB',
      `GET /reports/kpis [${label}]`,
      k.status === 200 && k.data.totalOrders > 0 && k.data.totalCodCollected > 0 && shifts.length > 0,
      `orders=${k.data?.totalOrders}, cod=${k.data?.totalCodCollected}, shifts=${shifts.length}`,
    );
  }

  for (const days of [7, 30, 90]) {
    const an = await api('GET', `/reports/analytics?days=${days}`, { token: disp.token });
    const rev = an.data?.revenueReport?.summary?.totalGrossRevenue || 0;
    const td = an.data?.topDriversByRevenue?.length || 0;
    const tc = an.data?.topCustomersByOrders?.length || 0;
    record(
      'WEB',
      `GET /reports/analytics?days=${days}`,
      an.status === 200 && rev > 0 && td > 0 && tc > 0,
      `grossRevenue=${rev}, topDrivers=${td}, topCustomers=${tc}`,
    );
  }

  const ordStats = await api('GET', '/orders/stats/counts', { token: disp.token });
  const c = ordStats.data || {};
  const all6TabsOk = ['NEW', 'ASSIGNED', 'IN_TRANSIT', 'DELIVERED', 'FAILED', 'CANCELLED'].every((s) => Number(c[s] || 0) > 0);
  record('WEB', 'GET /orders/stats/counts (all 6 tabs)', ordStats.status === 200 && all6TabsOk, JSON.stringify(c));

  const ords = await api('GET', '/orders?page=1&limit=10', { token: disp.token });
  const ordList = Array.isArray(ords.data) ? ords.data : ords.data?.data || [];
  record('WEB', 'GET /orders', ords.status === 200 && ordList.length > 0, `items=${ordList.length}`);

  const drvs = await api('GET', '/drivers/all', { token: disp.token });
  const drvList = Array.isArray(drvs.data) ? drvs.data : drvs.data?.data || [];
  record('WEB', 'GET /drivers/all', drvs.status === 200 && drvList.length >= 20, `drivers=${drvList.length}`);

  const usrs = await api('GET', '/users?page=1&limit=50', { token: admin.token });
  const usrList = Array.isArray(usrs.data) ? usrs.data : usrs.data?.data || [];
  record('WEB', 'GET /users (Admin)', usrs.status === 200 && usrList.length >= 25, `users=${usrList.length}`);

  const zones = await api('GET', '/zones', { token: disp.token });
  const zoneList = Array.isArray(zones.data) ? zones.data : zones.data?.data || [];
  record('WEB', 'GET /zones', zones.status === 200 && zoneList.length >= 6, `zones=${zoneList.length}`);

  const live = await api('GET', '/tracking/live', { token: disp.token });
  const liveList = Array.isArray(live.data) ? live.data : live.data?.data || [];
  record('WEB', 'GET /tracking/live', live.status === 200 && liveList.length >= 15, `liveDrivers=${liveList.length}`);

  const ins = await api('GET', '/ai-analyst/insights?days=30', { token: disp.token });
  record(
    'WEB',
    'GET /ai-analyst/insights?days=30',
    ins.status === 200 && !!ins.data?.summary && !!ins.data?.forecast && (ins.data?.recommendations?.length || 0) > 0,
    `recommendations=${ins.data?.recommendations?.length || 0}`,
  );

  const chat = await api('POST', '/ai-analyst/chat', {
    token: disp.token,
    body: { message: 'So sánh doanh thu và sản lượng tháng trước với tháng này, tỷ lệ giao thành công hiện tại là bao nhiêu?' },
  });
  const replyText = chat.data?.reply || chat.data?.answer || chat.data?.message || '';
  record('WEB', 'POST /ai-analyst/chat', chat.status >= 200 && chat.status < 300 && String(replyText).length > 30, `replyLen=${String(replyText).length}`);

  // 3. Mobile Driver APIs (driver01@smartexpress.vn)
  const prof = await api('GET', '/auth/profile', { token: drv.token });
  record('MOB', 'GET /auth/profile', prof.status === 200 && prof.data?.email === 'driver01@smartexpress.vn', `role=${prof.data?.role}`);

  const acc = await api('GET', `/drivers/${drv.userId}/account-summary`, { token: drv.token });
  record('MOB', 'GET /drivers/:id/account-summary', acc.status === 200 && acc.data?.success === true, `user=${acc.data?.user?.fullName}`);

  const earn = await api('GET', `/drivers/${drv.userId}/earnings`, { token: drv.token });
  const dayNet = earn.data?.data?.day?.netEarnings || 0;
  const monNet = earn.data?.data?.month?.netEarnings || earn.data?.data?.week?.netEarnings || 0;
  record('MOB', 'GET /drivers/:id/earnings', earn.status === 200 && dayNet > 0, `dayNet=${dayNet}, weekOrMonthNet=${monNet}`);

  const hist = await api('GET', `/drivers/${drv.userId}/shift-history`, { token: drv.token });
  const histList = hist.data?.data || [];
  const closedCnt = histList.filter((s) => s.status === 'CLOSED').length;
  record('MOB', 'GET /drivers/:id/shift-history', hist.status === 200 && closedCnt >= 10, `total=${histList.length}, closed=${closedCnt}`);

  const fleet = await api('GET', `/drivers/${drv.userId}/fleet-info`, { token: drv.token });
  record('MOB', 'GET /drivers/:id/fleet-info', fleet.status === 200 && !!fleet.data?.driver?.licensePlate, `plate=${fleet.data?.driver?.licensePlate}`);

  const act = await api('GET', '/driver/active-route', { token: drv.token });
  const stops = act.data?.route?.stops || act.data?.stops || [];
  const pendingCnt = stops.filter((s) => s.status === 'PENDING' || s.status === 'ARRIVED').length;
  const doneCnt = stops.filter((s) => s.status === 'COMPLETED').length;
  const failCnt = stops.filter((s) => s.status === 'FAILED').length;
  record(
    'MOB',
    'GET /driver/active-route (3 sub-tabs)',
    act.status === 200 && pendingCnt >= 3 && doneCnt >= 5 && failCnt >= 1,
    `stops=${stops.length} (Cần giao=${pendingCnt}, Đã xong=${doneCnt}, Lỗi=${failCnt})`,
  );

  // Check sample POD photo returns HTTP 200 (not broken 404!)
  const doneStop = stops.find((s) => s.status === 'COMPLETED');
  if (doneStop?.id) {
    const det = await api('GET', `/stops/${doneStop.id}`, { token: drv.token });
    const photoUrl = det.data?.data?.pod?.photoUrl || det.data?.pod?.photoUrl || doneStop?.pod?.photoUrl;
    let imgStatus = 0;
    if (photoUrl && photoUrl.startsWith('http')) {
      const imgRes = await fetch(photoUrl, {
        method: 'GET',
        headers: { 'User-Agent': 'Mozilla/5.0 SmartExpressVerifier/1.0' },
      });
      imgStatus = imgRes.status;
    }
    record('MOB', 'POD Photo HTTP 200 Check', imgStatus === 200, `status=${imgStatus}, url=${photoUrl}`);
  }

  const shSum = await api('GET', '/driver/shift/summary', { token: drv.token });
  record('MOB', 'GET /driver/shift/summary', shSum.status === 200 && !!shSum.data?.activeShift, `status=${shSum.data?.shiftStatus}`);

  // Summary
  const passed = results.filter((r) => r.ok).length;
  const failed = results.length - passed;
  console.log('\n========================================================================');
  console.log(`🏁 SUMMARY: ${passed}/${results.length} PASSED, ${failed} FAILED`);
  console.log('========================================================================');
  if (failed > 0) process.exit(1);
}

run().catch((e) => {
  console.error('❌ Verification error:', e);
  process.exit(1);
});
