import * as fs from 'fs';
import * as path from 'path';
import {
  computeEtaMetrics,
  EtaTrainingSample,
  fitRidgeEtaModel,
  predictBaselineDurationMin,
  predictEtaDurationMin,
} from '../src/eta/eta-regression.model';

function mulberry32(seed: number): () => number {
  let t = seed >>> 0;
  return () => {
    t += 0x6d2b79f5;
    let r = Math.imul(t ^ (t >>> 15), 1 | t);
    r ^= r + Math.imul(r ^ (r >>> 7), 61 | r);
    return ((r ^ (r >>> 14)) >>> 0) / 4294967296;
  };
}

/**
 * Generates synthetic urban delivery logs simulating rush-hour slowdown & seasonal traffic shift
 * (clearly labelled as SIMULATION in the generated thesis report).
 */
function buildSimulatedDataset(n = 400, seed = 2026): EtaTrainingSample[] {
  const rng = mulberry32(seed);
  const startMs = new Date('2026-09-01T00:00:00Z').getTime();
  const samples: EtaTrainingSample[] = [];

  for (let i = 0; i < n; i++) {
    const distanceKm = 1.5 + rng() * 16;
    const baselineDurationMin = (distanceKm / 30) * 60;
    const sequenceNo = 1 + Math.floor(rng() * 14);
    const isRushHour = rng() < 0.4;
    const isWeekend = rng() < 0.25;
    const isVan = rng() < 0.22;
    const weightKg = isVan ? 20 + rng() * 45 : 0.8 + rng() * 10;

    // Slight traffic regime shift in recent weeks to showcase recency weighting
    const progress = i / n;
    const congestionMultiplier =
      (isRushHour ? 1.52 : 1.1) * (isWeekend ? 0.9 : 1.0) * (progress > 0.65 ? 1.12 : 1.0);
    const servicePerStop = isVan ? 11.5 : 9.2;
    const gaussianNoise = (rng() + rng() + rng() - 1.5) * 6;

    const actualDurationMin = Math.max(
      4,
      baselineDurationMin * congestionMultiplier + sequenceNo * servicePerStop + gaussianNoise,
    );

    samples.push({
      features: {
        baselineDurationMin,
        distanceKm,
        sequenceNo,
        isRushHour,
        isWeekend,
        isVan,
        weightKg,
      },
      actualDurationMin,
      observedAt: new Date(startMs + i * 3600_000 * 4),
    });
  }
  return samples;
}

function main() {
  const samples = buildSimulatedDataset(400, 2026);
  const splitIdx = Math.floor(samples.length * 0.8);
  const train = samples.slice(0, splitIdx);
  const test = samples.slice(splitIdx);
  const actuals = test.map((s) => s.actualDurationMin);

  const baselineMetrics = computeEtaMetrics(
    actuals,
    test.map((s) => predictBaselineDurationMin(s.features)),
  );

  const ridgeWeights = fitRidgeEtaModel(train, { lambda: 1.0 });
  const ridgeMetrics = computeEtaMetrics(
    actuals,
    test.map((s) => predictEtaDurationMin(ridgeWeights, s.features)),
  );

  const weightedWeights = fitRidgeEtaModel(train, { lambda: 1.0, decayPerDay: 0.05 });
  const weightedMetrics = computeEtaMetrics(
    actuals,
    test.map((s) => predictEtaDurationMin(weightedWeights, s.features)),
  );

  const report = [
    '# Báo cáo đánh giá mô hình dự báo ETA (SmartExpress)',
    '',
    '> **Lưu ý khoa học:** Do CSDL thực tế hiện chưa đủ bản ghi `stops.arrived_at`, thực nghiệm dưới đây chạy trên **dữ liệu mô phỏng giao thông đô thị TP.HCM** (400 mẫu, chia 80/20 theo trình tự thời gian, có dịch chuyển mật độ giao thông giai đoạn sau). Khi triển khai production đủ ≥ 30 mẫu thực tế, chạy `POST /api/eta/train` để huấn luyện lại từ dữ liệu thật.',
    '',
    `- Tập train: **${train.length}** mẫu | Tập test (hold-out): **${test.length}** mẫu`,
    '',
    '| Mô hình | MAE (phút) | RMSE (phút) | MAPE (%) | Đạt cửa sổ ±15 phút |',
    '|---|---:|---:|---:|---:|',
    `| Baseline (Haversine/OSRM + 8p/điểm) | ${baselineMetrics.maeMin} | ${baselineMetrics.rmseMin} | ${baselineMetrics.mapePct}% | ${baselineMetrics.within15MinPct}% |`,
    `| Ridge Regression (λ = 1.0) | ${ridgeMetrics.maeMin} | ${ridgeMetrics.rmseMin} | ${ridgeMetrics.mapePct}% | ${ridgeMetrics.within15MinPct}% |`,
    `| Weighted Ridge Regression (λ = 1.0, decay = 0.05/ngày) | ${weightedMetrics.maeMin} | ${weightedMetrics.rmseMin} | ${weightedMetrics.mapePct}% | ${weightedMetrics.within15MinPct}% |`,
    '',
  ].join('\n');

  const outDir = path.resolve(__dirname, '..', 'benchmark-results');
  fs.mkdirSync(outDir, { recursive: true });
  fs.writeFileSync(path.join(outDir, 'eta-report.md'), report, 'utf8');
  fs.writeFileSync(
    path.join(outDir, 'eta-summary.json'),
    JSON.stringify({ mode: 'SIMULATION', train: train.length, test: test.length, baselineMetrics, ridgeMetrics, weightedMetrics }, null, 2),
    'utf8',
  );

  console.log(report);
  console.log(`Saved ETA evaluation outputs to: ${outDir}`);
}

main();
