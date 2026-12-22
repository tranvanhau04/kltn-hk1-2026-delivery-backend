import { VRP_CONFIG } from '../pure-cvrp.solver';
import {
  BenchmarkDataset,
  BenchmarkRoute,
  BenchmarkRunMetrics,
  evaluateRoute,
  isHeavy,
  isVan,
  summarizeMetrics,
} from './vrp-benchmark.types';

/**
 * Baseline 1: Sequential Round-Robin (simulates manual dispatching without geographic optimization).
 * Respects vehicle weight, volume, heavy-order segregation, and max stops per vehicle.
 */
export function solveSequentialRoundRobin(dataset: BenchmarkDataset): BenchmarkRunMetrics {
  const start = performance.now();
  const { stops, vehicles, costMatrix } = dataset;

  const bins = vehicles.map((vehicle) => ({
    vehicle,
    nodeIndices: [] as number[],
    weight: 0,
    volume: 0,
  }));

  let cursor = 0;
  for (let i = 0; i < stops.length; i++) {
    const nodeIdx = i + 1;
    const stop = stops[i];
    const w = Number(stop.weightKg);
    const v = Number(stop.volumeM3 ?? 0);
    const heavy = isHeavy(stop);

    for (let attempt = 0; attempt < bins.length; attempt++) {
      const idx = (cursor + attempt) % bins.length;
      const bin = bins[idx];
      if (heavy && !isVan(bin.vehicle)) continue;
      if (bin.nodeIndices.length >= VRP_CONFIG.MAX_STOPS_PER_VEHICLE) continue;
      if (bin.weight + w > Number(bin.vehicle.maxWeightKg) + 0.001) continue;
      const maxVol = Number(bin.vehicle.maxVolumeM3 ?? 0);
      if (maxVol > 0 && bin.volume + v > maxVol + 0.0001) continue;

      bin.nodeIndices.push(nodeIdx);
      bin.weight += w;
      bin.volume += v;
      cursor = (idx + 1) % bins.length;
      break;
    }
  }

  const routes: BenchmarkRoute[] = bins.map((b) =>
    evaluateRoute(b.vehicle, b.nodeIndices, stops, costMatrix),
  );
  return summarizeMetrics('Sequential Round-Robin', dataset, routes, performance.now() - start);
}

/**
 * Baseline 2: Pure Greedy Nearest Neighbor (no K-Means++ balancing, no 2-opt, no inter-route LS).
 * Builds one route per vehicle sequentially by always picking the closest feasible unvisited stop.
 */
export function solveNearestNeighborOnly(dataset: BenchmarkDataset): BenchmarkRunMetrics {
  const start = performance.now();
  const { stops, vehicles, costMatrix } = dataset;

  const unvisited = new Set<number>(stops.map((_, i) => i + 1));
  const routes: BenchmarkRoute[] = [];

  for (const vehicle of vehicles) {
    const maxW = Number(vehicle.maxWeightKg);
    const maxV = Number(vehicle.maxVolumeM3 ?? 0);
    const van = isVan(vehicle);

    let curr = 0;
    let weight = 0;
    let volume = 0;
    const nodeIndices: number[] = [];

    while (unvisited.size > 0 && nodeIndices.length < VRP_CONFIG.MAX_STOPS_PER_VEHICLE) {
      let bestNode = -1;
      let bestDist = Infinity;

      for (const candidate of unvisited) {
        const stop = stops[candidate - 1];
        if (isHeavy(stop) && !van) continue;
        const w = Number(stop.weightKg);
        const v = Number(stop.volumeM3 ?? 0);
        if (weight + w > maxW + 0.001) continue;
        if (maxV > 0 && volume + v > maxV + 0.0001) continue;

        const d = costMatrix.distKm(curr, candidate);
        if (d < bestDist) {
          bestDist = d;
          bestNode = candidate;
        }
      }

      if (bestNode < 0) break;
      const chosen = stops[bestNode - 1];
      nodeIndices.push(bestNode);
      unvisited.delete(bestNode);
      weight += Number(chosen.weightKg);
      volume += Number(chosen.volumeM3 ?? 0);
      curr = bestNode;
    }

    routes.push(evaluateRoute(vehicle, nodeIndices, stops, costMatrix));
  }

  return summarizeMetrics('Nearest Neighbor Only', dataset, routes, performance.now() - start);
}

/**
 * Baseline 3: Classic Clarke-Wright Savings Heuristic (parallel version) with capacity & heavy segregation.
 * s(i, j) = d(0, i) + d(0, j) - d(i, j).
 */
export function solveClarkeWrightSavings(dataset: BenchmarkDataset): BenchmarkRunMetrics {
  const start = performance.now();
  const { stops, vehicles, costMatrix } = dataset;

  // Determine maximum single-vehicle capacity per group (standard vs heavy)
  const vanCap = Math.max(
    0,
    ...vehicles.filter(isVan).map((v) => Number(v.maxWeightKg)),
  );
  const maxAnyCap = Math.max(0, ...vehicles.map((v) => Number(v.maxWeightKg)));
  const maxAnyVol = Math.max(0, ...vehicles.map((v) => Number(v.maxVolumeM3 ?? 0)));

  interface SavingsRoute {
    nodes: number[];
    weight: number;
    volume: number;
    hasHeavy: boolean;
  }

  const routeMap = new Map<number, SavingsRoute>();
  const nodeToRoute = new Map<number, number>();
  let nextRouteId = 1;

  for (let i = 0; i < stops.length; i++) {
    const ni = i + 1;
    const stop = stops[i];
    const heavy = isHeavy(stop);
    const w = Number(stop.weightKg);
    const v = Number(stop.volumeM3 ?? 0);
    if (w > maxAnyCap + 0.001) continue;
    if (heavy && vanCap > 0 && w > vanCap + 0.001) continue;

    const rid = nextRouteId++;
    routeMap.set(rid, { nodes: [ni], weight: w, volume: v, hasHeavy: heavy });
    nodeToRoute.set(ni, rid);
  }

  // Compute all positive savings pairs
  const savings: Array<{ i: number; j: number; s: number }> = [];
  for (let i = 1; i <= stops.length; i++) {
    if (!nodeToRoute.has(i)) continue;
    for (let j = i + 1; j <= stops.length; j++) {
      if (!nodeToRoute.has(j)) continue;
      const s = costMatrix.distKm(0, i) + costMatrix.distKm(0, j) - costMatrix.distKm(i, j);
      if (s > 0) savings.push({ i, j, s });
    }
  }
  savings.sort((a, b) => b.s - a.s);

  // Merge feasible routes in descending savings order
  for (const { i, j } of savings) {
    const rIdI = nodeToRoute.get(i);
    const rIdJ = nodeToRoute.get(j);
    if (!rIdI || !rIdJ || rIdI === rIdJ) continue;

    const rI = routeMap.get(rIdI)!;
    const rJ = routeMap.get(rIdJ)!;

    // Only merge endpoints
    const iAtStart = rI.nodes[0] === i;
    const iAtEnd = rI.nodes[rI.nodes.length - 1] === i;
    const jAtStart = rJ.nodes[0] === j;
    const jAtEnd = rJ.nodes[rJ.nodes.length - 1] === j;
    if ((!iAtStart && !iAtEnd) || (!jAtStart && !jAtEnd)) continue;

    const mergedWeight = rI.weight + rJ.weight;
    const mergedVol = rI.volume + rJ.volume;
    const mergedLen = rI.nodes.length + rJ.nodes.length;
    const mergedHeavy = rI.hasHeavy || rJ.hasHeavy;

    if (mergedLen > VRP_CONFIG.MAX_STOPS_PER_VEHICLE) continue;
    const capLimit = mergedHeavy && vanCap > 0 ? vanCap : maxAnyCap;
    if (mergedWeight > capLimit + 0.001) continue;
    if (maxAnyVol > 0 && mergedVol > maxAnyVol + 0.0001) continue;

    let mergedNodes: number[];
    if (iAtEnd && jAtStart) {
      mergedNodes = [...rI.nodes, ...rJ.nodes];
    } else if (iAtStart && jAtEnd) {
      mergedNodes = [...rJ.nodes, ...rI.nodes];
    } else if (iAtEnd && jAtEnd) {
      mergedNodes = [...rI.nodes, ...[...rJ.nodes].reverse()];
    } else {
      mergedNodes = [...[...rI.nodes].reverse(), ...rJ.nodes];
    }

    rI.nodes = mergedNodes;
    rI.weight = mergedWeight;
    rI.volume = mergedVol;
    rI.hasHeavy = mergedHeavy;

    for (const ni of rJ.nodes) nodeToRoute.set(ni, rIdI);
    routeMap.delete(rIdJ);
  }

  // Assign merged routes greedily to available fleet (largest routes first, heavy routes to vans)
  const remainingVehicles = [...vehicles];
  const sortedRoutes = [...routeMap.values()].sort((a, b) => {
    if (a.hasHeavy !== b.hasHeavy) return a.hasHeavy ? -1 : 1;
    return b.weight - a.weight;
  });

  const evaluated: BenchmarkRoute[] = [];
  for (const sr of sortedRoutes) {
    let bestIdx = -1;
    let bestSlack = Infinity;
    for (let vi = 0; vi < remainingVehicles.length; vi++) {
      const v = remainingVehicles[vi];
      if (sr.hasHeavy && !isVan(v)) continue;
      if (Number(v.maxWeightKg) + 0.001 < sr.weight) continue;
      const maxVol = Number(v.maxVolumeM3 ?? 0);
      if (maxVol > 0 && maxVol + 0.0001 < sr.volume) continue;

      const slack = Number(v.maxWeightKg) - sr.weight;
      if (slack < bestSlack) {
        bestSlack = slack;
        bestIdx = vi;
      }
    }
    if (bestIdx >= 0) {
      const [vehicle] = remainingVehicles.splice(bestIdx, 1);
      evaluated.push(evaluateRoute(vehicle, sr.nodes, stops, costMatrix));
    }
  }

  return summarizeMetrics('Clarke-Wright Savings', dataset, evaluated, performance.now() - start);
}
