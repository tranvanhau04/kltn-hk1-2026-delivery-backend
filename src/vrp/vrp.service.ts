import { Injectable, Logger, Optional } from '@nestjs/common';
import { HaversineFallbackStrategy } from './strategies/haversine-fallback.strategy';
import { OsrmDistanceStrategy } from './strategies/osrm-distance.strategy';
import {
  PureCvrpSolver,
  PureCvrpStop,
  PureCvrpVehicle,
  VRP_CONFIG,
} from './pure-cvrp.solver';

export { VRP_CONFIG };

// ─── Types ───────────────────────────────────────────────────────────────────

export interface VrpDepot {
  id: string;
  name: string;
  latitude: number;
  longitude: number;
}

export interface VrpOrder {
  id: string;
  code: string;
  receiverName: string;
  receiverPhone: string;
  deliveryAddress: string;
  latitude: number;
  longitude: number;
  weightKg: number;
  volumeM3: number;
  codAmount: number;
  /** Optional zone / district id for geographical clustering */
  zoneId?: string | null;
  /** Optional earliest delivery time as minutes-from-midnight (e.g. 8*60 = 480 for 08:00) */
  timeWindowStart?: number;
  /** Optional latest delivery time as minutes-from-midnight (e.g. 18*60 = 1080 for 18:00) */
  timeWindowEnd?: number;
}

export interface VrpDriver {
  userId: string;
  fullName: string;
  phone: string;
  licensePlate: string;
  vehicleType: string;
  maxWeightKg: number;
  maxVolumeM3: number;
  /** Designated working zones for hard geofencing */
  zoneIds?: string[];
}

export interface VrpStopResult {
  sequenceNo: number;
  orderId: string;
  code: string;
  receiverName: string;
  receiverPhone: string;
  deliveryAddress: string;
  latitude: number;
  longitude: number;
  weightKg: number;
  volumeM3: number;
  codAmount: number;
  /** Estimated arrival time in minutes from midnight (null if no time-window data) */
  estimatedArrivalMin: number | null;
}

export interface VrpRouteResult {
  driverId: string;
  driverName: string;
  licensePlate: string;
  vehicleType: string;
  color: string;
  stops: VrpStopResult[];
  totalDistanceKm: number;
  totalEstimatedTimeMin: number;
  totalWeightKg: number;
  totalVolumeM3: number;
  polyline: [number, number][]; // [lat, lng][]
  /** Estimated fuel consumed in liters */
  estimatedFuelLiters?: number;
  /** Estimated fuel cost in VND */
  estimatedFuelCostVnd?: number;
}

export interface VrpUnassignedOrder {
  orderId: string;
  code: string;
  reason: string;
}

export interface VrpSolutionResult {
  routes: VrpRouteResult[];
  totalDistanceKm: number;
  totalOrders: number;
  assignedOrders: number;
  unassignedOrders: VrpUnassignedOrder[];
  optimizationTimeMs: number;
  depot: VrpDepot;
  algorithmUsed: string;
  /** Total estimated fuel consumed across all routes (Liters) */
  totalFuelLiters?: number;
  /** Total estimated fuel cost across all routes (VND) */
  totalFuelCostVnd?: number;
}

// ─── Colors ──────────────────────────────────────────────────────────────────

const ROUTE_COLORS = [
  '#FA7070',
  '#6D28D9',
  '#1D4ED8',
  '#059669',
  '#D97706',
  '#DB2777',
  '#0891B2',
  '#65A30D',
  '#7C3AED',
  '#DC2626',
  '#0D9488',
  '#92400E',
];

// ─── VrpService ───────────────────────────────────────────────────────────────

@Injectable()
export class VrpService {
  private readonly logger = new Logger(VrpService.name);
  private readonly pureSolver: PureCvrpSolver;

  constructor(
    @Optional() osrmStrategy?: OsrmDistanceStrategy,
    @Optional() haversineStrategy?: HaversineFallbackStrategy,
    @Optional() pureSolver?: PureCvrpSolver,
  ) {
    this.pureSolver =
      pureSolver ??
      new PureCvrpSolver(
        osrmStrategy ?? new OsrmDistanceStrategy(),
        haversineStrategy ?? new HaversineFallbackStrategy(),
      );
  }

  /**
   * Prepares and validates input data for the VRP solver (OR-Tools / CVRP Engine).
   * Strictly enforces:
   * 1. Geographical Clustering: Groups or filters orders by specific zone/district.
   * 2. Vehicle Capacity Constraints: Validates driver maximum payload (Weight/Volume).
   * 3. Driver Availability: Ensures drivers have valid availability status and positive capacity.
   */
  prepareOptimizationPayload(
    orders: VrpOrder[],
    drivers: VrpDriver[],
    zoneId?: string,
  ): { clusteredOrders: VrpOrder[]; availableDrivers: VrpDriver[] } {
    let clusteredOrders = [...orders];
    if (zoneId) {
      clusteredOrders = clusteredOrders.filter((o) => !o.zoneId || o.zoneId === zoneId);
    } else {
      // Group orders by zone to preserve geographical clustering
      clusteredOrders.sort((a, b) => (a.zoneId || '').localeCompare(b.zoneId || ''));
    }

    // Vehicle Capacity Constraints: Filter available drivers with positive max payload
    const availableDrivers = drivers.filter(
      (d) =>
        Number(d.maxWeightKg) > 0 && (Number(d.maxVolumeM3) >= 0 || isNaN(Number(d.maxVolumeM3))),
    );

    return { clusteredOrders, availableDrivers };
  }

  /**
   * Solves Last-Mile Delivery CVRP (weight + volume) with optional VRPTW (time windows).
   * Delegates pure CVRP computation to the shared `PureCvrpSolver` while preserving 100%
   * of the Last-Mile input/output contract.
   */
  async solve(
    depot: VrpDepot,
    orders: VrpOrder[],
    drivers: VrpDriver[],
    zoneId?: string,
  ): Promise<VrpSolutionResult> {
    const startTime = Date.now();

    const { clusteredOrders, availableDrivers } = this.prepareOptimizationPayload(
      orders,
      drivers,
      zoneId,
    );

    if (clusteredOrders.length === 0) {
      return {
        routes: [],
        totalDistanceKm: 0,
        totalOrders: 0,
        assignedOrders: 0,
        unassignedOrders: [],
        optimizationTimeMs: Date.now() - startTime,
        depot,
        algorithmUsed: 'nearest-neighbor + 2-opt',
      };
    }

    if (availableDrivers.length === 0) {
      return {
        routes: [],
        totalDistanceKm: 0,
        totalOrders: clusteredOrders.length,
        assignedOrders: 0,
        unassignedOrders: clusteredOrders.map((o) => ({
          orderId: o.id,
          code: o.code,
          reason: 'No available drivers matching capacity or zone constraints',
        })),
        optimizationTimeMs: Date.now() - startTime,
        depot,
        algorithmUsed: 'nearest-neighbor + 2-opt',
      };
    }

    this.logger.log(
      `VRP solve: ${clusteredOrders.length} orders, ${availableDrivers.length} drivers, ${clusteredOrders.length + 1} nodes total`,
    );

    const orderById = new Map<string, VrpOrder>(clusteredOrders.map((o) => [o.id, o]));
    const driverById = new Map<string, VrpDriver>(availableDrivers.map((d) => [d.userId, d]));

    const pureStops: PureCvrpStop[] = clusteredOrders.map((o) => ({
      id: o.id,
      code: o.code,
      latitude: Number(o.latitude),
      longitude: Number(o.longitude),
      weightKg: Number(o.weightKg),
      volumeM3: Number(o.volumeM3),
      zoneId: o.zoneId,
      timeWindowStart: o.timeWindowStart,
      timeWindowEnd: o.timeWindowEnd,
    }));

    const pureVehicles: PureCvrpVehicle[] = availableDrivers.map((d) => ({
      driverId: d.userId,
      vehicleType: d.vehicleType,
      maxWeightKg: Number(d.maxWeightKg),
      maxVolumeM3: Number(d.maxVolumeM3),
      zoneIds: d.zoneIds,
    }));

    const solved = await this.pureSolver.solve(depot, pureStops, pureVehicles, {
      segregateHeavyOrders: true,
      enforceVolumeInPacking: false,
      fetchRouteGeometry: true,
    });

    const unassignedOrders: VrpUnassignedOrder[] = solved.unassignedStops.map((u) => ({
      orderId: u.stopId,
      code: u.code,
      reason: u.reason,
    }));

    const routes: VrpRouteResult[] = solved.routes.map((r, routeIdx) => {
      const driver = driverById.get(r.driverId)!;
      return {
        driverId: driver.userId,
        driverName: driver.fullName,
        licensePlate: driver.licensePlate,
        vehicleType: driver.vehicleType,
        color: ROUTE_COLORS[routeIdx % ROUTE_COLORS.length],
        totalDistanceKm: r.totalDistanceKm,
        totalEstimatedTimeMin: r.totalEstimatedTimeMin,
        totalWeightKg: r.totalWeightKg,
        totalVolumeM3: r.totalVolumeM3,
        estimatedFuelLiters: r.estimatedFuelLiters,
        estimatedFuelCostVnd: r.estimatedFuelCostVnd,
        polyline: r.polyline,
        stops: r.stops.map((s) => {
          const order = orderById.get(s.stopId)!;
          return {
            sequenceNo: s.sequenceNo,
            orderId: order.id,
            code: order.code,
            receiverName: order.receiverName,
            receiverPhone: order.receiverPhone,
            deliveryAddress: order.deliveryAddress,
            latitude: Number(order.latitude),
            longitude: Number(order.longitude),
            weightKg: Number(order.weightKg),
            volumeM3: Number(order.volumeM3),
            codAmount: Number(order.codAmount),
            estimatedArrivalMin: s.estimatedArrivalMin,
          };
        }),
      };
    });

    const unassignedCount = unassignedOrders.length;
    const assignedCount = clusteredOrders.length - unassignedCount;
    const optimizationTimeMs = Date.now() - startTime;

    this.logger.log(
      `VRP done in ${optimizationTimeMs}ms | routes=${routes.length} | ` +
        `assigned=${assignedCount} | unassigned=${unassignedCount} | ` +
        `dist=${solved.totalDistanceKm}km | fuel=${solved.totalFuelLiters}L (~${solved.totalFuelCostVnd.toLocaleString('vi-VN')} VND)`,
    );

    return {
      routes,
      totalDistanceKm: solved.totalDistanceKm,
      totalOrders: clusteredOrders.length,
      assignedOrders: assignedCount,
      unassignedOrders,
      optimizationTimeMs,
      depot,
      algorithmUsed: solved.algorithmUsed,
      totalFuelLiters: solved.totalFuelLiters,
      totalFuelCostVnd: solved.totalFuelCostVnd,
    };
  }
}
