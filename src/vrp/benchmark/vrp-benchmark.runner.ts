import { PureCvrpDepot, PureCvrpSolver, PureCvrpStop, PureCvrpVehicle } from '../pure-cvrp.solver';
import { HaversineFallbackStrategy } from '../strategies/haversine-fallback.strategy';
import {
  solveClarkeWrightSavings,
  solveNearestNeighborOnly,
  solveSequentialRoundRobin,
} from './vrp-baselines';
import {
  BenchmarkDataset,
  BenchmarkRoute,
  BenchmarkRunMetrics,
  BenchmarkScenario,
  evaluateRoute,
  mulberry32,
  round2,
  stdDev,
  summarizeMetrics,
} from './vrp-benchmark.types';

/** Default Hub depot in Go Vap / Ho Chi Minh City (matches existing SmartExpress test coordinates). */
export const DEFAULT_BENCHMARK_DEPOT: PureCvrpDepot = {
  id: 'depot-hcm-gv',
  name: 'Hub Gò Vấp (TP.HCM)',
  latitude: 10.8388,
  longitude: 106.6653,
};

export const DEFAULT_BENCHMARK_SCENARIOS: BenchmarkScenario[] = [
  {
    name: 'Small-20',
    numOrders: 20,
    numMotorbikes: 3,
    numVans: 1,
    radiusKm: 8,
    withTimeWindows: true,
  },
  {
    name: 'Medium-50',
    numOrders: 50,
    numMotorbikes: 5,
    numVans: 2,
    radiusKm: 12,
    withTimeWindows: true,
  },
  {
    name: 'Large-100',
    numOrders: 100,
    numMotorbikes: 8,
    numVans: 3,
    radiusKm: 15,
    withTimeWindows: true,
  },
  {
    name: 'XL-150',
    numOrders: 150,
    numMotorbikes: 10,
    numVans: 4,
    radiusKm: 18,
    withTimeWindows: false,
  },
];

export interface AggregatedAlgorithmSummary {
  datasetName: string;
  algorithm: string;
  runs: number;
  distanceMeanKm: number;
  distanceStdKm: number;
  distanceVsSequentialPct: number;
  distanceVsNearestNeighborPct: number;
  fuelCostMeanVnd: number;
  vehiclesUsedMean: number;
  stopCountStdDevMean: number;
  assignmentRateMeanPct: number;
  twViolationsMean: number;
  runtimeMeanMs: number;
}

/**
 * Generates a reproducible synthetic HCMC urban dataset with clustered demand pockets
 * (realistic multi-district delivery dispersion), mixed package weights, and optional time windows.
 */
export function generateSyntheticDataset(
  scenario: BenchmarkScenario,
  seed: number,
  depot: PureCvrpDepot = DEFAULT_BENCHMARK_DEPOT,
): BenchmarkDataset {
  const rng = mulberry32(seed);
  const haversine = new HaversineFallbackStrategy();

  // Create 4-6 district-like cluster centers around the Hub
  const numCenters = Math.min(6, Math.max(3, Math.floor(scenario.numOrders / 20) + 2));
  const centers: Array<{ lat: number; lng: number }> = [];
  for (let c = 0; c < numCenters; c++) {
    const angle = (c / numCenters) * 2 * Math.PI + (rng() - 0.5) * 0.4;
    const distKm = scenario.radiusKm * (0.35 + rng() * 0.55);
    centers.push({
      lat: depot.latitude + (distKm * Math.sin(angle)) / 111.32,
      lng:
        depot.longitude +
        (distKm * Math.cos(angle)) / (111.32 * Math.cos((depot.latitude * Math.PI) / 180)),
    });
  }

  const stops: PureCvrpStop[] = [];
  for (let i = 0; i < scenario.numOrders; i++) {
    const center = centers[Math.floor(rng() * centers.length)];
    const spreadKm = 1.2 + rng() * 2.5;
    const theta = rng() * 2 * Math.PI;
    const lat = center.lat + (spreadKm * Math.sin(theta)) / 111.32;
    const lng =
      center.lng +
      (spreadKm * Math.cos(theta)) / (111.32 * Math.cos((depot.latitude * Math.PI) / 180));

    // ~15% heavy parcels (>20kg) requiring van/truck
    const isHeavyOrder = rng() < 0.15;
    const weightKg = isHeavyOrder ? round2(22 + rng() * 35) : round2(0.5 + rng() * 9.5);
    const volumeM3 = isHeavyOrder ? round2(0.2 + rng() * 0.25) : round2(0.005 + rng() * 0.04);

    let timeWindowStart: number | undefined;
    let timeWindowEnd: number | undefined;
    if (scenario.withTimeWindows) {
      // Generous urban delivery slots (07:30-12:00, 09:00-15:00, or 10:00-18:00)
      const slot = Math.floor(rng() * 3);
      if (slot === 0) {
        timeWindowStart = 7 * 60 + 30;
        timeWindowEnd = 13 * 60;
      } else if (slot === 1) {
        timeWindowStart = 8 * 60 + 30;
        timeWindowEnd = 16 * 60;
      } else {
        timeWindowStart = 9 * 60;
        timeWindowEnd = 19 * 60;
      }
    }

    stops.push({
      id: `stop-${seed}-${i + 1}`,
      code: `ORD-${i + 1}`,
      latitude: lat,
      longitude: lng,
      weightKg,
      volumeM3,
      timeWindowStart,
      timeWindowEnd,
    });
  }

  const vehicles: PureCvrpVehicle[] = [];
  for (let m = 0; m < scenario.numMotorbikes; m++) {
    vehicles.push({
      driverId: `bike-${m + 1}`,
      vehicleType: 'MOTORBIKE',
      maxWeightKg: 80,
      maxVolumeM3: 0.6,
    });
  }
  for (let v = 0; v < scenario.numVans; v++) {
    vehicles.push({
      driverId: `van-${v + 1}`,
      vehicleType: 'VAN_500KG',
      maxWeightKg: 500,
      maxVolumeM3: 4.0,
    });
  }

  const nodes = [
    { lat: depot.latitude, lng: depot.longitude },
    ...stops.map((s) => ({ lat: s.latitude, lng: s.longitude })),
  ];
  const costMatrix = haversine.createSyncMatrix(nodes);

  return { name: scenario.name, seed, depot, stops, vehicles, costMatrix };
}

/**
 * Evaluates the production PureCvrpSolver on the exact same CostMatrix & inputs as baselines.
 */
export async function runProposedSolver(
  dataset: BenchmarkDataset,
  solver: PureCvrpSolver,
): Promise<BenchmarkRunMetrics> {
  const stopIdxById = new Map(dataset.stops.map((s, idx) => [s.id, idx + 1]));
  const vehicleById = new Map(dataset.vehicles.map((v) => [v.driverId, v]));

  const start = performance.now();
  const res = await solver.solve(dataset.depot, dataset.stops, dataset.vehicles, {
    segregateHeavyOrders: true,
    enforceVolumeInPacking: false,
    fetchRouteGeometry: false,
    costMatrix: dataset.costMatrix,
  });
  const elapsedMs = performance.now() - start;

  const evaluated: BenchmarkRoute[] = res.routes.map((r) => {
    const vehicle = vehicleById.get(r.driverId)!;
    const nodeIndices = r.stops.map((s) => stopIdxById.get(s.stopId)!).filter(Boolean);
    return evaluateRoute(vehicle, nodeIndices, dataset.stops, dataset.costMatrix);
  });

  return summarizeMetrics('Proposed (K-Means++ + 2-opt + LS)', dataset, evaluated, elapsedMs);
}

/**
 * Runs all scenarios × seeds across all algorithms and computes aggregated comparison statistics.
 */
export async function runFullVrpBenchmark(
  scenarios: BenchmarkScenario[] = DEFAULT_BENCHMARK_SCENARIOS,
  seeds: number[] = [42, 101, 202, 303, 404],
): Promise<{
  runs: BenchmarkRunMetrics[];
  summary: AggregatedAlgorithmSummary[];
  markdownReport: string;
}> {
  const solver = new PureCvrpSolver();
  const runs: BenchmarkRunMetrics[] = [];

  for (const scenario of scenarios) {
    for (const seed of seeds) {
      const dataset = generateSyntheticDataset(scenario, seed);
      runs.push(solveSequentialRoundRobin(dataset));
      runs.push(solveNearestNeighborOnly(dataset));
      runs.push(solveClarkeWrightSavings(dataset));
      runs.push(await runProposedSolver(dataset, solver));
    }
  }

  const summary: AggregatedAlgorithmSummary[] = [];
  const algorithms = [
    'Sequential Round-Robin',
    'Nearest Neighbor Only',
    'Clarke-Wright Savings',
    'Proposed (K-Means++ + 2-opt + LS)',
  ];

  for (const scenario of scenarios) {
    const scenarioRuns = runs.filter((r) => r.datasetName === scenario.name);
    const seqMean = mean(
      scenarioRuns
        .filter((r) => r.algorithm === 'Sequential Round-Robin')
        .map((r) => r.totalDistanceKm),
    );
    const nnMean = mean(
      scenarioRuns
        .filter((r) => r.algorithm === 'Nearest Neighbor Only')
        .map((r) => r.totalDistanceKm),
    );

    for (const alg of algorithms) {
      const algRuns = scenarioRuns.filter((r) => r.algorithm === alg);
      const distMean = mean(algRuns.map((r) => r.totalDistanceKm));
      summary.push({
        datasetName: scenario.name,
        algorithm: alg,
        runs: algRuns.length,
        distanceMeanKm: round2(distMean),
        distanceStdKm: round2(stdDev(algRuns.map((r) => r.totalDistanceKm))),
        distanceVsSequentialPct: seqMean > 0 ? round2(((distMean - seqMean) / seqMean) * 100) : 0,
        distanceVsNearestNeighborPct: nnMean > 0 ? round2(((distMean - nnMean) / nnMean) * 100) : 0,
        fuelCostMeanVnd: Math.round(mean(algRuns.map((r) => r.totalFuelCostVnd))),
        vehiclesUsedMean: round2(mean(algRuns.map((r) => r.vehiclesUsed))),
        stopCountStdDevMean: round2(mean(algRuns.map((r) => r.stopCountStdDev))),
        assignmentRateMeanPct: round2(mean(algRuns.map((r) => r.assignmentRatePct))),
        twViolationsMean: round2(mean(algRuns.map((r) => r.timeWindowViolations))),
        runtimeMeanMs: round2(mean(algRuns.map((r) => r.runtimeMs))),
      });
    }
  }

  return {
    runs,
    summary,
    markdownReport: formatBenchmarkMarkdown(summary, seeds),
  };
}

function mean(vals: number[]): number {
  if (vals.length === 0) return 0;
  return vals.reduce((a, b) => a + b, 0) / vals.length;
}

export function formatBenchmarkMarkdown(
  summary: AggregatedAlgorithmSummary[],
  seeds: number[],
): string {
  const lines: string[] = [
    '# Báo cáo thực nghiệm đánh giá định tuyến VRP (SmartExpress)',
    '',
    `- Ma trận khoảng cách chung: **Haversine × 1.35 (30 km/h urban)** cho tất cả thuật toán.`,
    `- Số lần chạy lặp mỗi kịch bản: **${seeds.length}** seeds (\`${seeds.join(', ')}\`).`,
    `- Đơn vị: quãng đường trung bình ± độ lệch chuẩn (km), âm (%) là giảm so với baseline.`,
    '',
    '| Kịch bản | Thuật toán | Quãng đường (km) | vs Sequential | vs NN | Chi phí NL (VNĐ) | Số xe | Độ lệch tải (stops σ) | Gán thành công | Vi phạm TW | Thời gian chạy (ms) |',
    '|---|---|---:|---:|---:|---:|---:|---:|---:|---:|---:|',
  ];

  for (const row of summary) {
    lines.push(
      `| ${row.datasetName} | ${row.algorithm} | ${row.distanceMeanKm} ± ${row.distanceStdKm} | ${row.distanceVsSequentialPct > 0 ? '+' : ''}${row.distanceVsSequentialPct}% | ${row.distanceVsNearestNeighborPct > 0 ? '+' : ''}${row.distanceVsNearestNeighborPct}% | ${row.fuelCostMeanVnd.toLocaleString('vi-VN')} | ${row.vehiclesUsedMean} | ${row.stopCountStdDevMean} | ${row.assignmentRateMeanPct}% | ${row.twViolationsMean} | ${row.runtimeMeanMs} |`,
    );
  }

  return lines.join('\n') + '\n';
}

export function formatBenchmarkCsv(summary: AggregatedAlgorithmSummary[]): string {
  const header = [
    'datasetName',
    'algorithm',
    'runs',
    'distanceMeanKm',
    'distanceStdKm',
    'distanceVsSequentialPct',
    'distanceVsNearestNeighborPct',
    'fuelCostMeanVnd',
    'vehiclesUsedMean',
    'stopCountStdDevMean',
    'assignmentRateMeanPct',
    'twViolationsMean',
    'runtimeMeanMs',
  ].join(',');

  const rows = summary.map((r) =>
    [
      r.datasetName,
      `"${r.algorithm}"`,
      r.runs,
      r.distanceMeanKm,
      r.distanceStdKm,
      r.distanceVsSequentialPct,
      r.distanceVsNearestNeighborPct,
      r.fuelCostMeanVnd,
      r.vehiclesUsedMean,
      r.stopCountStdDevMean,
      r.assignmentRateMeanPct,
      r.twViolationsMean,
      r.runtimeMeanMs,
    ].join(','),
  );
  return [header, ...rows].join('\n') + '\n';
}
