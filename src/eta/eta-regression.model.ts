import type { EtaModelWeightsJson } from '../entities/eta-model-snapshot.entity';

export const ETA_FEATURE_NAMES = [
  'baselineDurationMin',
  'distanceKm',
  'sequenceNo',
  'isRushHour',
  'isWeekend',
  'isVan',
  'weightKg',
] as const;

export interface EtaFeatureInput {
  baselineDurationMin: number;
  distanceKm: number;
  sequenceNo: number;
  isRushHour: boolean;
  isWeekend: boolean;
  isVan: boolean;
  weightKg: number;
}

export interface EtaTrainingSample {
  features: EtaFeatureInput;
  /** Actual cumulative or leg duration in minutes observed upon delivery */
  actualDurationMin: number;
  /** Timestamp used for chronological train/test split and recency weighting */
  observedAt: Date;
}

export interface EtaErrorMetrics {
  sampleCount: number;
  maeMin: number;
  rmseMin: number;
  mapePct: number;
  within15MinPct: number;
}

export function isVietnamRushHour(date: Date): boolean {
  // Convert UTC date to ICT (UTC+7)
  const ictHour = (date.getUTCHours() + 7) % 24;
  const ictMin = date.getUTCMinutes();
  const minuteOfDay = ictHour * 60 + ictMin;
  const morningRush = minuteOfDay >= 7 * 60 && minuteOfDay <= 9 * 60 + 30;
  const eveningRush = minuteOfDay >= 16 * 60 + 30 && minuteOfDay <= 19 * 60 + 30;
  return morningRush || eveningRush;
}

export function extractFeatureVector(f: EtaFeatureInput): number[] {
  return [
    Math.max(0, Number(f.baselineDurationMin) || 0),
    Math.max(0, Number(f.distanceKm) || 0),
    Math.max(1, Number(f.sequenceNo) || 1),
    f.isRushHour ? 1 : 0,
    f.isWeekend ? 1 : 0,
    f.isVan ? 1 : 0,
    Math.max(0, Number(f.weightKg) || 0),
  ];
}

function round2(v: number): number {
  return Math.round(v * 100) / 100;
}

/**
 * Computes standard ETA regression accuracy metrics: MAE, RMSE, MAPE, and within-15-min SLA.
 */
export function computeEtaMetrics(actuals: number[], predictions: number[]): EtaErrorMetrics {
  const n = Math.min(actuals.length, predictions.length);
  if (n === 0) {
    return { sampleCount: 0, maeMin: 0, rmseMin: 0, mapePct: 0, within15MinPct: 0 };
  }

  let absErrSum = 0;
  let sqErrSum = 0;
  let apeSum = 0;
  let apeCount = 0;
  let within15 = 0;

  for (let i = 0; i < n; i++) {
    const actual = actuals[i];
    const pred = predictions[i];
    const err = Math.abs(actual - pred);
    absErrSum += err;
    sqErrSum += err * err;
    if (actual > 1e-3) {
      apeSum += err / actual;
      apeCount++;
    }
    if (err <= 15) within15++;
  }

  return {
    sampleCount: n,
    maeMin: round2(absErrSum / n),
    rmseMin: round2(Math.sqrt(sqErrSum / n)),
    mapePct: apeCount > 0 ? round2((apeSum / apeCount) * 100) : 0,
    within15MinPct: round2((within15 / n) * 100),
  };
}

/**
 * Solves linear system A * x = b using Gaussian elimination with partial pivoting.
 */
function solveLinearSystem(A: number[][], b: number[]): number[] {
  const n = b.length;
  const aug = A.map((row, i) => [...row, b[i]]);

  for (let col = 0; col < n; col++) {
    let pivotRow = col;
    let maxVal = Math.abs(aug[col][col]);
    for (let r = col + 1; r < n; r++) {
      if (Math.abs(aug[r][col]) > maxVal) {
        maxVal = Math.abs(aug[r][col]);
        pivotRow = r;
      }
    }
    if (maxVal < 1e-12) {
      continue;
    }
    if (pivotRow !== col) {
      const tmp = aug[col];
      aug[col] = aug[pivotRow];
      aug[pivotRow] = tmp;
    }

    const pivot = aug[col][col];
    for (let r = col + 1; r < n; r++) {
      const factor = aug[r][col] / pivot;
      for (let c = col; c <= n; c++) {
        aug[r][c] -= factor * aug[col][c];
      }
    }
  }

  const x = new Array<number>(n).fill(0);
  for (let r = n - 1; r >= 0; r--) {
    if (Math.abs(aug[r][r]) < 1e-12) {
      x[r] = 0;
      continue;
    }
    let sum = aug[r][n];
    for (let c = r + 1; c < n; c++) {
      sum -= aug[r][c] * x[c];
    }
    x[r] = sum / aug[r][r];
  }
  return x;
}

/**
 * Fits standardized Ridge Regression (or exponentially recency-weighted Ridge Regression)
 * in Pure TypeScript with zero external ML dependencies.
 *
 * Solves: (X^T W X + λ I) β = X^T W y  (intercept is NOT penalized).
 */
export function fitRidgeEtaModel(
  samples: EtaTrainingSample[],
  options: { lambda?: number; decayPerDay?: number; referenceDate?: Date } = {},
): EtaModelWeightsJson {
  const n = samples.length;
  const p = ETA_FEATURE_NAMES.length;
  const lambda = options.lambda ?? 1.0;
  const decayPerDay = options.decayPerDay ?? 0;

  if (n === 0) {
    return {
      featureNames: [...ETA_FEATURE_NAMES],
      means: new Array<number>(p).fill(0),
      stds: new Array<number>(p).fill(1),
      coefficients: new Array<number>(p).fill(0),
      intercept: 0,
      lambda,
      ...(decayPerDay > 0 ? { decayPerDay } : {}),
    };
  }

  const rawX = samples.map((s) => extractFeatureVector(s.features));
  const y = samples.map((s) => Math.max(0, Number(s.actualDurationMin) || 0));

  const refMs = (
    options.referenceDate ??
    new Date(Math.max(...samples.map((s) => s.observedAt.getTime())))
  ).getTime();

  const weights = samples.map((s) => {
    if (decayPerDay <= 0) return 1;
    const ageDays = Math.max(0, (refMs - s.observedAt.getTime()) / (1000 * 60 * 60 * 24));
    return Math.exp(-decayPerDay * ageDays);
  });

  const sumW = weights.reduce((a, b) => a + b, 0) || 1;

  // Weighted feature means & stds
  const means = new Array<number>(p).fill(0);
  for (let j = 0; j < p; j++) {
    let acc = 0;
    for (let i = 0; i < n; i++) acc += weights[i] * rawX[i][j];
    means[j] = acc / sumW;
  }

  const stds = new Array<number>(p).fill(1);
  for (let j = 0; j < p; j++) {
    let acc = 0;
    for (let i = 0; i < n; i++) acc += weights[i] * (rawX[i][j] - means[j]) ** 2;
    const s = Math.sqrt(acc / sumW);
    stds[j] = s > 1e-8 ? s : 1;
  }

  // Weighted intercept mean(y)
  let yMean = 0;
  for (let i = 0; i < n; i++) yMean += weights[i] * y[i];
  yMean /= sumW;

  // Standardized matrix Z and centered y
  const Z = rawX.map((row) => row.map((val, j) => (val - means[j]) / stds[j]));

  const XtWX: number[][] = Array.from({ length: p }, () => new Array<number>(p).fill(0));
  const XtWy = new Array<number>(p).fill(0);

  for (let i = 0; i < n; i++) {
    const wi = weights[i];
    const yi = y[i] - yMean;
    for (let j = 0; j < p; j++) {
      const zwj = wi * Z[i][j];
      XtWy[j] += zwj * yi;
      for (let k = j; k < p; k++) {
        XtWX[j][k] += zwj * Z[i][k];
      }
    }
  }

  for (let j = 0; j < p; j++) {
    for (let k = 0; k < j; k++) XtWX[j][k] = XtWX[k][j];
    XtWX[j][j] += lambda;
  }

  const coefficients = solveLinearSystem(XtWX, XtWy);

  return {
    featureNames: [...ETA_FEATURE_NAMES],
    means: means.map((v) => Number(v.toFixed(6))),
    stds: stds.map((v) => Number(v.toFixed(6))),
    coefficients: coefficients.map((v) => Number(v.toFixed(6))),
    intercept: Number(yMean.toFixed(6)),
    lambda,
    ...(decayPerDay > 0 ? { decayPerDay } : {}),
  };
}

/**
 * Predicts delivery duration in minutes using a fitted snapshot (clamped to >= 2 minutes).
 */
export function predictEtaDurationMin(
  weights: EtaModelWeightsJson,
  features: EtaFeatureInput,
): number {
  const x = extractFeatureVector(features);
  let pred = weights.intercept;
  for (let j = 0; j < weights.coefficients.length; j++) {
    const std = weights.stds[j] || 1;
    pred += weights.coefficients[j] * ((x[j] - (weights.means[j] ?? 0)) / std);
  }
  return round2(Math.max(2, pred));
}

/** Baseline static estimate: raw travel duration + fixed service time overhead (8 min/stop). */
export function predictBaselineDurationMin(features: EtaFeatureInput): number {
  return round2(Math.max(2, features.baselineDurationMin + features.sequenceNo * 8));
}
