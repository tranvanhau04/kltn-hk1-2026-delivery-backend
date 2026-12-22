import { PureCvrpDepot, PureCvrpStop, PureCvrpVehicle, VRP_CONFIG } from '../pure-cvrp.solver';
import { CostMatrix } from '../strategies/distance-matrix.strategy.interface';

export interface BenchmarkRoute {
  vehicle: PureCvrpVehicle;
  /** Node indices in costMatrix (1..N; 0 is depot) */
  nodeIndices: number[];
  totalDistanceKm: number;
  totalEstimatedTimeMin: number;
  totalWeightKg: number;
  totalVolumeM3: number;
  fuelLiters: number;
  fuelCostVnd: number;
  twViolations: number;
}

export interface BenchmarkRunMetrics {
  algorithm: string;
  datasetName: string;
  seed: number;
  totalOrders: number;
  assignedOrders: number;
  unassignedOrders: number;
  assignmentRatePct: number;
  vehiclesUsed: number;
  vehiclesAvailable: number;
  totalDistanceKm: number;
  totalFuelLiters: number;
  totalFuelCostVnd: number;
  avgRouteDistanceKm: number;
  stopCountStdDev: number;
  weightStdDevKg: number;
  timeWindowViolations: number;
  runtimeMs: number;
}

export interface BenchmarkScenario {
  name: string;
  numOrders: number;
  numMotorbikes: number;
  numVans: number;
  radiusKm: number;
  withTimeWindows: boolean;
}

export interface BenchmarkDataset {
  name: string;
  seed: number;
  depot: PureCvrpDepot;
  stops: PureCvrpStop[];
  vehicles: PureCvrpVehicle[];
  costMatrix: CostMatrix;
}

/** Deterministic PRNG (Mulberry32) so thesis experiments are 100% reproducible. */
export function mulberry32(seed: number): () => number {
  let t = seed >>> 0;
  return () => {
    t += 0x6d2b79f5;
    let r = Math.imul(t ^ (t >>> 15), 1 | t);
    r ^= r + Math.imul(r ^ (r >>> 7), 61 | r);
    return ((r ^ (r >>> 14)) >>> 0) / 4294967296;
  };
}

export function isVan(v: PureCvrpVehicle): boolean {
  return (
    Number(v.maxWeightKg) >= 500 ||
    v.vehicleType.toUpperCase().includes('VAN') ||
    v.vehicleType.toUpperCase().includes('TRUCK')
  );
}

export function isHeavy(s: PureCvrpStop): boolean {
  return (
    Number(s.weightKg) > VRP_CONFIG.HEAVY_WEIGHT_THRESHOLD_KG ||
    Number(s.volumeM3 ?? 0) > VRP_CONFIG.HEAVY_VOLUME_THRESHOLD_M3
  );
}

export function calcFuel(
  distKm: number,
  vehicle: PureCvrpVehicle,
): { liters: number; costVnd: number } {
  const van = isVan(vehicle);
  const rate = van
    ? VRP_CONFIG.VAN_FUEL_RATE_L_PER_100KM
    : VRP_CONFIG.MOTORBIKE_FUEL_RATE_L_PER_100KM;
  const price = van ? VRP_CONFIG.DIESEL_PRICE_VND : VRP_CONFIG.GASOLINE_PRICE_VND;
  const liters = (distKm * rate) / 100;
  return { liters, costVnd: liters * price };
}

export function stdDev(values: number[]): number {
  if (values.length <= 1) return 0;
  const mean = values.reduce((a, b) => a + b, 0) / values.length;
  const variance = values.reduce((a, b) => a + (b - mean) ** 2, 0) / values.length;
  return Math.sqrt(variance);
}

export function evaluateRoute(
  vehicle: PureCvrpVehicle,
  nodeIndices: number[],
  stops: PureCvrpStop[],
  costMatrix: CostMatrix,
  serviceTimeMin = 8,
  departureMin = 7 * 60,
): BenchmarkRoute {
  let dist = 0;
  let dur = 0;
  let prev = 0;
  let time = departureMin;
  let twViolations = 0;
  let weight = 0;
  let volume = 0;

  for (const ni of nodeIndices) {
    const stop = stops[ni - 1];
    dist += costMatrix.distKm(prev, ni);
    const travelMin = costMatrix.durMin(prev, ni);
    dur += travelMin;
    time += travelMin;
    if (stop.timeWindowEnd !== undefined && time > stop.timeWindowEnd) {
      twViolations += 1;
    }
    time = Math.max(time, stop.timeWindowStart ?? 0) + serviceTimeMin;
    weight += Number(stop.weightKg);
    volume += Number(stop.volumeM3 ?? 0);
    prev = ni;
  }

  if (nodeIndices.length > 0) {
    dist += costMatrix.distKm(prev, 0);
    dur += costMatrix.durMin(prev, 0);
  }

  const totalTime = dur + nodeIndices.length * serviceTimeMin;
  const fuel = calcFuel(dist, vehicle);

  return {
    vehicle,
    nodeIndices,
    totalDistanceKm: dist,
    totalEstimatedTimeMin: totalTime,
    totalWeightKg: weight,
    totalVolumeM3: volume,
    fuelLiters: fuel.liters,
    fuelCostVnd: fuel.costVnd,
    twViolations,
  };
}

export function summarizeMetrics(
  algorithm: string,
  dataset: BenchmarkDataset,
  routes: BenchmarkRoute[],
  runtimeMs: number,
): BenchmarkRunMetrics {
  const activeRoutes = routes.filter((r) => r.nodeIndices.length > 0);
  const assignedOrders = activeRoutes.reduce((s, r) => s + r.nodeIndices.length, 0);
  const totalOrders = dataset.stops.length;
  const unassignedOrders = Math.max(0, totalOrders - assignedOrders);
  const totalDistanceKm = activeRoutes.reduce((s, r) => s + r.totalDistanceKm, 0);
  const totalFuelLiters = activeRoutes.reduce((s, r) => s + r.fuelLiters, 0);
  const totalFuelCostVnd = activeRoutes.reduce((s, r) => s + r.fuelCostVnd, 0);
  const twViolations = activeRoutes.reduce((s, r) => s + r.twViolations, 0);

  return {
    algorithm,
    datasetName: dataset.name,
    seed: dataset.seed,
    totalOrders,
    assignedOrders,
    unassignedOrders,
    assignmentRatePct: totalOrders > 0 ? round2((assignedOrders / totalOrders) * 100) : 100,
    vehiclesUsed: activeRoutes.length,
    vehiclesAvailable: dataset.vehicles.length,
    totalDistanceKm: round2(totalDistanceKm),
    totalFuelLiters: round2(totalFuelLiters),
    totalFuelCostVnd: Math.round(totalFuelCostVnd),
    avgRouteDistanceKm: activeRoutes.length > 0 ? round2(totalDistanceKm / activeRoutes.length) : 0,
    stopCountStdDev: round2(stdDev(activeRoutes.map((r) => r.nodeIndices.length))),
    weightStdDevKg: round2(stdDev(activeRoutes.map((r) => r.totalWeightKg))),
    timeWindowViolations: twViolations,
    runtimeMs: round2(runtimeMs),
  };
}

export function round2(v: number): number {
  return Math.round(v * 100) / 100;
}
