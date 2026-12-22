import { PureCvrpSolver } from '../pure-cvrp.solver';
import {
  solveClarkeWrightSavings,
  solveNearestNeighborOnly,
  solveSequentialRoundRobin,
} from './vrp-baselines';
import {
  generateSyntheticDataset,
  runProposedSolver,
} from './vrp-benchmark.runner';

describe('VRP Benchmark Suite (Phase 2)', () => {
  const scenario = {
    name: 'Test-30',
    numOrders: 30,
    numMotorbikes: 4,
    numVans: 1,
    radiusKm: 10,
    withTimeWindows: false,
  };

  it('produces reproducible datasets for the same seed', () => {
    const a = generateSyntheticDataset(scenario, 123);
    const b = generateSyntheticDataset(scenario, 123);
    expect(a.stops).toEqual(b.stops);
    expect(a.vehicles).toEqual(b.vehicles);
  });

  it('runs all baselines and proposed solver and outperforms sequential dispatch', async () => {
    const dataset = generateSyntheticDataset(scenario, 42);
    const seq = solveSequentialRoundRobin(dataset);
    const nn = solveNearestNeighborOnly(dataset);
    const cw = solveClarkeWrightSavings(dataset);
    const proposed = await runProposedSolver(dataset, new PureCvrpSolver());

    for (const m of [seq, nn, cw, proposed]) {
      expect(m.assignedOrders).toBe(scenario.numOrders);
      expect(m.totalDistanceKm).toBeGreaterThan(0);
      expect(m.totalFuelCostVnd).toBeGreaterThan(0);
    }

    // Spatial optimization methods must clearly beat sequential round-robin
    expect(proposed.totalDistanceKm).toBeLessThan(seq.totalDistanceKm);
    expect(cw.totalDistanceKm).toBeLessThan(seq.totalDistanceKm);
    expect(nn.totalDistanceKm).toBeLessThan(seq.totalDistanceKm);
  });
});
