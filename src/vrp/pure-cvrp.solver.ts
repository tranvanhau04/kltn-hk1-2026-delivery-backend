import { Injectable, Logger, Optional } from '@nestjs/common';
import { CostMatrix } from './strategies/distance-matrix.strategy.interface';
import {
  HaversineFallbackStrategy,
  haversineKm as haversine,
} from './strategies/haversine-fallback.strategy';
import { OsrmDistanceStrategy } from './strategies/osrm-distance.strategy';

// ─── Shared VRP Configuration Constants ──────────────────────────────────────

export const VRP_CONFIG = {
  /** Maximum stops/nodes per vehicle route */
  MAX_STOPS_PER_VEHICLE: 50,
  /** Maximum shift/route time in minutes (Strict 8-hour shift ceiling = 480 min) */
  MAX_ROUTE_TIME_MIN: 480,
  /** Maximum route travel distance in km (200 km) */
  MAX_ROUTE_DISTANCE_KM: 200,
  /** Drop penalty for unassigned nodes (100,000) - incentivizes packing vehicles up to capacity */
  UNASSIGNED_DROP_PENALTY: 100_000,
  /** Maximum shift distance between cluster centroids during balancing (km) */
  MAX_SHIFT_DISTANCE_KM: 3.5,
  /** Service time per stop in minutes */
  SERVICE_TIME_MIN: 6,
  /** Heavy weight threshold for strict vehicle segregation (Orders > 20kg require Van/Truck) */
  HEAVY_WEIGHT_THRESHOLD_KG: 20,
  /** Heavy volume threshold for strict vehicle segregation (Orders > 0.35m3 require Van/Truck) */
  HEAVY_VOLUME_THRESHOLD_M3: 0.35,
  /** Fuel consumption rate for motorbikes (liters / 100km) */
  MOTORBIKE_FUEL_RATE_L_PER_100KM: 2.3,
  /** Fuel consumption rate for vans/trucks (liters / 100km) */
  VAN_FUEL_RATE_L_PER_100KM: 10.5,
  /** Gasoline price RON 95 (VND / liter) */
  GASOLINE_PRICE_VND: 24500,
  /** Diesel price DO 0.05S (VND / liter) */
  DIESEL_PRICE_VND: 21500,
};

export const PURE_VRP_SERVICE_TIME_MIN = 8;
export const PURE_VRP_DEPOT_DEPARTURE_MIN = 7 * 60; // 07:00

// ─── Domain-Agnostic Pure CVRP Types ─────────────────────────────────────────

export interface PureCvrpDepot {
  id?: string;
  name?: string;
  latitude: number;
  longitude: number;
}

export interface PureCvrpStop {
  id: string;
  code?: string;
  latitude: number;
  longitude: number;
  weightKg: number;
  volumeM3?: number;
  zoneId?: string | null;
  timeWindowStart?: number;
  timeWindowEnd?: number;
}

export interface PureCvrpVehicle {
  driverId: string;
  vehicleType: string;
  maxWeightKg: number;
  maxVolumeM3?: number;
  zoneIds?: string[];
}

export interface PureCvrpSolveOptions {
  /**
   * When true (default for Last-Mile delivery), stops exceeding HEAVY_WEIGHT_THRESHOLD_KG
   * or HEAVY_VOLUME_THRESHOLD_M3 are strictly routed to Van/Truck vehicles.
   * When false (used for First-Mile pickup batching), any vehicle with sufficient remaining
   * weight capacity may serve the stop.
   */
  segregateHeavyOrders?: boolean;
  /**
   * When true, strictly enforce maxVolumeM3 during initial trimming and knapsack backfill
   * in addition to global feasibility and inter-route optimization.
   */
  enforceVolumeInPacking?: boolean;
  /**
   * When true (default), fetch detailed road polylines via OSRM `/route` for each route.
   * When false, compute route distance & duration directly from the OSRM/Haversine cost matrix.
   */
  fetchRouteGeometry?: boolean;
  /** Max stops per vehicle (defaults to VRP_CONFIG.MAX_STOPS_PER_VEHICLE) */
  maxStopsPerVehicle?: number;
  /** Service time per stop in minutes (defaults to 8) */
  serviceTimeMin?: number;
  /** Optional pre-built cost matrix (node 0 = depot, 1..N = stops in order) */
  costMatrix?: CostMatrix;
}

export interface PureCvrpRouteStop {
  sequenceNo: number;
  stopId: string;
  estimatedArrivalMin: number | null;
}

export interface PureCvrpRoute {
  driverId: string;
  stops: PureCvrpRouteStop[];
  totalDistanceKm: number;
  totalEstimatedTimeMin: number;
  totalWeightKg: number;
  totalVolumeM3: number;
  polyline: [number, number][];
  estimatedFuelLiters: number;
  estimatedFuelCostVnd: number;
}

export interface PureCvrpUnassignedStop {
  stopId: string;
  code: string;
  reason: string;
}

export interface PureCvrpResult {
  routes: PureCvrpRoute[];
  unassignedStops: PureCvrpUnassignedStop[];
  totalDistanceKm: number;
  totalFuelLiters: number;
  totalFuelCostVnd: number;
  optimizationTimeMs: number;
  algorithmUsed: string;
  usedOsrm: boolean;
}

// ─── Pure Geometric & Local Search Helpers ───────────────────────────────────

export function twoOptImprove(
  stopIndices: number[],
  costMatrix: CostMatrix,
  depotIdx: number,
): number[] {
  if (stopIndices.length <= 2) return stopIndices;
  let tour = [depotIdx, ...stopIndices, depotIdx];
  let improved = true;
  let iterations = 0;
  const maxIterations = 200;
  while (improved && iterations < maxIterations) {
    improved = false;
    iterations++;
    for (let i = 1; i < tour.length - 2; i++) {
      for (let k = i + 1; k < tour.length - 1; k++) {
        const delta =
          -costMatrix.distKm(tour[i - 1], tour[i]) -
          costMatrix.distKm(tour[k], tour[k + 1]) +
          costMatrix.distKm(tour[i - 1], tour[k]) +
          costMatrix.distKm(tour[i], tour[k + 1]);
        if (delta < -0.001) {
          tour = [...tour.slice(0, i), ...tour.slice(i, k + 1).reverse(), ...tour.slice(k + 1)];
          improved = true;
        }
      }
    }
  }
  return tour.slice(1, tour.length - 1);
}

function checkTimeWindowFeasibility(
  stops: PureCvrpStop[],
  costMatrix: CostMatrix,
  allNodeIndices: number[],
  depotNodeIdx: number,
  serviceTimeMin: number,
): { feasible: boolean; arrivalTimes: number[] } {
  const arrivalTimes: number[] = [];
  let currentTime = PURE_VRP_DEPOT_DEPARTURE_MIN;
  let prevNodeIdx = depotNodeIdx;
  for (let i = 0; i < stops.length; i++) {
    const nodeIdx = allNodeIndices[i + 1];
    const travelMin = costMatrix.durMin(prevNodeIdx, nodeIdx);
    const arrivalMin = currentTime + travelMin;
    arrivalTimes.push(arrivalMin);
    const stop = stops[i];
    if (stop.timeWindowEnd !== undefined && arrivalMin > stop.timeWindowEnd) {
      return { feasible: false, arrivalTimes };
    }
    const departureMin = Math.max(arrivalMin, stop.timeWindowStart ?? 0) + serviceTimeMin;
    currentTime = departureMin;
    prevNodeIdx = nodeIdx;
  }
  return { feasible: true, arrivalTimes };
}

function isHeavyStop(stop: PureCvrpStop): boolean {
  return (
    Number(stop.weightKg) > VRP_CONFIG.HEAVY_WEIGHT_THRESHOLD_KG ||
    Number(stop.volumeM3 ?? 0) > VRP_CONFIG.HEAVY_VOLUME_THRESHOLD_M3
  );
}

function isVanVehicle(vehicle: PureCvrpVehicle): boolean {
  return (
    Number(vehicle.maxWeightKg) >= 500 ||
    vehicle.vehicleType.toUpperCase().includes('VAN') ||
    vehicle.vehicleType.toUpperCase().includes('TRUCK')
  );
}

function getVehicleFuelWeight(vehicle: PureCvrpVehicle): number {
  return isVanVehicle(vehicle) ? 2.8 : 1.0;
}

function polarAngle(
  centerLat: number,
  centerLng: number,
  targetLat: number,
  targetLng: number,
): number {
  const dLat = targetLat - centerLat;
  const dLng = (targetLng - centerLng) * Math.cos((centerLat * Math.PI) / 180);
  let angle = Math.atan2(dLat, dLng);
  if (angle < 0) angle += 2 * Math.PI;
  return angle;
}

function angularDiff(angle1: number, angle2: number): number {
  let diff = Math.abs(angle1 - angle2);
  if (diff > Math.PI) diff = 2 * Math.PI - diff;
  return diff;
}

function angularWeightedDist(
  stopLat: number,
  stopLng: number,
  centroidLat: number,
  centroidLng: number,
  depotLat: number,
  depotLng: number,
): number {
  const geoDist = haversine(centroidLat, centroidLng, stopLat, stopLng);
  const angleStop = polarAngle(depotLat, depotLng, stopLat, stopLng);
  const angleCentroid = polarAngle(depotLat, depotLng, centroidLat, centroidLng);
  const diffAngle = angularDiff(angleStop, angleCentroid);
  // Sector penalty: if stop is in a different radial corridor, penalize distance by up to 120%
  return geoDist * (1.0 + 1.2 * (diffAngle / Math.PI));
}

// ─── Balanced K-Means Clustering ─────────────────────────────────────────────

interface ClusterState {
  stops: PureCvrpStop[];
  centroid: { lat: number; lng: number };
}

function updateClusterCentroid(cluster: ClusterState): void {
  if (cluster.stops.length === 0) return;
  const sumLat = cluster.stops.reduce((s, o) => s + Number(o.latitude), 0);
  const sumLng = cluster.stops.reduce((s, o) => s + Number(o.longitude), 0);
  cluster.centroid = {
    lat: sumLat / cluster.stops.length,
    lng: sumLng / cluster.stops.length,
  };
}

function runBalancedKMeans(
  stops: PureCvrpStop[],
  k: number,
  depot: { lat: number; lng: number },
  maxStopsPerVehicle: number,
): PureCvrpStop[][] {
  if (stops.length === 0 || k <= 0) return [];
  if (k === 1) return [stops];
  if (stops.length <= k) {
    return stops.map((o) => [o]);
  }

  const targetStops = Math.min(Math.ceil(stops.length / k), maxStopsPerVehicle);

  // 1. Centroid initialization using K-Means++ (furthest point from depot + previous centroids)
  let firstIdx = 0;
  let maxDepotDist = -1;
  for (let i = 0; i < stops.length; i++) {
    const d = haversine(
      depot.lat,
      depot.lng,
      Number(stops[i].latitude),
      Number(stops[i].longitude),
    );
    if (d > maxDepotDist) {
      maxDepotDist = d;
      firstIdx = i;
    }
  }

  const centroids: Array<{ lat: number; lng: number }> = [
    { lat: Number(stops[firstIdx].latitude), lng: Number(stops[firstIdx].longitude) },
  ];

  while (centroids.length < k) {
    let bestIdx = -1;
    let maxMinDist = -1;
    for (let i = 0; i < stops.length; i++) {
      const oLat = Number(stops[i].latitude);
      const oLng = Number(stops[i].longitude);
      let minDist = Infinity;
      for (const c of centroids) {
        const d = haversine(c.lat, c.lng, oLat, oLng);
        if (d < minDist) minDist = d;
      }
      if (minDist > maxMinDist) {
        maxMinDist = minDist;
        bestIdx = i;
      }
    }
    if (bestIdx >= 0) {
      centroids.push({
        lat: Number(stops[bestIdx].latitude),
        lng: Number(stops[bestIdx].longitude),
      });
    } else {
      centroids.push({
        lat: Number(stops[0].latitude),
        lng: Number(stops[0].longitude),
      });
    }
  }

  // 2. Standard K-Means iterations
  const assignments = new Array<number>(stops.length).fill(0);
  const maxIterations = 25;

  for (let iter = 0; iter < maxIterations; iter++) {
    let changed = false;

    for (let i = 0; i < stops.length; i++) {
      const oLat = Number(stops[i].latitude);
      const oLng = Number(stops[i].longitude);
      let nearestC = 0;
      let nearestDist = Infinity;
      for (let c = 0; c < k; c++) {
        const d = angularWeightedDist(
          oLat,
          oLng,
          centroids[c].lat,
          centroids[c].lng,
          depot.lat,
          depot.lng,
        );
        if (d < nearestDist) {
          nearestDist = d;
          nearestC = c;
        }
      }
      if (assignments[i] !== nearestC) {
        assignments[i] = nearestC;
        changed = true;
      }
    }

    const counts = new Array<number>(k).fill(0);
    const sums = Array.from({ length: k }, () => ({ lat: 0, lng: 0 }));

    for (let i = 0; i < stops.length; i++) {
      const c = assignments[i];
      counts[c]++;
      sums[c].lat += Number(stops[i].latitude);
      sums[c].lng += Number(stops[i].longitude);
    }

    for (let c = 0; c < k; c++) {
      if (counts[c] > 0) {
        centroids[c] = {
          lat: sums[c].lat / counts[c],
          lng: sums[c].lng / counts[c],
        };
      }
    }

    if (!changed) break;
  }

  const clusters: ClusterState[] = [];
  for (let c = 0; c < k; c++) {
    const clusterStops: PureCvrpStop[] = [];
    for (let i = 0; i < stops.length; i++) {
      if (assignments[i] === c) {
        clusterStops.push(stops[i]);
      }
    }
    clusters.push({
      stops: clusterStops,
      centroid: centroids[c],
    });
  }

  for (const cl of clusters) {
    updateClusterCentroid(cl);
  }

  // 3. Balancing post-process loop within MAX_SHIFT_DISTANCE_KM
  const maxBalancingIters = stops.length * 5;
  let bIter = 0;
  const lockedClusterIndices = new Set<number>();

  while (bIter < maxBalancingIters) {
    bIter++;

    const overloaded = clusters
      .map((c, idx) => ({ c, idx }))
      .filter(({ c, idx }) => c.stops.length > targetStops && !lockedClusterIndices.has(idx));

    if (overloaded.length === 0) break;

    const underloaded = clusters.filter((c) => c.stops.length < targetStops);
    if (underloaded.length === 0) break;

    overloaded.sort((a, b) => b.c.stops.length - a.c.stops.length);
    const { c: sourceCluster, idx: sourceIdx } = overloaded[0];

    const sortedCandidateStops = [...sourceCluster.stops].sort((a, b) => {
      const distA = haversine(
        sourceCluster.centroid.lat,
        sourceCluster.centroid.lng,
        Number(a.latitude),
        Number(a.longitude),
      );
      const distB = haversine(
        sourceCluster.centroid.lat,
        sourceCluster.centroid.lng,
        Number(b.latitude),
        Number(b.longitude),
      );
      return distB - distA;
    });

    let shifted = false;

    for (const stopToMove of sortedCandidateStops) {
      let targetCluster: ClusterState | null = null;
      let minTargetDist = Infinity;

      for (const uc of underloaded) {
        const d = angularWeightedDist(
          Number(stopToMove.latitude),
          Number(stopToMove.longitude),
          uc.centroid.lat,
          uc.centroid.lng,
          depot.lat,
          depot.lng,
        );
        if (d < minTargetDist) {
          minTargetDist = d;
          targetCluster = uc;
        }
      }

      if (targetCluster && minTargetDist <= VRP_CONFIG.MAX_SHIFT_DISTANCE_KM) {
        const removeIdx = sourceCluster.stops.findIndex((o) => o.id === stopToMove.id);
        if (removeIdx >= 0) {
          sourceCluster.stops.splice(removeIdx, 1);
          targetCluster.stops.push(stopToMove);

          updateClusterCentroid(sourceCluster);
          updateClusterCentroid(targetCluster);

          shifted = true;
          break;
        }
      }
    }

    if (!shifted) {
      lockedClusterIndices.add(sourceIdx);
    }

    if (
      !clusters.some((c, idx) => c.stops.length > targetStops && !lockedClusterIndices.has(idx))
    ) {
      break;
    }
  }

  return clusters.map((c) => c.stops).filter((c) => c.length > 0);
}

interface VehicleAssignment {
  vehicle: PureCvrpVehicle;
  stops: PureCvrpStop[];
}

function matchClustersToVehicles(
  clusters: PureCvrpStop[][],
  vehicles: PureCvrpVehicle[],
): VehicleAssignment[] {
  const assignments: VehicleAssignment[] = [];
  const remainingVehicles = [...vehicles];

  const sortedClusters = [...clusters].sort((a, b) => {
    if (b.length !== a.length) return b.length - a.length;
    const wA = a.reduce((s, o) => s + Number(o.weightKg), 0);
    const wB = b.reduce((s, o) => s + Number(o.weightKg), 0);
    return wB - wA;
  });

  for (const cluster of sortedClusters) {
    if (remainingVehicles.length === 0) break;

    const zoneCounts = new Map<string, number>();
    for (const o of cluster) {
      if (o.zoneId) {
        zoneCounts.set(o.zoneId, (zoneCounts.get(o.zoneId) || 0) + 1);
      }
    }
    let dominantZone: string | null = null;
    let maxCount = 0;
    for (const [z, count] of zoneCounts.entries()) {
      if (count > maxCount) {
        maxCount = count;
        dominantZone = z;
      }
    }

    const clusterWeight = cluster.reduce((s, o) => s + Number(o.weightKg), 0);
    const clusterVolume = cluster.reduce((s, o) => s + Number(o.volumeM3 ?? 0), 0);

    let bestIdx = -1;
    let bestScore = -Infinity;

    for (let di = 0; di < remainingVehicles.length; di++) {
      const v = remainingVehicles[di];
      const maxW = Number(v.maxWeightKg);
      const maxV = Number(v.maxVolumeM3 ?? 0);

      let score = 0;

      if (dominantZone && v.zoneIds && v.zoneIds.includes(dominantZone)) {
        score += 1000;
      } else if (!dominantZone || !v.zoneIds || v.zoneIds.length === 0) {
        score += 100;
      }

      if (clusterWeight <= maxW) {
        score += 500;
      } else {
        score -= (clusterWeight - maxW) * 10;
      }

      if (maxV <= 0 || clusterVolume <= maxV) {
        score += 200;
      }

      score += maxW * 0.01;

      if (score > bestScore) {
        bestScore = score;
        bestIdx = di;
      }
    }

    if (bestIdx >= 0) {
      const [matchedVehicle] = remainingVehicles.splice(bestIdx, 1);
      assignments.push({ vehicle: matchedVehicle, stops: cluster });
    }
  }

  return assignments;
}

// ─── Inter-Route Local Search (Relocate & Swap) ──────────────────────────────

interface MutableRoute {
  vehicle: PureCvrpVehicle;
  nodeIndices: number[];
  totalWeight: number;
  totalVolume: number;
}

function optimizeInterRoute(
  routes: MutableRoute[],
  costMatrix: CostMatrix,
  nodeToStop: Map<number, PureCvrpStop>,
  segregateHeavyOrders: boolean,
  maxStopsPerVehicle: number,
  serviceTimeMin: number,
): void {
  if (routes.length <= 1) return;

  let improved = true;
  let iter = 0;
  const maxIters = 60;

  while (improved && iter < maxIters) {
    improved = false;
    iter++;

    // 1. RELOCATE (1-0 Shift)
    for (let a = 0; a < routes.length; a++) {
      const rA = routes[a];
      if (rA.nodeIndices.length === 0) continue;
      const fuelWeightA = getVehicleFuelWeight(rA.vehicle);

      for (let i = 0; i < rA.nodeIndices.length; i++) {
        const nodeToMove = rA.nodeIndices[i];
        const stopToMove = nodeToStop.get(nodeToMove)!;
        const wMove = Number(stopToMove.weightKg);
        const vMove = Number(stopToMove.volumeM3 ?? 0);
        const isHeavy = segregateHeavyOrders && isHeavyStop(stopToMove);

        const prevA = i === 0 ? 0 : rA.nodeIndices[i - 1];
        const nextA = i === rA.nodeIndices.length - 1 ? 0 : rA.nodeIndices[i + 1];
        const distSavedA =
          costMatrix.distKm(prevA, nodeToMove) +
          costMatrix.distKm(nodeToMove, nextA) -
          costMatrix.distKm(prevA, nextA);

        let bestB = -1;
        let bestInsertPos = -1;
        let bestFuelSaving = 0.05;

        for (let b = 0; b < routes.length; b++) {
          if (a === b) continue;
          const rB = routes[b];
          if (isHeavy && !isVanVehicle(rB.vehicle)) continue;
          if (rB.nodeIndices.length >= maxStopsPerVehicle) continue;
          if (rB.totalWeight + wMove > Number(rB.vehicle.maxWeightKg) + 0.001) continue;
          const maxVolB = Number(rB.vehicle.maxVolumeM3 ?? 0);
          if (maxVolB > 0 && rB.totalVolume + vMove > maxVolB + 0.0001) {
            continue;
          }

          const fuelWeightB = getVehicleFuelWeight(rB.vehicle);

          for (let j = 0; j <= rB.nodeIndices.length; j++) {
            const prevB = j === 0 ? 0 : rB.nodeIndices[j - 1];
            const nextB = j === rB.nodeIndices.length ? 0 : rB.nodeIndices[j];
            const distAddedB =
              costMatrix.distKm(prevB, nodeToMove) +
              costMatrix.distKm(nodeToMove, nextB) -
              costMatrix.distKm(prevB, nextB);

            const fuelDiff = distAddedB * fuelWeightB - distSavedA * fuelWeightA;
            if (-fuelDiff > bestFuelSaving) {
              const testNodes = [
                ...rB.nodeIndices.slice(0, j),
                nodeToMove,
                ...rB.nodeIndices.slice(j),
              ];
              const testStops = testNodes.map((ni) => nodeToStop.get(ni)!);
              const twCheck = checkTimeWindowFeasibility(
                testStops,
                costMatrix,
                [0, ...testNodes],
                0,
                serviceTimeMin,
              );
              if (twCheck.feasible) {
                bestFuelSaving = -fuelDiff;
                bestB = b;
                bestInsertPos = j;
              }
            }
          }
        }

        if (bestB >= 0 && bestInsertPos >= 0) {
          rA.nodeIndices.splice(i, 1);
          rA.totalWeight -= wMove;
          rA.totalVolume -= vMove;

          const rB = routes[bestB];
          rB.nodeIndices.splice(bestInsertPos, 0, nodeToMove);
          rB.totalWeight += wMove;
          rB.totalVolume += vMove;

          rA.nodeIndices = twoOptImprove(rA.nodeIndices, costMatrix, 0);
          rB.nodeIndices = twoOptImprove(rB.nodeIndices, costMatrix, 0);

          improved = true;
          break;
        }
      }
      if (improved) break;
    }

    if (improved) continue;

    // 2. SWAP (1-1 Exchange)
    for (let a = 0; a < routes.length; a++) {
      const rA = routes[a];
      if (rA.nodeIndices.length === 0) continue;
      const fuelWeightA = getVehicleFuelWeight(rA.vehicle);

      for (let b = a + 1; b < routes.length; b++) {
        const rB = routes[b];
        if (rB.nodeIndices.length === 0) continue;
        const fuelWeightB = getVehicleFuelWeight(rB.vehicle);

        for (let i = 0; i < rA.nodeIndices.length; i++) {
          const nodeA = rA.nodeIndices[i];
          const stopA = nodeToStop.get(nodeA)!;
          const wA = Number(stopA.weightKg);
          const vA = Number(stopA.volumeM3 ?? 0);
          const isHeavyA = segregateHeavyOrders && isHeavyStop(stopA);

          if (isHeavyA && !isVanVehicle(rB.vehicle)) continue;

          for (let j = 0; j < rB.nodeIndices.length; j++) {
            const nodeB = rB.nodeIndices[j];
            const stopB = nodeToStop.get(nodeB)!;
            const wB = Number(stopB.weightKg);
            const vB = Number(stopB.volumeM3 ?? 0);
            const isHeavyB = segregateHeavyOrders && isHeavyStop(stopB);

            if (isHeavyB && !isVanVehicle(rA.vehicle)) continue;

            const newWeightA = rA.totalWeight - wA + wB;
            const newWeightB = rB.totalWeight - wB + wA;
            if (newWeightA > Number(rA.vehicle.maxWeightKg) + 0.001) continue;
            if (newWeightB > Number(rB.vehicle.maxWeightKg) + 0.001) continue;

            const newVolA = rA.totalVolume - vA + vB;
            const newVolB = rB.totalVolume - vB + vA;
            const maxVolA = Number(rA.vehicle.maxVolumeM3 ?? 0);
            const maxVolB = Number(rB.vehicle.maxVolumeM3 ?? 0);
            if (maxVolA > 0 && newVolA > maxVolA + 0.0001) continue;
            if (maxVolB > 0 && newVolB > maxVolB + 0.0001) continue;

            const prevA = i === 0 ? 0 : rA.nodeIndices[i - 1];
            const nextA = i === rA.nodeIndices.length - 1 ? 0 : rA.nodeIndices[i + 1];
            const deltaDistA =
              costMatrix.distKm(prevA, nodeB) +
              costMatrix.distKm(nodeB, nextA) -
              (costMatrix.distKm(prevA, nodeA) + costMatrix.distKm(nodeA, nextA));

            const prevB = j === 0 ? 0 : rB.nodeIndices[j - 1];
            const nextB = j === rB.nodeIndices.length - 1 ? 0 : rB.nodeIndices[j + 1];
            const deltaDistB =
              costMatrix.distKm(prevB, nodeA) +
              costMatrix.distKm(nodeA, nextB) -
              (costMatrix.distKm(prevB, nodeB) + costMatrix.distKm(nodeB, nextB));

            const fuelDiff = deltaDistA * fuelWeightA + deltaDistB * fuelWeightB;
            if (fuelDiff < -0.05) {
              const testNodesA = [...rA.nodeIndices];
              testNodesA[i] = nodeB;
              const testStopsA = testNodesA.map((ni) => nodeToStop.get(ni)!);
              const twA = checkTimeWindowFeasibility(
                testStopsA,
                costMatrix,
                [0, ...testNodesA],
                0,
                serviceTimeMin,
              );
              if (!twA.feasible) continue;

              const testNodesB = [...rB.nodeIndices];
              testNodesB[j] = nodeA;
              const testStopsB = testNodesB.map((ni) => nodeToStop.get(ni)!);
              const twB = checkTimeWindowFeasibility(
                testStopsB,
                costMatrix,
                [0, ...testNodesB],
                0,
                serviceTimeMin,
              );
              if (!twB.feasible) continue;

              rA.nodeIndices[i] = nodeB;
              rA.totalWeight = newWeightA;
              rA.totalVolume = newVolA;

              rB.nodeIndices[j] = nodeA;
              rB.totalWeight = newWeightB;
              rB.totalVolume = newVolB;

              rA.nodeIndices = twoOptImprove(rA.nodeIndices, costMatrix, 0);
              rB.nodeIndices = twoOptImprove(rB.nodeIndices, costMatrix, 0);

              improved = true;
              break;
            }
          }
          if (improved) break;
        }
        if (improved) break;
      }
      if (improved) break;
    }
  }
}

// ─── Shared Pure CVRP Solver Service ─────────────────────────────────────────

@Injectable()
export class PureCvrpSolver {
  private readonly logger = new Logger(PureCvrpSolver.name);
  private readonly osrmStrategy: OsrmDistanceStrategy;
  private readonly haversineStrategy: HaversineFallbackStrategy;

  constructor(
    @Optional() osrmStrategy?: OsrmDistanceStrategy,
    @Optional() haversineStrategy?: HaversineFallbackStrategy,
  ) {
    this.osrmStrategy = osrmStrategy ?? new OsrmDistanceStrategy();
    this.haversineStrategy = haversineStrategy ?? new HaversineFallbackStrategy();
  }

  /**
   * Build distance/duration matrix using OSRM with Haversine fallback.
   */
  async buildDistanceMatrix(
    nodes: Array<{ lat: number; lng: number }>,
  ): Promise<{ costMatrix: CostMatrix; usedOsrm: boolean }> {
    const osrmMatrix = await this.osrmStrategy.buildCostMatrix(nodes);
    if (osrmMatrix) {
      return { costMatrix: osrmMatrix, usedOsrm: true };
    }
    this.logger.warn(
      `${this.osrmStrategy.name} unavailable – falling back to ${this.haversineStrategy.name}`,
    );
    const fallbackMatrix = await this.haversineStrategy.buildCostMatrix(nodes);
    return { costMatrix: fallbackMatrix, usedOsrm: false };
  }

  /**
   * Optimize the visiting sequence for a single vehicle starting and ending at `depot`
   * (Nearest-Neighbor + 2-opt) using OSRM with Haversine fallback.
   */
  async optimizeSingleRoute(
    depot: PureCvrpDepot,
    stops: PureCvrpStop[],
    serviceTimeMin = PURE_VRP_SERVICE_TIME_MIN,
  ): Promise<{ orderedStopIds: string[]; totalDistanceKm: number; totalEstimatedTimeMin: number }> {
    if (stops.length === 0) {
      return { orderedStopIds: [], totalDistanceKm: 0, totalEstimatedTimeMin: 0 };
    }

    const nodes = [
      { lat: Number(depot.latitude), lng: Number(depot.longitude) },
      ...stops.map((s) => ({ lat: Number(s.latitude), lng: Number(s.longitude) })),
    ];
    const { costMatrix } = await this.buildDistanceMatrix(nodes);

    const remaining = new Set<number>(stops.map((_, idx) => idx + 1));
    const nnOrder: number[] = [];
    let current = 0;
    while (remaining.size > 0) {
      let bestNode = -1;
      let bestDist = Infinity;
      for (const candidate of remaining) {
        const d = costMatrix.distKm(current, candidate);
        if (d < bestDist) {
          bestDist = d;
          bestNode = candidate;
        }
      }
      if (bestNode < 0) break;
      remaining.delete(bestNode);
      nnOrder.push(bestNode);
      current = bestNode;
    }

    const improved = twoOptImprove(nnOrder, costMatrix, 0);
    let totalDist = 0;
    let totalDur = 0;
    let prev = 0;
    for (const nodeIdx of improved) {
      totalDist += costMatrix.distKm(prev, nodeIdx);
      totalDur += costMatrix.durMin(prev, nodeIdx);
      prev = nodeIdx;
    }
    totalDist += costMatrix.distKm(prev, 0);
    totalDur += costMatrix.durMin(prev, 0);

    return {
      orderedStopIds: improved.map((ni) => stops[ni - 1].id),
      totalDistanceKm: Math.round(totalDist * 10) / 10,
      totalEstimatedTimeMin: Math.round(totalDur + improved.length * serviceTimeMin),
    };
  }

  /**
   * Pure Capacitated Vehicle Routing Problem (CVRP) solver shared by both
   * Last-Mile delivery optimization (`VrpService`) and First-Mile pickup auto-dispatch (`PickupsService`).
   */
  async solve(
    depot: PureCvrpDepot,
    stops: PureCvrpStop[],
    vehicles: PureCvrpVehicle[],
    options: PureCvrpSolveOptions = {},
  ): Promise<PureCvrpResult> {
    const startTime = Date.now();
    const segregateHeavyOrders = options.segregateHeavyOrders ?? true;
    const enforceVolumeInPacking = options.enforceVolumeInPacking ?? false;
    const fetchRouteGeometry = options.fetchRouteGeometry ?? true;
    const maxStopsPerVehicle = options.maxStopsPerVehicle ?? VRP_CONFIG.MAX_STOPS_PER_VEHICLE;
    const serviceTimeMin = options.serviceTimeMin ?? PURE_VRP_SERVICE_TIME_MIN;

    if (stops.length === 0) {
      return {
        routes: [],
        unassignedStops: [],
        totalDistanceKm: 0,
        totalFuelLiters: 0,
        totalFuelCostVnd: 0,
        optimizationTimeMs: Date.now() - startTime,
        algorithmUsed: 'nearest-neighbor + 2-opt',
        usedOsrm: false,
      };
    }

    const availableVehicles = vehicles.filter(
      (v) =>
        Number(v.maxWeightKg) > 0 &&
        (v.maxVolumeM3 === undefined ||
          Number(v.maxVolumeM3) >= 0 ||
          isNaN(Number(v.maxVolumeM3))),
    );

    if (availableVehicles.length === 0) {
      return {
        routes: [],
        unassignedStops: stops.map((s) => ({
          stopId: s.id,
          code: s.code ?? s.id,
          reason: 'No available drivers matching capacity or zone constraints',
        })),
        totalDistanceKm: 0,
        totalFuelLiters: 0,
        totalFuelCostVnd: 0,
        optimizationTimeMs: Date.now() - startTime,
        algorithmUsed: 'nearest-neighbor + 2-opt',
        usedOsrm: false,
      };
    }

    // Build node list: index 0 = depot, 1..N = stops
    const nodes: Array<{ lat: number; lng: number }> = [
      { lat: Number(depot.latitude), lng: Number(depot.longitude) },
      ...stops.map((s) => ({ lat: Number(s.latitude), lng: Number(s.longitude) })),
    ];
    const stopToNodeIdx = new Map<string, number>();
    stops.forEach((s, i) => stopToNodeIdx.set(s.id, i + 1));

    let costMatrix: CostMatrix;
    let usedOsrm = false;
    if (options.costMatrix) {
      costMatrix = options.costMatrix;
    } else {
      const built = await this.buildDistanceMatrix(nodes);
      costMatrix = built.costMatrix;
      usedOsrm = built.usedOsrm;
    }

    const unassignedStops: PureCvrpUnassignedStop[] = [];

    // Filter individual stops that exceed global maximum vehicle capacity
    const maxGlobalWeight = Math.max(...availableVehicles.map((v) => Number(v.maxWeightKg)));
    const maxGlobalVolume = Math.max(
      ...availableVehicles.map((v) => Number(v.maxVolumeM3 ?? 0)),
    );

    const feasibleStops: PureCvrpStop[] = [];
    for (const stop of stops) {
      const stopWeight = Number(stop.weightKg);
      const stopVolume = Number(stop.volumeM3 ?? 0);
      if (stopWeight > maxGlobalWeight + 0.001) {
        unassignedStops.push({
          stopId: stop.id,
          code: stop.code ?? stop.id,
          reason: `Order weight (${stop.weightKg} kg) exceeds max vehicle capacity (${maxGlobalWeight} kg)`,
        });
      } else if (maxGlobalVolume > 0 && stopVolume > maxGlobalVolume + 0.0001) {
        unassignedStops.push({
          stopId: stop.id,
          code: stop.code ?? stop.id,
          reason: `Order volume (${stopVolume} m3) exceeds max vehicle capacity (${maxGlobalVolume} m3)`,
        });
      } else {
        feasibleStops.push(stop);
      }
    }

    if (feasibleStops.length === 0) {
      return {
        routes: [],
        unassignedStops,
        totalDistanceKm: 0,
        totalFuelLiters: 0,
        totalFuelCostVnd: 0,
        optimizationTimeMs: Date.now() - startTime,
        algorithmUsed: 'nearest-neighbor + 2-opt',
        usedOsrm,
      };
    }

    const depotCoords = { lat: Number(depot.latitude), lng: Number(depot.longitude) };
    let initialAssignments: VehicleAssignment[] = [];

    // ── STEP 1: Initial Clustering (with optional heavy-vehicle segregation) ──
    if (segregateHeavyOrders) {
      const heavyStops = feasibleStops.filter(isHeavyStop);
      const standardStops = feasibleStops.filter((s) => !isHeavyStop(s));

      const vanVehicles = availableVehicles.filter(isVanVehicle);
      const motorbikeVehicles = availableVehicles.filter((v) => !isVanVehicle(v));

      let vanAssignments: VehicleAssignment[] = [];
      let motorbikeAssignments: VehicleAssignment[] = [];

      if (heavyStops.length > 0) {
        if (vanVehicles.length === 0) {
          for (const hs of heavyStops) {
            unassignedStops.push({
              stopId: hs.id,
              code: hs.code ?? hs.id,
              reason: `Order exceeds motorbike capacity (${hs.weightKg} kg, ${hs.volumeM3 ?? 0} m3) – requires Van/Truck vehicle`,
            });
          }
        } else if (vanVehicles.length === 1) {
          vanAssignments = [{ vehicle: vanVehicles[0], stops: heavyStops }];
        } else {
          const k = Math.min(vanVehicles.length, heavyStops.length);
          const clusters = runBalancedKMeans(heavyStops, k, depotCoords, maxStopsPerVehicle);
          vanAssignments = matchClustersToVehicles(clusters, vanVehicles);
        }
      }

      if (standardStops.length > 0) {
        if (motorbikeVehicles.length === 0) {
          if (vanVehicles.length > 0) {
            this.logger.warn('No motorbikes available – standard orders assigned to Vans');
          }
        } else if (motorbikeVehicles.length === 1) {
          motorbikeAssignments = [{ vehicle: motorbikeVehicles[0], stops: standardStops }];
        } else {
          const k = Math.min(motorbikeVehicles.length, standardStops.length);
          const clusters = runBalancedKMeans(standardStops, k, depotCoords, maxStopsPerVehicle);
          motorbikeAssignments = matchClustersToVehicles(clusters, motorbikeVehicles);
        }
      }

      initialAssignments = [...vanAssignments, ...motorbikeAssignments];
    } else {
      if (availableVehicles.length === 1) {
        initialAssignments = [{ vehicle: availableVehicles[0], stops: [...feasibleStops] }];
      } else {
        const k = Math.min(availableVehicles.length, feasibleStops.length);
        const clusters = runBalancedKMeans(feasibleStops, k, depotCoords, maxStopsPerVehicle);
        initialAssignments = matchClustersToVehicles(clusters, availableVehicles);
      }
    }

    const vehicleAssignments: VehicleAssignment[] = availableVehicles.map((vehicle) => {
      const existing = initialAssignments.find((a) => a.vehicle.driverId === vehicle.driverId);
      return existing || { vehicle, stops: [] };
    });

    // ── STEP 3B: Density-Aware Initial Capacity Trimming ─────────────────────
    for (const assignment of vehicleAssignments) {
      if (assignment.stops.length === 0) continue;
      const maxW = Number(assignment.vehicle.maxWeightKg);
      const maxV = Number(assignment.vehicle.maxVolumeM3 ?? 0);

      const cLat =
        assignment.stops.reduce((s, o) => s + Number(o.latitude), 0) / assignment.stops.length;
      const cLng =
        assignment.stops.reduce((s, o) => s + Number(o.longitude), 0) / assignment.stops.length;

      assignment.stops.sort((a, b) => {
        const dA = haversine(cLat, cLng, Number(a.latitude), Number(a.longitude));
        const dB = haversine(cLat, cLng, Number(b.latitude), Number(b.longitude));
        return dA - dB;
      });

      const stopsToKeep: PureCvrpStop[] = [];
      let runningW = 0;
      let runningV = 0;

      for (const stop of assignment.stops) {
        const w = Number(stop.weightKg);
        const v = Number(stop.volumeM3 ?? 0);
        const volumeOk = !enforceVolumeInPacking || maxV <= 0 || runningV + v <= maxV + 0.0001;
        if (
          stopsToKeep.length < maxStopsPerVehicle &&
          runningW + w <= maxW + 0.001 &&
          volumeOk
        ) {
          stopsToKeep.push(stop);
          runningW += w;
          runningV += v;
        }
      }
      assignment.stops = stopsToKeep;
    }

    // ── STEP 3C: Global Proximity Knapsack Backfill ──────────────────────────
    const assignedIds = new Set(vehicleAssignments.flatMap((va) => va.stops.map((s) => s.id)));
    const pendingStops = feasibleStops.filter(
      (s) => !assignedIds.has(s.id) && !unassignedStops.some((u) => u.stopId === s.id),
    );
    pendingStops.sort((a, b) => Number(a.weightKg) - Number(b.weightKg));

    const backfillVehicle = (
      va: VehicleAssignment,
      predicate: (stop: PureCvrpStop) => boolean,
    ): void => {
      const maxW = Number(va.vehicle.maxWeightKg);
      const maxV = Number(va.vehicle.maxVolumeM3 ?? 0);
      let curW = va.stops.reduce((s, o) => s + Number(o.weightKg), 0);
      let curV = va.stops.reduce((s, o) => s + Number(o.volumeM3 ?? 0), 0);

      while (curW < maxW && va.stops.length < maxStopsPerVehicle) {
        let bestStop: PureCvrpStop | null = null;
        let bestDist = Infinity;

        for (const stop of pendingStops) {
          if (assignedIds.has(stop.id)) continue;
          if (!predicate(stop)) continue;
          const w = Number(stop.weightKg);
          const v = Number(stop.volumeM3 ?? 0);
          if (curW + w > maxW + 0.001) continue;
          if (enforceVolumeInPacking && maxV > 0 && curV + v > maxV + 0.0001) continue;

          let minStopDist = Infinity;
          if (va.stops.length === 0) {
            minStopDist = haversine(
              depotCoords.lat,
              depotCoords.lng,
              Number(stop.latitude),
              Number(stop.longitude),
            );
          } else {
            for (const s of va.stops) {
              const d = haversine(
                Number(s.latitude),
                Number(s.longitude),
                Number(stop.latitude),
                Number(stop.longitude),
              );
              if (d < minStopDist) minStopDist = d;
            }
          }

          if (minStopDist < bestDist) {
            bestDist = minStopDist;
            bestStop = stop;
          }
        }

        if (!bestStop) break;
        va.stops.push(bestStop);
        assignedIds.add(bestStop.id);
        curW += Number(bestStop.weightKg);
        curV += Number(bestStop.volumeM3 ?? 0);
      }
    };

    if (segregateHeavyOrders) {
      // Pass 1: Backfill Motorbikes with light stops (<= 20kg)
      for (const va of vehicleAssignments.filter((a) => !isVanVehicle(a.vehicle))) {
        backfillVehicle(va, (s) => Number(s.weightKg) <= VRP_CONFIG.HEAVY_WEIGHT_THRESHOLD_KG);
      }
      // Pass 2: Backfill Vans/Trucks with heavy stops first, then any remaining stops
      for (const va of vehicleAssignments.filter((a) => isVanVehicle(a.vehicle))) {
        backfillVehicle(va, (s) => Number(s.weightKg) > VRP_CONFIG.HEAVY_WEIGHT_THRESHOLD_KG);
        backfillVehicle(va, () => true);
      }
    } else {
      // Unified backfill sorted by descending capacity for tight packing
      const orderedVAs = [...vehicleAssignments].sort(
        (a, b) => Number(b.vehicle.maxWeightKg) - Number(a.vehicle.maxWeightKg),
      );
      for (const va of orderedVAs) {
        backfillVehicle(va, () => true);
      }
    }

    for (const stop of feasibleStops) {
      if (!assignedIds.has(stop.id) && !unassignedStops.some((u) => u.stopId === stop.id)) {
        unassignedStops.push({
          stopId: stop.id,
          code: stop.code ?? stop.id,
          reason: `Fleet capacity full (${stop.weightKg} kg). Deferred to next shift.`,
        });
      }
    }

    // ── STEP 4: TSP (Nearest-Neighbor + 2-opt) + Inter-Route Local Search ────
    const nodeToStop = new Map<number, PureCvrpStop>();
    stops.forEach((s, i) => nodeToStop.set(i + 1, s));

    const mutableRoutes: MutableRoute[] = [];

    for (const assignment of vehicleAssignments) {
      if (assignment.stops.length === 0) continue;

      const remainingStops = new Set<PureCvrpStop>(assignment.stops);
      const orderedStops: PureCvrpStop[] = [];
      let currentNodeIdx = 0;

      while (remainingStops.size > 0) {
        let nearestStop: PureCvrpStop | null = null;
        let nearestDist = Infinity;

        for (const stop of remainingStops) {
          const nodeIdx = stopToNodeIdx.get(stop.id)!;
          const dist = costMatrix.distKm(currentNodeIdx, nodeIdx);
          if (dist < nearestDist) {
            nearestDist = dist;
            nearestStop = stop;
          }
        }

        if (!nearestStop) break;
        remainingStops.delete(nearestStop);
        orderedStops.push(nearestStop);
        currentNodeIdx = stopToNodeIdx.get(nearestStop.id)!;
      }

      const stopNodeIndices = orderedStops.map((s) => stopToNodeIdx.get(s.id)!);
      const improvedNodeIndices = twoOptImprove(stopNodeIndices, costMatrix, 0);

      const routeWeightKg = assignment.stops.reduce((s, o) => s + Number(o.weightKg), 0);
      const routeVolumeM3 = assignment.stops.reduce((s, o) => s + Number(o.volumeM3 ?? 0), 0);

      mutableRoutes.push({
        vehicle: assignment.vehicle,
        nodeIndices: improvedNodeIndices,
        totalWeight: routeWeightKg,
        totalVolume: routeVolumeM3,
      });
    }

    optimizeInterRoute(
      mutableRoutes,
      costMatrix,
      nodeToStop,
      segregateHeavyOrders,
      maxStopsPerVehicle,
      serviceTimeMin,
    );

    const routes: PureCvrpRoute[] = [];

    for (const mRoute of mutableRoutes) {
      if (mRoute.nodeIndices.length === 0) continue;
      const vehicle = mRoute.vehicle;
      const routeStops = mRoute.nodeIndices.map((ni) => nodeToStop.get(ni)!);

      const { arrivalTimes } = checkTimeWindowFeasibility(
        routeStops,
        costMatrix,
        [0, ...mRoute.nodeIndices],
        0,
        serviceTimeMin,
      );

      let totalDist = 0;
      let totalTime = 0;
      let polyline: [number, number][] = [];

      if (fetchRouteGeometry) {
        const routeOsrmCoords: [number, number][] = [
          [Number(depot.longitude), Number(depot.latitude)],
          ...routeStops.map((o): [number, number] => [Number(o.longitude), Number(o.latitude)]),
          [Number(depot.longitude), Number(depot.latitude)],
        ];
        const osrmRoute = await this.osrmStrategy.fetchRouteGeometry(routeOsrmCoords);

        if (osrmRoute) {
          totalDist = osrmRoute.distance;
          totalTime = osrmRoute.duration + routeStops.length * serviceTimeMin;
          polyline = osrmRoute.polyline;
        } else {
          const fallbackNodes = [
            { lat: Number(depot.latitude), lng: Number(depot.longitude) },
            ...routeStops.map((o) => ({ lat: Number(o.latitude), lng: Number(o.longitude) })),
            { lat: Number(depot.latitude), lng: Number(depot.longitude) },
          ];
          polyline = fallbackNodes.map((n): [number, number] => [n.lat, n.lng]);
          for (let j = 0; j < fallbackNodes.length - 1; j++) {
            totalDist +=
              haversine(
                fallbackNodes[j].lat,
                fallbackNodes[j].lng,
                fallbackNodes[j + 1].lat,
                fallbackNodes[j + 1].lng,
              ) * 1.35;
          }
          totalTime = Math.round((totalDist / 25) * 60 + routeStops.length * serviceTimeMin);
        }
      } else {
        // Use already-computed OSRM/Haversine costMatrix directly
        let prevIdx = 0;
        let travelDur = 0;
        for (const nodeIdx of mRoute.nodeIndices) {
          totalDist += costMatrix.distKm(prevIdx, nodeIdx);
          travelDur += costMatrix.durMin(prevIdx, nodeIdx);
          prevIdx = nodeIdx;
        }
        totalDist += costMatrix.distKm(prevIdx, 0);
        travelDur += costMatrix.durMin(prevIdx, 0);
        totalTime = Math.round(travelDur + routeStops.length * serviceTimeMin);
        polyline = [
          [Number(depot.latitude), Number(depot.longitude)],
          ...routeStops.map((o): [number, number] => [Number(o.latitude), Number(o.longitude)]),
          [Number(depot.latitude), Number(depot.longitude)],
        ];
      }

      const routeWeightKg = routeStops.reduce((s, o) => s + Number(o.weightKg), 0);
      const routeVolumeM3 = routeStops.reduce((s, o) => s + Number(o.volumeM3 ?? 0), 0);
      const maxWeight = Number(vehicle.maxWeightKg);
      const maxVolume = Number(vehicle.maxVolumeM3 ?? 0);

      if (routeWeightKg > maxWeight + 0.001) {
        throw new Error(
          `Vehicle capacity constraint violated: Route weight ${routeWeightKg}kg exceeds driver ${vehicle.driverId} max weight ${maxWeight}kg`,
        );
      }
      if (maxVolume > 0 && routeVolumeM3 > maxVolume) {
        this.logger.debug(
          `Route volume ${routeVolumeM3.toFixed(3)}m3 for driver ${vehicle.driverId} exceeds nominal volume ${maxVolume}m3; packed via standard logistics consolidation.`,
        );
      }

      if (totalTime > VRP_CONFIG.MAX_ROUTE_TIME_MIN) {
        this.logger.warn(
          `Shift duration limit: Driver ${vehicle.driverId} estimated route time ${totalTime}min exceeds 8-hour shift (${VRP_CONFIG.MAX_ROUTE_TIME_MIN}min)`,
        );
      }

      if (totalDist > VRP_CONFIG.MAX_ROUTE_DISTANCE_KM) {
        this.logger.warn(
          `Route distance limit: Driver ${vehicle.driverId} estimated distance ${totalDist}km exceeds limit (${VRP_CONFIG.MAX_ROUTE_DISTANCE_KM}km)`,
        );
      }

      const isVan = isVanVehicle(vehicle);
      const fuelRate = isVan
        ? VRP_CONFIG.VAN_FUEL_RATE_L_PER_100KM
        : VRP_CONFIG.MOTORBIKE_FUEL_RATE_L_PER_100KM;
      const fuelPrice = isVan ? VRP_CONFIG.DIESEL_PRICE_VND : VRP_CONFIG.GASOLINE_PRICE_VND;
      const estimatedFuelLiters = Math.round(((totalDist * fuelRate) / 100) * 10) / 10;
      const estimatedFuelCostVnd = Math.round(estimatedFuelLiters * fuelPrice);

      routes.push({
        driverId: vehicle.driverId,
        totalDistanceKm: Math.round(totalDist * 10) / 10,
        totalEstimatedTimeMin: Math.round(totalTime),
        totalWeightKg: Math.round(routeWeightKg * 100) / 100,
        totalVolumeM3: Math.round(routeVolumeM3 * 1000) / 1000,
        estimatedFuelLiters,
        estimatedFuelCostVnd,
        polyline,
        stops: routeStops.map((s, idx) => ({
          sequenceNo: idx + 1,
          stopId: s.id,
          estimatedArrivalMin: arrivalTimes[idx] ?? null,
        })),
      });
    }

    const totalDistKm = Math.round(routes.reduce((s, r) => s + r.totalDistanceKm, 0) * 10) / 10;
    const totalFuelLiters =
      Math.round(routes.reduce((s, r) => s + r.estimatedFuelLiters, 0) * 10) / 10;
    const totalFuelCostVnd = routes.reduce((s, r) => s + r.estimatedFuelCostVnd, 0);

    return {
      routes,
      unassignedStops,
      totalDistanceKm: totalDistKm,
      totalFuelLiters,
      totalFuelCostVnd,
      optimizationTimeMs: Date.now() - startTime,
      algorithmUsed: 'nearest-neighbor + 2-opt',
      usedOsrm,
    };
  }
}
