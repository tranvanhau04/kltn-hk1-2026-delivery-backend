import { Injectable, Logger, Optional } from '@nestjs/common';
import { InjectRepository } from '@nestjs/typeorm';
import { Repository } from 'typeorm';
import { v4 as uuidv4 } from 'uuid';
import {
  EtaModelSnapshot,
  EtaModelType,
  EtaModelWeightsJson,
} from '../entities/eta-model-snapshot.entity';
import { Stop } from '../entities/stop.entity';
import { Route } from '../entities/route.entity';
import { Driver } from '../entities/driver.entity';
import {
  ETA_FEATURE_NAMES,
  EtaErrorMetrics,
  EtaFeatureInput,
  EtaTrainingSample,
  computeEtaMetrics,
  fitRidgeEtaModel,
  isVietnamRushHour,
  predictBaselineDurationMin,
  predictEtaDurationMin,
} from './eta-regression.model';

/** Minimum number of completed historical stops required before trusting ML regression over baseline. */
export const ETA_MIN_REAL_SAMPLES = 30;

export interface EtaPredictionResult {
  durationMin: number;
  etaAt: Date;
  modelVersion: string;
  modelType: EtaModelType;
  isFallback: boolean;
}

export interface EtaTrainResult {
  activated: boolean;
  reason: string;
  sampleCount: number;
  minRequired: number;
  selectedModelType: EtaModelType;
  modelVersion: string;
  baselineMetrics: EtaErrorMetrics | null;
  ridgeMetrics: EtaErrorMetrics | null;
  weightedMetrics: EtaErrorMetrics | null;
}

@Injectable()
export class EtaService {
  private readonly logger = new Logger(EtaService.name);
  private cachedActiveSnapshot: EtaModelSnapshot | null | undefined = undefined;

  constructor(
    @Optional()
    @InjectRepository(EtaModelSnapshot)
    private readonly snapshotRepo?: Repository<EtaModelSnapshot>,
    @Optional()
    @InjectRepository(Stop)
    private readonly stopRepo?: Repository<Stop>,
    @Optional()
    @InjectRepository(Route)
    private readonly routeRepo?: Repository<Route>,
    @Optional()
    @InjectRepository(Driver)
    private readonly driverRepo?: Repository<Driver>,
  ) {}

  async getActiveSnapshot(): Promise<EtaModelSnapshot | null> {
    if (!this.snapshotRepo) return null;
    if (this.cachedActiveSnapshot !== undefined) {
      return this.cachedActiveSnapshot;
    }
    const active = await this.snapshotRepo
      .findOne({ where: { isActive: true }, order: { createdAt: 'DESC' } })
      .catch(() => null);
    this.cachedActiveSnapshot = active ?? null;
    return this.cachedActiveSnapshot;
  }

  /**
   * Predicts cumulative/leg delivery duration and target ETA timestamp.
   * Automatically falls back to deterministic baseline if no active trained model exists.
   */
  async predictEta(departureAt: Date, features: EtaFeatureInput): Promise<EtaPredictionResult> {
    const active = await this.getActiveSnapshot();
    let durationMin: number;
    let modelVersion = 'baseline-v1';
    let modelType: EtaModelType = 'BASELINE_FALLBACK';
    let isFallback = true;

    if (active && active.modelType !== 'BASELINE_FALLBACK' && active.weightsJson) {
      durationMin = predictEtaDurationMin(active.weightsJson, features);
      modelVersion = active.modelVersion;
      modelType = active.modelType;
      isFallback = false;
    } else {
      durationMin = predictBaselineDurationMin(features);
    }

    const etaAt = new Date(departureAt.getTime() + Math.round(durationMin) * 60_000);
    return { durationMin, etaAt, modelVersion, modelType, isFallback };
  }

  /**
   * Collects completed historical delivery samples from DB (`stops` with `arrivedAt`).
   */
  async loadHistoricalSamples(): Promise<EtaTrainingSample[]> {
    if (!this.stopRepo || !this.routeRepo || !this.driverRepo) return [];

    const stops = await this.stopRepo
      .createQueryBuilder('stop')
      .leftJoinAndSelect('stop.order', 'order')
      .where('stop.arrivedAt IS NOT NULL')
      .andWhere('stop.status = :status', { status: 'COMPLETED' })
      .orderBy('stop.arrivedAt', 'ASC')
      .getMany();

    if (stops.length === 0) return [];

    const routeIds = [...new Set(stops.map((s) => s.routeId))];
    const routes = routeIds.length
      ? await this.routeRepo
          .createQueryBuilder('r')
          .where('r.id IN (:...ids)', { ids: routeIds })
          .getMany()
      : [];
    const routeMap = new Map(routes.map((r) => [r.id, r]));

    const driverIds = [...new Set(routes.map((r) => r.driverId))];
    const drivers = driverIds.length
      ? await this.driverRepo
          .createQueryBuilder('d')
          .where('d.userId IN (:...ids)', { ids: driverIds })
          .getMany()
      : [];
    const driverMap = new Map(drivers.map((d) => [d.userId, d]));

    const samples: EtaTrainingSample[] = [];
    for (const stop of stops) {
      const route = routeMap.get(stop.routeId);
      if (!route || !stop.arrivedAt) continue;

      const departure = route.startTime ?? route.createdAt;
      const actualDurationMin = (stop.arrivedAt.getTime() - departure.getTime()) / 60_000;
      if (!Number.isFinite(actualDurationMin) || actualDurationMin < 2 || actualDurationMin > 480) {
        continue;
      }

      const driver = driverMap.get(route.driverId);
      const isVan =
        Boolean(driver) &&
        (Number(driver!.maxWeightKg) >= 500 ||
          driver!.vehicleType.toUpperCase().includes('VAN') ||
          driver!.vehicleType.toUpperCase().includes('TRUCK'));

      const baselineDurationMin =
        stop.baselineDurationMin !== null && stop.baselineDurationMin !== undefined
          ? Number(stop.baselineDurationMin)
          : Math.max(5, Number(route.totalEstimatedTimeMin || 30) * 0.4);

      const distanceKm = Math.max(0.5, Number(route.totalDistanceKm || 5) / 5);
      const day = departure.getUTCDay();

      samples.push({
        features: {
          baselineDurationMin,
          distanceKm,
          sequenceNo: stop.sequenceNo,
          isRushHour: isVietnamRushHour(departure),
          isWeekend: day === 0 || day === 6,
          isVan,
          weightKg: Number(stop.order?.weightKg ?? 2),
        },
        actualDurationMin,
        observedAt: stop.arrivedAt,
      });
    }

    return samples;
  }

  /**
   * Trains Ridge Regression & Recency-Weighted Ridge Regression on historical stops
   * using a chronological 80/20 train/test split and enforces a strict data-sufficiency guard.
   */
  async trainFromHistory(): Promise<EtaTrainResult> {
    const samples = await this.loadHistoricalSamples();
    if (samples.length < ETA_MIN_REAL_SAMPLES) {
      return {
        activated: false,
        reason: `Chưa đủ dữ liệu thực tế (${samples.length}/${ETA_MIN_REAL_SAMPLES} điểm dừng hoàn tất có arrivedAt). Giữ nguyên mô hình baseline fallback.`,
        sampleCount: samples.length,
        minRequired: ETA_MIN_REAL_SAMPLES,
        selectedModelType: 'BASELINE_FALLBACK',
        modelVersion: 'baseline-v1',
        baselineMetrics: null,
        ridgeMetrics: null,
        weightedMetrics: null,
      };
    }

    const sorted = [...samples].sort((a, b) => a.observedAt.getTime() - b.observedAt.getTime());
    const splitIdx = Math.floor(sorted.length * 0.8);
    const train = sorted.slice(0, splitIdx);
    const test = sorted.slice(splitIdx);
    const testActuals = test.map((s) => s.actualDurationMin);

    const baselinePreds = test.map((s) => predictBaselineDurationMin(s.features));
    const baselineMetrics = computeEtaMetrics(testActuals, baselinePreds);

    const ridgeWeights = fitRidgeEtaModel(train, { lambda: 1.0 });
    const ridgePreds = test.map((s) => predictEtaDurationMin(ridgeWeights, s.features));
    const ridgeMetrics = computeEtaMetrics(testActuals, ridgePreds);

    const weightedWeights = fitRidgeEtaModel(train, { lambda: 1.0, decayPerDay: 0.05 });
    const weightedPreds = test.map((s) => predictEtaDurationMin(weightedWeights, s.features));
    const weightedMetrics = computeEtaMetrics(testActuals, weightedPreds);

    // Choose the best model based on lowest RMSE on chronological hold-out test set
    let selectedType: EtaModelType = 'BASELINE_FALLBACK';
    let selectedMetrics = baselineMetrics;
    let selectedWeights: EtaModelWeightsJson = {
      featureNames: [...ETA_FEATURE_NAMES],
      means: new Array<number>(ETA_FEATURE_NAMES.length).fill(0),
      stds: new Array<number>(ETA_FEATURE_NAMES.length).fill(1),
      coefficients: new Array<number>(ETA_FEATURE_NAMES.length).fill(0),
      intercept: 0,
      lambda: 0,
    };

    if (ridgeMetrics.rmseMin < selectedMetrics.rmseMin) {
      selectedType = 'RIDGE_REGRESSION';
      selectedMetrics = ridgeMetrics;
      selectedWeights = ridgeWeights;
    }
    if (weightedMetrics.rmseMin < selectedMetrics.rmseMin) {
      selectedType = 'WEIGHTED_REGRESSION';
      selectedMetrics = weightedMetrics;
      selectedWeights = weightedWeights;
    }

    const version = `eta-${selectedType.toLowerCase()}-${Date.now()}`;
    const shouldActivate = selectedType !== 'BASELINE_FALLBACK';

    if (this.snapshotRepo) {
      if (shouldActivate) {
        await this.snapshotRepo.update({ isActive: true }, { isActive: false });
      }
      const entity = this.snapshotRepo.create({
        id: uuidv4(),
        modelVersion: version,
        modelType: selectedType,
        isActive: shouldActivate,
        sampleCount: sorted.length,
        trainSamples: train.length,
        testSamples: test.length,
        weightsJson: selectedWeights,
        maeMin: selectedMetrics.maeMin,
        rmseMin: selectedMetrics.rmseMin,
        mapePct: selectedMetrics.mapePct,
        baselineMaeMin: baselineMetrics.maeMin,
        baselineRmseMin: baselineMetrics.rmseMin,
        baselineMapePct: baselineMetrics.mapePct,
        notes: shouldActivate
          ? `Kích hoạt tự động (${selectedType}) do RMSE giảm từ ${baselineMetrics.rmseMin} → ${selectedMetrics.rmseMin} phút trên tập kiểm thử 20%.`
          : `Giữ baseline vì mô hình hồi quy chưa cải thiện RMSE so với baseline (${baselineMetrics.rmseMin} phút).`,
      });
      await this.snapshotRepo.save(entity);
      this.cachedActiveSnapshot = shouldActivate ? entity : null;
    }

    this.logger.log(
      `ETA train complete: n=${sorted.length}, selected=${selectedType}, rmse=${selectedMetrics.rmseMin} (baseline=${baselineMetrics.rmseMin})`,
    );

    return {
      activated: shouldActivate,
      reason: shouldActivate
        ? `Đã huấn luyện và kích hoạt ${selectedType} (${sorted.length} mẫu).`
        : `Đã huấn luyện nhưng giữ baseline do chưa cải thiện RMSE.`,
      sampleCount: sorted.length,
      minRequired: ETA_MIN_REAL_SAMPLES,
      selectedModelType: selectedType,
      modelVersion: version,
      baselineMetrics,
      ridgeMetrics,
      weightedMetrics,
    };
  }

  async getMetrics() {
    const active = await this.getActiveSnapshot();
    const recentSnapshots = this.snapshotRepo
      ? await this.snapshotRepo.find({ order: { createdAt: 'DESC' }, take: 10 }).catch(() => [])
      : [];

    const availableSamples = await this.stopRepo
      ?.count({ where: { status: 'COMPLETED' } })
      .catch(() => 0);

    // Build predicted vs actual ETA comparison rows from completed stops
    const comparedStops = this.stopRepo
      ? await this.stopRepo
          .createQueryBuilder('stop')
          .leftJoinAndSelect('stop.order', 'order')
          .where('stop.status = :status', { status: 'COMPLETED' })
          .andWhere('stop.arrivedAt IS NOT NULL')
          .andWhere('stop.predictedEtaAt IS NOT NULL')
          .orderBy('stop.arrivedAt', 'DESC')
          .take(20)
          .getMany()
          .catch(() => [])
      : [];

    const recentComparisons = comparedStops
      .map((s) => {
        const predictedAt = s.predictedEtaAt ? new Date(s.predictedEtaAt) : null;
        const arrivedAt = s.arrivedAt ? new Date(s.arrivedAt) : null;
        const errorMin =
          predictedAt && arrivedAt
            ? Math.round(((arrivedAt.getTime() - predictedAt.getTime()) / 60_000) * 10) / 10
            : null;
        return {
          stopId: s.id,
          orderId: s.orderId,
          orderCode: s.order?.code ?? s.orderId.slice(0, 8),
          sequenceNo: s.sequenceNo,
          etaModelVersion: s.etaModelVersion ?? 'baseline-v1',
          baselineDurationMin:
            s.baselineDurationMin !== null && s.baselineDurationMin !== undefined
              ? Number(s.baselineDurationMin)
              : null,
          predictedEtaAt: predictedAt?.toISOString() ?? null,
          arrivedAt: arrivedAt?.toISOString() ?? null,
          errorMin,
        };
      })
      .filter((r) => r.errorMin !== null && Math.abs(r.errorMin) <= 1440);

    const absErrors = recentComparisons.map((r) => Math.abs(r.errorMin as number));
    const liveMaeMin =
      absErrors.length > 0
        ? Math.round((absErrors.reduce((a, b) => a + b, 0) / absErrors.length) * 100) / 100
        : null;
    const liveRmseMin =
      absErrors.length > 0
        ? Math.round(Math.sqrt(absErrors.reduce((a, b) => a + b * b, 0) / absErrors.length) * 100) /
          100
        : null;

    return {
      dataSufficient: (availableSamples ?? 0) >= ETA_MIN_REAL_SAMPLES,
      availableCompletedStops: availableSamples ?? 0,
      minRequiredSamples: ETA_MIN_REAL_SAMPLES,
      activeModel: active
        ? {
            modelVersion: active.modelVersion,
            modelType: active.modelType,
            sampleCount: active.sampleCount,
            maeMin: active.maeMin !== null ? Number(active.maeMin) : null,
            rmseMin: active.rmseMin !== null ? Number(active.rmseMin) : null,
            mapePct: active.mapePct !== null ? Number(active.mapePct) : null,
            baselineMaeMin: active.baselineMaeMin !== null ? Number(active.baselineMaeMin) : null,
            baselineRmseMin:
              active.baselineRmseMin !== null ? Number(active.baselineRmseMin) : null,
            baselineMapePct:
              active.baselineMapePct !== null ? Number(active.baselineMapePct) : null,
            notes: active.notes,
            createdAt: active.createdAt,
          }
        : {
            modelVersion: 'baseline-v1',
            modelType: 'BASELINE_FALLBACK' as EtaModelType,
            notes:
              'Chưa có mô hình hồi quy được kích hoạt; đang dùng ước tính baseline (OSRM/Haversine + thời gian phục vụ cố định 8 phút/điểm).',
          },
      liveEvaluation: {
        comparedCount: recentComparisons.length,
        maeMin: liveMaeMin,
        rmseMin: liveRmseMin,
      },
      recentSnapshots: recentSnapshots.map((s) => ({
        id: s.id,
        modelVersion: s.modelVersion,
        modelType: s.modelType,
        isActive: s.isActive,
        sampleCount: s.sampleCount,
        trainSamples: s.trainSamples,
        testSamples: s.testSamples,
        maeMin: s.maeMin !== null ? Number(s.maeMin) : null,
        rmseMin: s.rmseMin !== null ? Number(s.rmseMin) : null,
        mapePct: s.mapePct !== null ? Number(s.mapePct) : null,
        baselineMaeMin: s.baselineMaeMin !== null ? Number(s.baselineMaeMin) : null,
        baselineRmseMin: s.baselineRmseMin !== null ? Number(s.baselineRmseMin) : null,
        baselineMapePct: s.baselineMapePct !== null ? Number(s.baselineMapePct) : null,
        notes: s.notes,
        createdAt: s.createdAt,
      })),
      recentComparisons,
    };
  }
}
