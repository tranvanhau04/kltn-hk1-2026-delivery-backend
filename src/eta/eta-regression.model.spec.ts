import {
  computeEtaMetrics,
  EtaTrainingSample,
  fitRidgeEtaModel,
  predictBaselineDurationMin,
  predictEtaDurationMin,
} from './eta-regression.model';

function generateEtaSimSamples(count: number): EtaTrainingSample[] {
  const out: EtaTrainingSample[] = [];
  const start = new Date('2026-10-01T00:00:00Z').getTime();

  for (let i = 0; i < count; i++) {
    // Deterministic pseudo-random sequence
    const s = Math.sin(i * 12.9898) * 43758.5453;
    const u1 = s - Math.floor(s);
    const s2 = Math.sin(i * 78.233 + 1.5) * 43758.5453;
    const u2 = s2 - Math.floor(s2);

    const distanceKm = 1 + u1 * 14;
    const baselineDurationMin = distanceKm * 2.0; // 30 km/h ideal
    const sequenceNo = 1 + (i % 12);
    const isRushHour = i % 3 === 0;
    const isWeekend = i % 7 === 0 || i % 7 === 6;
    const isVan = i % 5 === 0;
    const weightKg = isVan ? 25 + u2 * 30 : 1 + u2 * 8;

    // Ground truth urban HCMC delay process (rush hour + stop overhead + drift)
    const driftFactor = i > count * 0.6 ? 1.12 : 1.0;
    const noise = (u2 - 0.5) * 6;
    const actualDurationMin =
      driftFactor *
        (baselineDurationMin * (isRushHour ? 1.45 : 1.08) +
          sequenceNo * 9.5 +
          (isVan ? 7 : 0) -
          (isWeekend ? 4 : 0)) +
      noise;

    out.push({
      features: {
        baselineDurationMin,
        distanceKm,
        sequenceNo,
        isRushHour,
        isWeekend,
        isVan,
        weightKg,
      },
      actualDurationMin: Math.max(4, actualDurationMin),
      observedAt: new Date(start + i * 3600_000 * 6),
    });
  }
  return out;
}

describe('ETA Regression Models (Phase 3)', () => {
  it('fits Ridge & Weighted regression and significantly beats static baseline on hold-out test set', () => {
    const samples = generateEtaSimSamples(240);
    const split = Math.floor(samples.length * 0.8);
    const train = samples.slice(0, split);
    const test = samples.slice(split);
    const actuals = test.map((s) => s.actualDurationMin);

    const baseMetrics = computeEtaMetrics(
      actuals,
      test.map((s) => predictBaselineDurationMin(s.features)),
    );

    const ridge = fitRidgeEtaModel(train, { lambda: 1.0 });
    const ridgeMetrics = computeEtaMetrics(
      actuals,
      test.map((s) => predictEtaDurationMin(ridge, s.features)),
    );

    const weighted = fitRidgeEtaModel(train, { lambda: 1.0, decayPerDay: 0.04 });
    const weightedMetrics = computeEtaMetrics(
      actuals,
      test.map((s) => predictEtaDurationMin(weighted, s.features)),
    );

    expect(ridgeMetrics.maeMin).toBeLessThan(baseMetrics.maeMin);
    expect(ridgeMetrics.rmseMin).toBeLessThan(baseMetrics.rmseMin);
    expect(weightedMetrics.rmseMin).toBeLessThan(baseMetrics.rmseMin);
    expect(ridgeMetrics.mapePct).toBeLessThan(baseMetrics.mapePct);
  });

  it('handles empty training data gracefully', () => {
    const empty = fitRidgeEtaModel([]);
    expect(empty.intercept).toBe(0);
    expect(computeEtaMetrics([], []).sampleCount).toBe(0);
  });
});
