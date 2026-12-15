import {
  Injectable,
  BadRequestException,
  NotFoundException,
  Inject,
  Optional,
} from '@nestjs/common';
import { CACHE_MANAGER } from '@nestjs/cache-manager';
import type { Cache } from 'cache-manager';
import { InjectRepository } from '@nestjs/typeorm';
import { Repository, DataSource, In, EntityManager } from 'typeorm';
import { CodSettlementStatus, FeePayer, Order, OrderStatus } from '../entities/order.entity';
import { Shift, ShiftStatus } from '../entities/shift.entity';
import { Driver, DriverShiftStatus } from '../entities/driver.entity';
import { ReconcileShiftDto } from './dto/reconcile-shift.dto';
import { BulkReconcileShiftsDto } from './dto/bulk-reconcile-shifts.dto';
import { JwtPayload } from '../auth/interfaces/jwt-payload.interface';
import { S3Service } from '../s3/s3.service';
import { ReportExporterFactory } from './exporters/report-exporter.factory';
import * as ExcelJS from 'exceljs';
import {
  startOfDay,
  endOfDay,
  startOfWeek,
  endOfWeek,
  startOfMonth,
  endOfMonth,
  startOfYear,
  endOfYear,
} from 'date-fns';
import {
  computeFullReconciledAllocation,
  getExpectedDriverCollectAmount,
  roundMoney,
} from '../common/utils/cod-accounting.util';

@Injectable()
export class ReportsService {
  private readonly exporterFactory: ReportExporterFactory;

  constructor(
    @InjectRepository(Order)
    private readonly orderRepo: Repository<Order>,
    @InjectRepository(Shift)
    private readonly shiftRepo: Repository<Shift>,
    @InjectRepository(Driver)
    private readonly driverRepo: Repository<Driver>,
    private readonly dataSource: DataSource,
    private readonly s3Service: S3Service,
    @Optional() exporterFactory?: ReportExporterFactory,
    @Optional()
    @Inject(CACHE_MANAGER)
    private readonly cacheManager?: Cache,
  ) {
    this.exporterFactory = exporterFactory ?? new ReportExporterFactory();
  }

  private async invalidateDashboardCache(): Promise<void> {
    if (this.cacheManager) {
      await this.cacheManager.del('dashboard_stats').catch(() => undefined);
    }
  }

  private formatDateKey(date: Date): string {
    const y = date.getFullYear();
    const m = String(date.getMonth() + 1).padStart(2, '0');
    const d = String(date.getDate()).padStart(2, '0');
    return `${y}-${m}-${d}`;
  }

  private formatDayMonth(date: Date): string {
    const d = String(date.getDate()).padStart(2, '0');
    const m = String(date.getMonth() + 1).padStart(2, '0');
    return `${d}/${m}`;
  }

  private parseLocalDate(raw: string): Date {
    const trimmed = raw.trim();
    const ymdMatch = /^(\d{4})-(\d{2})-(\d{2})$/.exec(trimmed);
    if (ymdMatch) {
      return new Date(Number(ymdMatch[1]), Number(ymdMatch[2]) - 1, Number(ymdMatch[3]));
    }
    return new Date(trimmed);
  }

  private toLocalDayStart(raw: string): Date {
    const d = this.parseLocalDate(raw);
    d.setHours(0, 0, 0, 0);
    return d;
  }

  private toLocalDayEnd(raw: string): Date {
    const d = this.parseLocalDate(raw);
    d.setHours(23, 59, 59, 999);
    return d;
  }

  private resolveCustomDateBounds(startDate: string, endDate: string): { start: Date; end: Date } {
    const parsedStart = this.parseLocalDate(startDate);
    const parsedEnd = this.parseLocalDate(endDate);
    if (isNaN(parsedStart.getTime()) || isNaN(parsedEnd.getTime())) {
      throw new BadRequestException('Khoảng thời gian chọn không hợp lệ (định dạng YYYY-MM-DD)');
    }
    const start = startOfDay(parsedStart);
    const end = endOfDay(parsedEnd);
    if (start > end) {
      throw new BadRequestException('Ngày bắt đầu không được lớn hơn ngày kết thúc');
    }
    return { start, end };
  }

  private buildMonthlyBuckets(start: Date, end: Date): Array<{ key: string; label: string }> {
    const buckets: Array<{ key: string; label: string }> = [];
    const cursor = new Date(start.getFullYear(), start.getMonth(), 1);
    const endMonth = new Date(end.getFullYear(), end.getMonth(), 1);
    const spansMultipleYears = start.getFullYear() !== end.getFullYear();

    while (cursor <= endMonth) {
      const year = cursor.getFullYear();
      const month = cursor.getMonth() + 1;
      const key = `${year}-${String(month).padStart(2, '0')}`;
      const label = spansMultipleYears ? `Tháng ${month}/${year}` : `Tháng ${month}`;
      buckets.push({ key, label });
      cursor.setMonth(cursor.getMonth() + 1);
    }

    return buckets;
  }

  private buildQuarterBuckets(): Array<{ quarter: number; label: string }> {
    return [
      { quarter: 1, label: 'Quý 1' },
      { quarter: 2, label: 'Quý 2' },
      { quarter: 3, label: 'Quý 3' },
      { quarter: 4, label: 'Quý 4' },
    ];
  }

  private getDateRange(
    period: 'week' | 'month' | 'quarter' | 'custom',
    startDate?: string,
    endDate?: string,
  ) {
    const now = new Date();
    let start: Date;
    let end: Date;

    if (period === 'custom' && startDate && endDate) {
      return this.resolveCustomDateBounds(startDate, endDate);
    } else if (period === 'quarter') {
      // Full current year grouped into Quý 1, Quý 2, Quý 3, Quý 4
      start = startOfYear(now);
      end = endOfYear(now);
    } else if (period === 'month') {
      start = startOfMonth(now);
      end = endOfMonth(now);
    } else {
      // week (Mon..Sun of current week)
      start = startOfWeek(now, { weekStartsOn: 1 });
      end = endOfWeek(now, { weekStartsOn: 1 });
    }
    return { start, end };
  }

  async getDashboardStats() {
    // Delivery success rate denominator uses only terminal delivery outcomes (exclude in-flight NEW/ASSIGNED/IN_TRANSIT/RESCHEDULED)
    const lastMileStatuses = [
      OrderStatus.DELIVERED,
      OrderStatus.FAILED,
      OrderStatus.RETURNING,
      OrderStatus.RETURNED,
    ];
    const failedLikeStatuses = [OrderStatus.FAILED, OrderStatus.RETURNING, OrderStatus.RETURNED];
    const excludedCodStatuses = [
      OrderStatus.CANCELLED,
      OrderStatus.FAILED,
      OrderStatus.RETURNING,
      OrderStatus.RETURNED,
    ];

    // Run 3 lightweight parallel SQL aggregations instead of 5 sequential round-trips + full-table RAM scan
    const [orderKpiRow, activeDrivers, dayAggRows] = await Promise.all([
      this.orderRepo
        .createQueryBuilder('o')
        .select('COUNT(o.id)', 'totalOrders')
        .addSelect(
          `COALESCE(SUM(CASE WHEN o.status IN (:...lastMileStatuses) THEN 1 ELSE 0 END), 0)`,
          'lastMileOrders',
        )
        .addSelect(
          `COALESCE(SUM(CASE WHEN o.status = :deliveredStatus THEN 1 ELSE 0 END), 0)`,
          'deliveredCount',
        )
        .addSelect(
          `COALESCE(SUM(CASE WHEN o.status NOT IN (:...excludedCodStatuses) THEN o.codAmount ELSE 0 END), 0)`,
          'totalCOD',
        )
        .setParameters({
          lastMileStatuses,
          deliveredStatus: OrderStatus.DELIVERED,
          excludedCodStatuses,
        })
        .getRawOne<{
          totalOrders?: string | number;
          lastMileOrders?: string | number;
          deliveredCount?: string | number;
          totalCOD?: string | number;
        }>(),
      this.driverRepo
        .createQueryBuilder('driver')
        .where('driver.current_shift_status != :status', { status: DriverShiftStatus.OFFLINE })
        .getCount(),
      this.orderRepo
        .createQueryBuilder('o')
        .select('DAYOFWEEK(o.created_at)', 'dow')
        .addSelect('COUNT(o.id)', 'orders')
        .addSelect(
          `COALESCE(SUM(CASE WHEN o.status = :deliveredStatus THEN 1 ELSE 0 END), 0)`,
          'delivered',
        )
        .addSelect(
          `COALESCE(SUM(CASE WHEN o.status IN (:...failedLikeStatuses) THEN 1 ELSE 0 END), 0)`,
          'failed',
        )
        .setParameters({
          deliveredStatus: OrderStatus.DELIVERED,
          failedLikeStatuses,
        })
        .groupBy('DAYOFWEEK(o.created_at)')
        .getRawMany<{
          dow: string | number;
          orders: string | number;
          delivered: string | number;
          failed: string | number;
        }>(),
    ]);

    const totalOrders = Number(orderKpiRow?.totalOrders) || 0;
    const deliveredCount = Number(orderKpiRow?.deliveredCount) || 0;
    const totalCOD = Number(orderKpiRow?.totalCOD) || 0;
    const rateDenominator =
      orderKpiRow?.lastMileOrders !== undefined && orderKpiRow?.lastMileOrders !== null
        ? Number(orderKpiRow.lastMileOrders) || 0
        : totalOrders;
    const successRate =
      rateDenominator > 0 ? Number(((deliveredCount / rateDenominator) * 100).toFixed(1)) : 0;

    // MySQL DAYOFWEEK returns 1 = Sunday ('CN'), 2 = Monday ('T2'), ..., 7 = Saturday ('T7')
    const daysOfWeek = ['CN', 'T2', 'T3', 'T4', 'T5', 'T6', 'T7'];
    const dayCounts: Record<string, { orders: number; delivered: number; failed: number }> = {
      T2: { orders: 0, delivered: 0, failed: 0 },
      T3: { orders: 0, delivered: 0, failed: 0 },
      T4: { orders: 0, delivered: 0, failed: 0 },
      T5: { orders: 0, delivered: 0, failed: 0 },
      T6: { orders: 0, delivered: 0, failed: 0 },
      T7: { orders: 0, delivered: 0, failed: 0 },
      CN: { orders: 0, delivered: 0, failed: 0 },
    };

    for (const row of dayAggRows) {
      const dowIdx = (Number(row.dow) || 1) - 1;
      const dayLabel = daysOfWeek[dowIdx];
      if (dayLabel && dayCounts[dayLabel]) {
        dayCounts[dayLabel].orders += Number(row.orders) || 0;
        dayCounts[dayLabel].delivered += Number(row.delivered) || 0;
        dayCounts[dayLabel].failed += Number(row.failed) || 0;
      }
    }

    const chartData = ['T2', 'T3', 'T4', 'T5', 'T6', 'T7', 'CN'].map((day) => ({
      day,
      orders: dayCounts[day].orders,
      delivered: dayCounts[day].delivered,
      failed: dayCounts[day].failed,
    }));

    return {
      totalOrders,
      activeDrivers,
      totalCOD,
      successRate,
      chartData,
    };
  }

  async getKpis(
    period: 'week' | 'month' | 'quarter' | 'custom',
    startDate?: string,
    endDate?: string,
  ) {
    const { start, end } = this.getDateRange(period, startDate, endDate);
    const lastMileStatuses = [
      OrderStatus.DELIVERED,
      OrderStatus.FAILED,
      OrderStatus.RETURNING,
      OrderStatus.RETURNED,
    ];
    const failedLikeStatuses = [OrderStatus.FAILED, OrderStatus.RETURNING, OrderStatus.RETURNED];

    // 1. Core KPI Aggregations using Native SQL
    const kpiRow = await this.orderRepo
      .createQueryBuilder('o')
      .select([
        'COUNT(o.id) AS totalOrders',
        `SUM(CASE WHEN o.status IN (:...lastMileStatuses) THEN 1 ELSE 0 END) AS lastMileOrders`,
        `SUM(CASE WHEN o.status = :deliveredStatus THEN 1 ELSE 0 END) AS successOrders`,
        `SUM(CASE WHEN o.status IN (:...failedLikeStatuses) THEN 1 ELSE 0 END) AS failedOrders`,
        `COALESCE(SUM(CASE WHEN o.status = :deliveredStatus THEN o.cod_amount ELSE 0 END), 0) AS totalCodCollected`,
      ])
      .where('o.created_at >= :start AND o.created_at <= :end', {
        start,
        end,
        lastMileStatuses,
        deliveredStatus: OrderStatus.DELIVERED,
        failedLikeStatuses,
      })
      .getRawOne<{
        totalOrders?: string | number;
        lastMileOrders?: string | number;
        successOrders?: string | number;
        failedOrders?: string | number;
        totalCodCollected?: string | number;
      }>();

    const totalOrders = Number(kpiRow?.totalOrders || 0);
    const successOrders = Number(kpiRow?.successOrders || 0);
    const failedOrders = Number(kpiRow?.failedOrders || 0);
    const rateDenominator =
      kpiRow?.lastMileOrders !== undefined && kpiRow?.lastMileOrders !== null
        ? Number(kpiRow.lastMileOrders || 0)
        : totalOrders;
    const successRate =
      rateDenominator > 0 ? Number(((successOrders / rateDenominator) * 100).toFixed(1)) : 0;
    const totalCodCollected = Number(kpiRow?.totalCodCollected || 0);

    // 2. Order Trends adapted to selected period:
    //    - week (7d): T2..CN (weekday buckets)
    //    - month (30d): every day of current month (dd/MM) — identical to Revenue chart
    //    - quarter (90d): Quý 1, Quý 2, Quý 3, Quý 4 of current year
    const spanDays = Math.max(
      1,
      Math.floor((end.getTime() - start.getTime()) / (24 * 60 * 60 * 1000)) + 1,
    );
    let weeklyOrderTrends: Array<{ label: string; count: number }>;

    if (period === 'week') {
      // WEEKDAY in MySQL: 0 = Mon, 1 = Tue, 2 = Wed, 3 = Thu, 4 = Fri, 5 = Sat, 6 = Sun
      const trendRows = await this.orderRepo
        .createQueryBuilder('o')
        .select(['WEEKDAY(o.created_at) AS weekday', 'COUNT(o.id) AS count'])
        .where('o.created_at >= :start AND o.created_at <= :end', { start, end })
        .groupBy('WEEKDAY(o.created_at)')
        .getRawMany<{ weekday: string | number; count: string | number }>();

      const dayLabels = ['T2', 'T3', 'T4', 'T5', 'T6', 'T7', 'CN'];
      const trendsMap = new Map<number, number>();
      for (let i = 0; i < 7; i++) {
        trendsMap.set(i, 0);
      }

      trendRows.forEach((row) => {
        const w = Number(row.weekday);
        if (!isNaN(w) && w >= 0 && w <= 6) {
          trendsMap.set(w, Number(row.count) || 0);
        }
      });

      weeklyOrderTrends = dayLabels.map((label, index) => ({
        label,
        count: trendsMap.get(index) ?? 0,
      }));
    } else if (period === 'month' || (period !== 'quarter' && spanDays <= 31)) {
      const periodOrders = await this.orderRepo
        .createQueryBuilder('o')
        .select(['o.id', 'o.createdAt'])
        .where('o.created_at >= :start AND o.created_at <= :end', { start, end })
        .getMany();

      const dailyCountMap = new Map<string, number>();
      for (const o of periodOrders) {
        const d = o.createdAt ? new Date(o.createdAt) : new Date();
        const key = this.formatDateKey(d);
        dailyCountMap.set(key, (dailyCountMap.get(key) ?? 0) + 1);
      }

      weeklyOrderTrends = [];
      const cursor = startOfDay(new Date(start));
      const endBound = endOfDay(new Date(end));
      while (cursor <= endBound) {
        const key = this.formatDateKey(cursor);
        weeklyOrderTrends.push({
          label: this.formatDayMonth(cursor),
          count: dailyCountMap.get(key) ?? 0,
        });
        cursor.setDate(cursor.getDate() + 1);
      }
    } else if (period === 'custom') {
      // Custom range > 31 days: group by calendar month (Tháng M or Tháng M/YYYY)
      const periodOrders = await this.orderRepo
        .createQueryBuilder('o')
        .select(['o.id', 'o.createdAt'])
        .where('o.created_at >= :start AND o.created_at <= :end', { start, end })
        .getMany();

      const monthCountMap = new Map<string, number>();
      for (const o of periodOrders) {
        const d = o.createdAt ? new Date(o.createdAt) : new Date();
        const key = `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}`;
        monthCountMap.set(key, (monthCountMap.get(key) ?? 0) + 1);
      }

      weeklyOrderTrends = this.buildMonthlyBuckets(start, end).map((b) => ({
        label: b.label,
        count: monthCountMap.get(b.key) ?? 0,
      }));
    } else {
      const periodOrders = await this.orderRepo
        .createQueryBuilder('o')
        .select(['o.id', 'o.createdAt'])
        .where('o.created_at >= :start AND o.created_at <= :end', { start, end })
        .getMany();

      const quarterCountMap = new Map<number, number>([
        [1, 0],
        [2, 0],
        [3, 0],
        [4, 0],
      ]);
      for (const o of periodOrders) {
        const d = o.createdAt ? new Date(o.createdAt) : new Date();
        const q = Math.floor(d.getMonth() / 3) + 1;
        quarterCountMap.set(q, (quarterCountMap.get(q) ?? 0) + 1);
      }

      weeklyOrderTrends = this.buildQuarterBuckets().map((b) => ({
        label: b.label,
        count: quarterCountMap.get(b.quarter) ?? 0,
      }));
    }

    // 3. Shift Reconciliation Overview - Joined with users for real driver name
    const shiftsQuery = this.shiftRepo
      .createQueryBuilder('shift')
      .leftJoinAndSelect('shift.driver', 'driver')
      .leftJoin('users', 'u', 'u.id = shift.driver_id')
      .addSelect('u.full_name', 'driverFullName')
      .where('shift.start_time >= :start AND shift.start_time <= :end', { start, end })
      .orderBy('COALESCE(shift.end_time, shift.start_time)', 'DESC');

    const { entities: shifts, raw: rawShifts } = await shiftsQuery.getRawAndEntities<{
      driverFullName?: string;
      u_full_name?: string;
    }>();

    const shiftOverview = shifts.map((shift, idx) => {
      const raw = rawShifts[idx];
      const realDriverName =
        raw?.driverFullName ||
        raw?.u_full_name ||
        (shift.driverId ? `Tài xế #${shift.driverId.slice(0, 8)}` : 'Chưa phân công');

      return {
        shiftId: shift.id,
        status: shift.status,
        driverName: realDriverName,
        licensePlate: shift.driver?.licensePlate || 'N/A',
        startTime: shift.startTime,
        endTime: shift.endTime,
        codCollected: Number(shift.codCollected || 0),
        codSubmitted: Number(shift.codSubmitted || 0),
        reconciliationStatus: shift.reconciledAt ? 'RECONCILED' : 'PENDING',
        reconciledBy: shift.reconciledBy,
        reconciledAt: shift.reconciledAt,
      };
    });

    return {
      totalOrders,
      successOrders,
      failedOrders,
      successRate,
      totalCodCollected,
      weeklyOrderTrends,
      shiftOverview,
    };
  }

  /**
   * Loads delivered stops + POD cod_collected for the given shifts and locks their orders
   * in deterministic ORDER BY id ASC order (Canonical Lock Order: shifts -> orders).
   */
  private async loadShiftOrdersAndPodsWithLock(
    manager: EntityManager,
    shiftIds: string[],
  ): Promise<
    Map<
      string,
      {
        orders: Order[];
        podCodByOrderId: Map<string, number>;
        hasLinkedPods: boolean;
        podCodTotal: number;
      }
    >
  > {
    const result = new Map<
      string,
      {
        orders: Order[];
        podCodByOrderId: Map<string, number>;
        hasLinkedPods: boolean;
        podCodTotal: number;
      }
    >();

    for (const id of shiftIds) {
      result.set(id, {
        orders: [],
        podCodByOrderId: new Map<string, number>(),
        hasLinkedPods: false,
        podCodTotal: 0,
      });
    }

    if (shiftIds.length === 0 || typeof manager.query !== 'function') {
      return result;
    }

    const placeholders = shiftIds.map(() => '?').join(', ');
    const rows = await manager.query<
      Array<{
        shift_id: string;
        order_id: string;
        pod_cod_collected: string | number | null;
      }>
    >(
      `SELECT
         r.shift_id AS shift_id,
         s.order_id AS order_id,
         p.cod_collected AS pod_cod_collected
       FROM routes r
       INNER JOIN stops s ON s.route_id = r.id
       LEFT JOIN proof_of_deliveries p ON p.stop_id = s.id
       WHERE r.shift_id IN (${placeholders})
         AND s.status = 'COMPLETED'`,
      shiftIds,
    );

    if (!Array.isArray(rows) || rows.length === 0) {
      return result;
    }

    const orderIdsByShift = new Map<string, Set<string>>();
    const allOrderIds = new Set<string>();

    for (const row of rows) {
      if (!row?.shift_id || !row?.order_id) continue;
      const entry = result.get(row.shift_id);
      if (!entry) continue;
      entry.hasLinkedPods = true;
      const podCollected = roundMoney(Number(row.pod_cod_collected || 0));
      entry.podCodByOrderId.set(row.order_id, podCollected);

      if (!orderIdsByShift.has(row.shift_id)) {
        orderIdsByShift.set(row.shift_id, new Set<string>());
      }
      orderIdsByShift.get(row.shift_id)!.add(row.order_id);
      allOrderIds.add(row.order_id);
    }

    const sortedOrderIds = Array.from(allOrderIds).sort();
    if (sortedOrderIds.length === 0) {
      return result;
    }

    const lockedOrders = await manager.find(Order, {
      where: { id: In(sortedOrderIds) },
      order: { id: 'ASC' },
      lock: { mode: 'pessimistic_write' },
    });

    const orderById = new Map(lockedOrders.map((o) => [o.id, o]));

    for (const [shiftId, orderIdSet] of orderIdsByShift.entries()) {
      const entry = result.get(shiftId);
      if (!entry) continue;
      let totalPodCod = 0;
      const sortedIds = Array.from(orderIdSet).sort();
      for (const orderId of sortedIds) {
        const order = orderById.get(orderId);
        if (order && order.status === OrderStatus.DELIVERED) {
          entry.orders.push(order);
          totalPodCod += entry.podCodByOrderId.get(orderId) ?? 0;
        }
      }
      entry.podCodTotal = roundMoney(totalPodCod);
    }

    return result;
  }

  /**
   * Reconcile shift with pessimistic write lock and transaction (Canonical Lock Order: shifts -> orders).
   * - Never overwrites cod_submitted with cod_collected.
   * - Does NOT close shift as cleanly reconciled when submittedAmount != actualCodCollected.
   * - Only promotes eligible full-POD orders to RECONCILED_AT_HUB when shift cash matches 100%.
   * - Preserves SHORTFALL_PENDING_REVIEW orders for Milestone 5.2 Shortfall Review.
   */
  async reconcileShift(shiftId: string, dto: ReconcileShiftDto, user: JwtPayload) {
    const submittedAmount = roundMoney(Number(dto.submittedAmount));
    if (isNaN(submittedAmount) || submittedAmount < 0) {
      throw new BadRequestException('Số tiền thực nộp không hợp lệ (phải >= 0)');
    }

    return this.dataSource.transaction(async (manager) => {
      // 1. Lock shift first (Canonical Lock Order: shifts -> orders)
      const shift = await manager.findOne(Shift, {
        where: { id: shiftId },
        relations: ['driver'],
        lock: { mode: 'pessimistic_write' },
      });

      if (!shift) {
        throw new NotFoundException('Không tìm thấy ca làm việc');
      }

      if (shift.status === ShiftStatus.OPEN) {
        throw new BadRequestException('Chỉ có thể đối soát ca đã kết thúc (PENDING_SETTLEMENT).');
      }

      if (shift.status === ShiftStatus.CLOSED || shift.reconciledAt !== null) {
        throw new BadRequestException('Ca làm việc này đã được đối soát trước đó');
      }

      // 2. Lock delivered orders belonging to this shift (ORDER BY id ASC) and read true POD COD
      const shiftOrdersMap = await this.loadShiftOrdersAndPodsWithLock(manager, [shift.id]);
      const shiftOrderData = shiftOrdersMap.get(shift.id)!;

      const actualCodCollected = shiftOrderData.hasLinkedPods
        ? shiftOrderData.podCodTotal
        : roundMoney(Number(shift.codCollected || 0));

      // Keep actual submitted amount intact — NEVER overwrite codSubmitted to match codCollected
      shift.codSubmitted = submittedAmount;

      const discrepancy = roundMoney(actualCodCollected - submittedAmount);
      const now = new Date();
      const reconciledOrderIds: string[] = [];
      const shortfallOrderIds: string[] = [];
      const ordersToSave: Order[] = [];

      // 3. Discrepancy branch: do NOT close shift cleanly and do NOT mark orders RECONCILED_AT_HUB
      if (discrepancy !== 0) {
        shift.status = ShiftStatus.PENDING_SETTLEMENT;
        shift.reconciledBy = null;
        shift.reconciledAt = null;
        await manager.save(Shift, shift);

        if (
          shift.driver &&
          (shift.driver.currentShiftStatus as unknown as DriverShiftStatus) !==
            DriverShiftStatus.OFFLINE
        ) {
          shift.driver.currentShiftStatus = DriverShiftStatus.OFFLINE;
          await manager.save(Driver, shift.driver);
        }

        if (discrepancy > 0) {
          // Shift Cash Shortfall: freeze all COLLECTED_BY_DRIVER orders of this shift to SHORTFALL_PENDING_REVIEW
          for (const order of shiftOrderData.orders) {
            if (order.codSettlementStatus === CodSettlementStatus.COLLECTED_BY_DRIVER) {
              order.codSettlementStatus = CodSettlementStatus.SHORTFALL_PENDING_REVIEW;
              order.settledShopCodAmount = null;
              order.platformFeeCollected = null;
              order.updatedAt = now;
              ordersToSave.push(order);
              shortfallOrderIds.push(order.id);
            } else if (order.codSettlementStatus === CodSettlementStatus.SHORTFALL_PENDING_REVIEW) {
              shortfallOrderIds.push(order.id);
            }
          }
          if (ordersToSave.length > 0) {
            await manager.save(Order, ordersToSave);
          }
        } else {
          for (const order of shiftOrderData.orders) {
            if (order.codSettlementStatus === CodSettlementStatus.SHORTFALL_PENDING_REVIEW) {
              shortfallOrderIds.push(order.id);
            }
          }
        }

        const discrepancyMsg =
          discrepancy > 0
            ? `Thiếu ${discrepancy.toLocaleString('vi-VN')} VNĐ`
            : `Dư ${Math.abs(discrepancy).toLocaleString('vi-VN')} VNĐ`;

        return {
          success: true,
          reconciled: false,
          hasDiscrepancy: true,
          codCollected: actualCodCollected,
          codSubmitted: submittedAmount,
          discrepancy,
          reconciledOrderIds,
          shortfallOrderIds,
          message: `Ghi nhận chênh lệch đối soát COD (${discrepancyMsg}) — ca giữ trạng thái PENDING_SETTLEMENT chờ xử lý`,
          shift,
        };
      }

      // 4. Matched branch (discrepancy === 0): close shift and promote ONLY eligible full-POD orders
      shift.reconciledBy = user.sub;
      shift.reconciledAt = now;
      shift.status = ShiftStatus.CLOSED;
      await manager.save(Shift, shift);

      if (
        shift.driver &&
        (shift.driver.currentShiftStatus as unknown as DriverShiftStatus) !==
          DriverShiftStatus.OFFLINE
      ) {
        shift.driver.currentShiftStatus = DriverShiftStatus.OFFLINE;
        await manager.save(Driver, shift.driver);
      }

      for (const order of shiftOrderData.orders) {
        const expectedCollect = getExpectedDriverCollectAmount(order);
        const podCollected = shiftOrderData.podCodByOrderId.get(order.id) ?? 0;

        if (expectedCollect <= 0) {
          continue;
        }

        const podShortfall = roundMoney(Math.max(0, expectedCollect - podCollected));
        const hasPodShortfall =
          podShortfall > 0 ||
          (order.codSettlementStatus === CodSettlementStatus.SHORTFALL_PENDING_REVIEW &&
            roundMoney(Number(order.shortfallAmount || 0)) > 0);

        if (hasPodShortfall) {
          // POD Shortfall stays frozen in SHORTFALL_PENDING_REVIEW for Milestone 5.2 review
          if (
            order.codSettlementStatus !== CodSettlementStatus.SHORTFALL_PENDING_REVIEW ||
            roundMoney(Number(order.shortfallAmount || 0)) !== podShortfall ||
            order.settledShopCodAmount !== null ||
            order.platformFeeCollected !== null
          ) {
            order.codSettlementStatus = CodSettlementStatus.SHORTFALL_PENDING_REVIEW;
            order.shortfallAmount = podShortfall;
            order.settledShopCodAmount = null;
            order.platformFeeCollected = null;
            order.updatedAt = now;
            ordersToSave.push(order);
          }
          shortfallOrderIds.push(order.id);
          continue;
        }

        // Eligible full-POD order (including orders previously frozen only by shift shortfall, now paid in full)
        if (
          order.codSettlementStatus === CodSettlementStatus.COLLECTED_BY_DRIVER ||
          (order.codSettlementStatus === CodSettlementStatus.SHORTFALL_PENDING_REVIEW &&
            roundMoney(Number(order.shortfallAmount || 0)) === 0)
        ) {
          const allocation = computeFullReconciledAllocation(order);
          order.codSettlementStatus = CodSettlementStatus.RECONCILED_AT_HUB;
          order.shortfallAmount = 0;
          order.settledShopCodAmount = allocation.settledShopCodAmount;
          order.platformFeeCollected = allocation.platformFeeCollected;
          order.updatedAt = now;
          ordersToSave.push(order);
          reconciledOrderIds.push(order.id);
        }
      }

      if (ordersToSave.length > 0) {
        await manager.save(Order, ordersToSave);
      }

      await this.invalidateDashboardCache();

      const message =
        shortfallOrderIds.length > 0
          ? `Duyệt đối soát COD thành công (Khớp 100%) — ${shortfallOrderIds.length} đơn thu thiếu POD giữ trạng thái SHORTFALL_PENDING_REVIEW`
          : 'Duyệt đối soát COD thành công (Khớp 100%)';

      return {
        success: true,
        reconciled: true,
        hasDiscrepancy: false,
        hasPodShortfall: shortfallOrderIds.length > 0,
        codCollected: actualCodCollected,
        codSubmitted: submittedAmount,
        discrepancy: 0,
        reconciledOrderIds,
        shortfallOrderIds,
        message,
        shift,
      };
    });
  }

  /**
   * GET /reports/shifts/:id
   * Lấy chi tiết ca làm việc: thông tin tài xế, dòng tiền COD, danh sách đơn hàng, ảnh POD
   */
  async getShiftDetail(shiftId: string) {
    // 1. Lấy shift + driver relation
    const shift = await this.shiftRepo.findOne({
      where: { id: shiftId },
      relations: ['driver'],
    });

    if (!shift) {
      throw new NotFoundException('Không tìm thấy ca làm việc');
    }

    // 2. Lấy tên thật của tài xế từ bảng users
    const userRow = await this.dataSource.query<{ full_name: string; phone: string }[]>(
      `SELECT full_name, phone FROM users WHERE id = ? LIMIT 1`,
      [shift.driverId],
    );
    const driverFullName =
      userRow?.[0]?.full_name ||
      (shift.driverId ? `Tài xế #${shift.driverId.slice(0, 8)}` : 'Chưa phân công');
    const driverPhone = userRow?.[0]?.phone || null;

    // 3. Lấy route liên kết với ca này (một ca có thể có nhiều route, lấy route gần nhất)
    const routeRow = await this.dataSource.query<
      {
        id: string;
        total_distance_km: number;
        total_estimated_time_min: number;
        status: string;
      }[]
    >(
      `SELECT id, total_distance_km, total_estimated_time_min, status
       FROM routes WHERE shift_id = ? ORDER BY created_at DESC LIMIT 1`,
      [shiftId],
    );
    const route = routeRow?.[0] || null;

    // 4. Lấy danh sách stops + order + POD nếu có route
    const stopsDetail: Array<{
      stopId: string;
      sequenceNo: number;
      status: string;
      arrivedAt: Date | null;
      orderId: string;
      orderCode: string;
      receiverName: string;
      receiverPhone: string;
      deliveryAddress: string;
      codAmount: number;
      deliveryFee: number;
      insuranceFee: number;
      feePayer: FeePayer;
      driverCollectAmount: number;
      codSettlementStatus: CodSettlementStatus | string;
      shortfallAmount: number;
      pod: {
        photoUrl: string | null;
        codCollected: number;
        failureReason: string | null;
        confirmedAt: Date | null;
      } | null;
    }> = [];

    let totalOrders = 0;
    let deliveredCount = 0;
    let failedCount = 0;

    if (route) {
      const rawStops = await this.dataSource.query<
        {
          stop_id: string;
          sequence_no: number;
          stop_status: string;
          arrived_at: Date | null;
          order_id: string;
          order_code: string;
          receiver_name: string;
          receiver_phone: string;
          delivery_address: string;
          cod_amount: number;
          delivery_fee?: number | null;
          insurance_fee?: number | null;
          fee_payer?: string | null;
          driver_collect_amount?: number | null;
          cod_settlement_status?: string | null;
          shortfall_amount?: number | null;
          pod_id: string | null;
          pod_photo_url: string | null;
          pod_cod_collected: number | null;
          pod_failure_reason: string | null;
          pod_confirmed_at: Date | null;
        }[]
      >(
        `SELECT
           s.id AS stop_id,
           s.sequence_no,
           s.status AS stop_status,
           s.arrived_at,
           o.id AS order_id,
           o.code AS order_code,
           o.receiver_name,
           o.receiver_phone,
           o.delivery_address,
           COALESCE(o.cod_amount, 0) AS cod_amount,
           COALESCE(o.delivery_fee, 0) AS delivery_fee,
           COALESCE(o.insurance_fee, 0) AS insurance_fee,
           COALESCE(o.fee_payer, 'SENDER') AS fee_payer,
           o.driver_collect_amount AS driver_collect_amount,
           COALESCE(o.cod_settlement_status, 'NONE') AS cod_settlement_status,
           COALESCE(o.shortfall_amount, 0) AS shortfall_amount,
           p.id AS pod_id,
           p.photo_url AS pod_photo_url,
           p.cod_collected AS pod_cod_collected,
           p.failure_reason AS pod_failure_reason,
           p.confirmed_at AS pod_confirmed_at
         FROM stops s
         INNER JOIN orders o ON o.id = s.order_id
         LEFT JOIN proof_of_deliveries p ON p.stop_id = s.id
         WHERE s.route_id = ?
         ORDER BY s.sequence_no ASC`,
        [route.id],
      );

      totalOrders = rawStops.length;

      for (const row of rawStops) {
        if (row.stop_status === 'COMPLETED') deliveredCount++;
        if (row.stop_status === 'FAILED') failedCount++;

        // Sinh presigned URL cho ảnh POD
        const presignedPhotoUrl = row.pod_photo_url
          ? await this.s3Service.getPresignedUrl(row.pod_photo_url)
          : null;

        const feePayer = (row.fee_payer as FeePayer) || FeePayer.SENDER;
        const codAmount = roundMoney(Number(row.cod_amount || 0));
        const deliveryFee = roundMoney(Number(row.delivery_fee || 0));
        const insuranceFee = roundMoney(Number(row.insurance_fee || 0));
        const driverCollectAmount = getExpectedDriverCollectAmount({
          codAmount,
          deliveryFee,
          insuranceFee,
          feePayer,
          driverCollectAmount:
            row.driver_collect_amount !== undefined && row.driver_collect_amount !== null
              ? Number(row.driver_collect_amount)
              : (undefined as unknown as number),
        });

        stopsDetail.push({
          stopId: row.stop_id,
          sequenceNo: row.sequence_no,
          status: row.stop_status,
          arrivedAt: row.arrived_at,
          orderId: row.order_id,
          orderCode: row.order_code || row.order_id.slice(0, 8).toUpperCase(),
          receiverName: row.receiver_name,
          receiverPhone: row.receiver_phone,
          deliveryAddress: row.delivery_address,
          codAmount,
          deliveryFee,
          insuranceFee,
          feePayer,
          driverCollectAmount,
          codSettlementStatus:
            (row.cod_settlement_status as CodSettlementStatus) || CodSettlementStatus.NONE,
          shortfallAmount: roundMoney(Number(row.shortfall_amount || 0)),
          pod: row.pod_id
            ? {
                photoUrl: presignedPhotoUrl,
                codCollected: Number(row.pod_cod_collected || 0),
                failureReason: row.pod_failure_reason,
                confirmedAt: row.pod_confirmed_at,
              }
            : null,
        });
      }
    }

    const codCollected = Number(shift.codCollected || 0);
    const codSubmitted = Number(shift.codSubmitted || 0);

    // 5. Resolve tên thật của người duyệt đối soát (nếu đã đối soát)
    let reconciledByName: string | null = null;
    if (shift.reconciledBy) {
      const reconcilerRow = await this.dataSource.query<{ full_name: string }[]>(
        `SELECT full_name FROM users WHERE id = ? LIMIT 1`,
        [shift.reconciledBy],
      );
      reconciledByName = reconcilerRow?.[0]?.full_name || shift.reconciledBy;
    }

    return {
      shiftId: shift.id,
      driverId: shift.driverId,
      driverName: driverFullName,
      driverPhone,
      licensePlate: shift.driver?.licensePlate || 'N/A',
      vehicleType: shift.driver?.vehicleType || 'N/A',
      startTime: shift.startTime,
      endTime: shift.endTime,
      status: shift.status,
      startingCashCod: Number(shift.startingCashCod || 0),
      codCollected,
      codSubmitted,
      codDifference: codCollected - codSubmitted,
      reconciledBy: shift.reconciledBy,
      reconciledByName,
      reconciledAt: shift.reconciledAt,
      route: route
        ? {
            id: route.id,
            totalDistanceKm: Number(route.total_distance_km || 0),
            totalEstimatedTimeMin: Number(route.total_estimated_time_min || 0),
            status: route.status,
            totalOrders,
            deliveredCount,
            failedCount,
          }
        : null,
      stops: stopsDetail,
    };
  }

  /**
   * POST /reports/shifts/bulk-reconcile
   * Duyệt đối soát COD hàng loạt cho nhiều ca cùng lúc (all-or-nothing).
   * - TUYỆT ĐỐI KHÔNG tự ghi đè codSubmitted = codCollected.
   * - Chặn toàn bộ batch nếu có bất kỳ ca nào chênh lệch tiền nộp (codSubmitted != actualCodCollected)
   *   hoặc có đơn hàng thu thiếu POD / SHORTFALL_PENDING_REVIEW.
   * - Chỉ khi tất cả ca hợp lệ và khớp 100%, đóng ca và chuyển đơn đủ điều kiện sang RECONCILED_AT_HUB.
   */
  async bulkReconcileShifts(dto: BulkReconcileShiftsDto, user: JwtPayload) {
    const sortedShiftIds = Array.from(new Set(dto.shiftIds)).sort();

    return this.dataSource.transaction(async (manager) => {
      // 1. Lock shifts in deterministic ORDER BY id ASC order (Canonical Lock Order: shifts -> orders)
      const shifts = await manager.find(Shift, {
        where: { id: In(sortedShiftIds) },
        relations: ['driver'],
        order: { id: 'ASC' },
        lock: { mode: 'pessimistic_write' },
      });

      if (shifts.length === 0) {
        throw new NotFoundException('Không tìm thấy ca làm việc nào');
      }

      if (shifts.some((s) => s.status === ShiftStatus.OPEN)) {
        throw new BadRequestException('Chỉ có thể đối soát ca đã kết thúc (PENDING_SETTLEMENT).');
      }

      // 2. Lọc bỏ các ca đã đối soát rồi
      const pendingShifts = shifts.filter(
        (s) => s.reconciledAt === null && s.status === ShiftStatus.PENDING_SETTLEMENT,
      );

      if (pendingShifts.length === 0) {
        throw new BadRequestException('Tất cả ca đã được đối soát trước đó');
      }

      // 3. Load & lock all delivered orders of pending shifts (ORDER BY id ASC) BEFORE any mutation
      const pendingShiftIds = pendingShifts.map((s) => s.id);
      const shiftOrdersMap = await this.loadShiftOrdersAndPodsWithLock(manager, pendingShiftIds);

      // 4. Validate ALL pending shifts strictly — NEVER overwrite codSubmitted
      const blockedReasons: string[] = [];
      const ordersToReconcile: Order[] = [];
      const now = new Date();

      for (const shift of pendingShifts) {
        const shiftOrderData = shiftOrdersMap.get(shift.id)!;
        const actualCodCollected = shiftOrderData.hasLinkedPods
          ? shiftOrderData.podCodTotal
          : roundMoney(Number(shift.codCollected || 0));
        const submittedAmount = roundMoney(Number(shift.codSubmitted || 0));
        const discrepancy = roundMoney(actualCodCollected - submittedAmount);

        if (discrepancy !== 0) {
          const diffLabel =
            discrepancy > 0
              ? `thiếu ${discrepancy.toLocaleString('vi-VN')} VNĐ`
              : `dư ${Math.abs(discrepancy).toLocaleString('vi-VN')} VNĐ`;
          blockedReasons.push(
            `Ca ${shift.id} có chênh lệch COD (${diffLabel}: thực thu ${actualCodCollected.toLocaleString('vi-VN')} VNĐ, thực nộp ${submittedAmount.toLocaleString('vi-VN')} VNĐ)`,
          );
          continue;
        }

        let podShortfallCount = 0;
        for (const order of shiftOrderData.orders) {
          const expectedCollect = getExpectedDriverCollectAmount(order);
          const podCollected = shiftOrderData.podCodByOrderId.get(order.id) ?? 0;
          const hasPodShortfall =
            order.codSettlementStatus === CodSettlementStatus.SHORTFALL_PENDING_REVIEW ||
            (expectedCollect > 0 && podCollected < expectedCollect);

          if (hasPodShortfall) {
            podShortfallCount++;
          } else if (
            expectedCollect > 0 &&
            order.codSettlementStatus === CodSettlementStatus.COLLECTED_BY_DRIVER
          ) {
            ordersToReconcile.push(order);
          }
        }

        if (podShortfallCount > 0) {
          blockedReasons.push(
            `Ca ${shift.id} có ${podShortfallCount} đơn hàng thu thiếu COD (SHORTFALL_PENDING_REVIEW)`,
          );
        }
      }

      if (blockedReasons.length > 0) {
        throw new BadRequestException(
          `Không thể duyệt đối soát hàng loạt vì có ca chênh lệch COD hoặc đơn thu thiếu: ${blockedReasons.join('; ')}`,
        );
      }

      // 5. All pending shifts are verified 100% matched and free of shortfall — commit atomically
      const reconciledShiftIds: string[] = [];
      for (const shift of pendingShifts) {
        shift.status = ShiftStatus.CLOSED;
        shift.reconciledBy = user.sub;
        shift.reconciledAt = now;
        reconciledShiftIds.push(shift.id);
      }

      await manager.save(Shift, pendingShifts);

      const reconciledOrderIds: string[] = [];
      for (const order of ordersToReconcile) {
        const allocation = computeFullReconciledAllocation(order);
        order.codSettlementStatus = CodSettlementStatus.RECONCILED_AT_HUB;
        order.shortfallAmount = 0;
        order.settledShopCodAmount = allocation.settledShopCodAmount;
        order.platformFeeCollected = allocation.platformFeeCollected;
        order.updatedAt = now;
        reconciledOrderIds.push(order.id);
      }

      if (ordersToReconcile.length > 0) {
        await manager.save(Order, ordersToReconcile);
      }

      // 6. Cập nhật trạng thái tài xế sang OFFLINE
      const driverIds = pendingShifts
        .filter(
          (s) =>
            s.driver &&
            (s.driver.currentShiftStatus as unknown as DriverShiftStatus) !==
              DriverShiftStatus.OFFLINE,
        )
        .map((s) => s.driver.userId);

      if (driverIds.length > 0) {
        await manager
          .createQueryBuilder()
          .update(Driver)
          .set({ currentShiftStatus: DriverShiftStatus.OFFLINE })
          .where('user_id IN (:...ids)', { ids: driverIds })
          .execute();
      }

      await this.invalidateDashboardCache();

      const skippedCount = shifts.length - pendingShifts.length;

      return {
        success: true,
        reconciledCount: reconciledShiftIds.length,
        reconciledShiftIds,
        reconciledOrdersCount: reconciledOrderIds.length,
        reconciledOrderIds,
        skippedCount,
        message: `Đã duyệt ${reconciledShiftIds.length} ca${skippedCount > 0 ? `, bỏ qua ${skippedCount} ca đã đối soát` : ''}`,
      };
    });
  }

  async generateExcelExport(
    startDate?: string,
    endDate?: string,
    driverId?: string,
  ): Promise<ExcelJS.Workbook> {
    const workbook = new ExcelJS.Workbook();
    workbook.creator = 'SmartExpress System';
    workbook.created = new Date();

    // -- Sheet 1: Đối soát Ca --
    const sheet1 = workbook.addWorksheet('Tổng quan & Đối soát Ca');

    // Header
    sheet1.mergeCells('A1:L1');
    const titleCell = sheet1.getCell('A1');
    titleCell.value = 'SMARTEXPRESS LOGISTICS - BÁO CÁO ĐỐI SOÁT CA LÀM VIỆC';
    titleCell.font = { size: 16, bold: true, color: { argb: 'FFFFFFFF' } };
    titleCell.fill = { type: 'pattern', pattern: 'solid', fgColor: { argb: 'FF1F4E79' } };
    titleCell.alignment = { vertical: 'middle', horizontal: 'center' };
    sheet1.getRow(1).height = 30;

    const timeCell = sheet1.getCell('A2');
    timeCell.value = `Thời gian xuất báo cáo: ${new Date().toLocaleString('vi-VN')}`;
    sheet1.mergeCells('A2:L2');

    // Columns
    sheet1.getRow(4).values = [
      'STT',
      'Mã Ca',
      'Tên Tài Xế',
      'Biển Số Xe',
      'Bắt Đầu',
      'Kết Thúc',
      'COD Đã Thu (VNĐ)',
      'COD Thực Nộp (VNĐ)',
      'Chênh Lệch',
      'Trạng Thái',
      'Người Duyệt',
      'Thời Gian Duyệt',
    ];
    sheet1.getRow(4).font = { bold: true };
    sheet1.getRow(4).fill = { type: 'pattern', pattern: 'solid', fgColor: { argb: 'FFD9E1F2' } };

    // Fetch data with driver full name & reconciler full name via users table joins
    let shiftQuery = this.shiftRepo
      .createQueryBuilder('shift')
      .leftJoinAndSelect('shift.driver', 'driver')
      .leftJoin('users', 'u', 'u.id = shift.driver_id')
      .addSelect('u.full_name', 'driverFullName')
      .leftJoin('users', 'ru', 'ru.id = shift.reconciled_by')
      .addSelect('ru.full_name', 'reconciledByName')
      .orderBy('COALESCE(shift.end_time, shift.start_time)', 'DESC');

    if (startDate) {
      shiftQuery = shiftQuery.andWhere('shift.start_time >= :startDate', {
        startDate: this.toLocalDayStart(startDate),
      });
    }
    if (endDate) {
      shiftQuery = shiftQuery.andWhere('shift.start_time <= :endDate', {
        endDate: this.toLocalDayEnd(endDate),
      });
    }
    if (driverId) {
      shiftQuery = shiftQuery.andWhere('shift.driver_id = :driverId', { driverId });
    }

    const { entities: shifts, raw: rawShifts } = await shiftQuery.getRawAndEntities<{
      driverFullName?: string;
      u_full_name?: string;
      reconciledByName?: string;
      ru_full_name?: string;
    }>();

    shifts.forEach((s, index) => {
      const codCollected = Number(s.codCollected || 0);
      const codSubmitted = Number(s.codSubmitted || 0);
      const diff = codSubmitted - codCollected;
      const raw = rawShifts[index];
      const realDriverName =
        raw?.driverFullName ||
        raw?.u_full_name ||
        (s.driverId ? `Tài xế #${s.driverId.slice(0, 8)}` : 'Chưa phân công');
      const reconciledByDisplay =
        raw?.reconciledByName || raw?.ru_full_name || s.reconciledBy || '';

      const row = sheet1.addRow([
        index + 1,
        s.id,
        realDriverName,
        s.driver?.licensePlate || 'N/A',
        s.startTime ? new Date(s.startTime).toLocaleString('vi-VN') : '',
        s.endTime ? new Date(s.endTime).toLocaleString('vi-VN') : '',
        codCollected,
        codSubmitted,
        diff,
        s.reconciledAt ? 'ĐÃ ĐỐI SOÁT' : 'CHỜ ĐỐI SOÁT',
        reconciledByDisplay,
        s.reconciledAt ? new Date(s.reconciledAt).toLocaleString('vi-VN') : '',
      ]);

      // Formatting numbers
      row.getCell(7).numFmt = '#,##0 "₫"';
      row.getCell(8).numFmt = '#,##0 "₫"';
      row.getCell(9).numFmt = '#,##0 "₫"';
    });

    // Auto-fit columns
    sheet1.columns.forEach((column) => {
      column.width = 20;
    });
    sheet1.getColumn(1).width = 5;
    sheet1.getColumn(2).width = 38;

    // -- Sheet 2: Chi tiết Đơn hàng --
    const sheet2 = workbook.addWorksheet('Chi tiết Đơn hàng Giao');

    sheet2.mergeCells('A1:J1');
    const titleCell2 = sheet2.getCell('A1');
    titleCell2.value = 'CHI TIẾT ĐƠN HÀNG GIAO TRONG KỲ';
    titleCell2.font = { size: 16, bold: true, color: { argb: 'FFFFFFFF' } };
    titleCell2.fill = { type: 'pattern', pattern: 'solid', fgColor: { argb: 'FF1F4E79' } };
    titleCell2.alignment = { vertical: 'middle', horizontal: 'center' };
    sheet2.getRow(1).height = 30;

    sheet2.getRow(3).values = [
      'STT',
      'Mã Đơn Hàng',
      'Mã Vùng',
      'Tên Khách Hàng',
      'Số Điện Thoại',
      'Địa Chỉ',
      'Trọng Lượng (kg)',
      'Tiền Thu Hộ COD (VNĐ)',
      'Trạng Thái',
      'Thời Gian Cập Nhật',
    ];
    sheet2.getRow(3).font = { bold: true };
    sheet2.getRow(3).fill = { type: 'pattern', pattern: 'solid', fgColor: { argb: 'FFD9E1F2' } };

    let orderQuery = this.orderRepo.createQueryBuilder('order').orderBy('order.updated_at', 'DESC');

    if (startDate) {
      orderQuery = orderQuery.andWhere('order.updated_at >= :startDate', {
        startDate: this.toLocalDayStart(startDate),
      });
    }
    if (endDate) {
      orderQuery = orderQuery.andWhere('order.updated_at <= :endDate', {
        endDate: this.toLocalDayEnd(endDate),
      });
    }

    const orders = await orderQuery.getMany();

    orders.forEach((o, index) => {
      const row = sheet2.addRow([
        index + 1,
        o.id,
        o.zoneId || '',
        o.receiverName,
        o.receiverPhone,
        o.deliveryAddress,
        Number(o.weightKg || 0),
        Number(o.codAmount || 0),
        o.status,
        o.updatedAt ? new Date(o.updatedAt).toLocaleString('vi-VN') : '',
      ]);

      row.getCell(8).numFmt = '#,##0 "₫"';
    });

    sheet2.columns.forEach((column) => {
      column.width = 20;
    });
    sheet2.getColumn(1).width = 5;
    sheet2.getColumn(2).width = 38;
    sheet2.getColumn(6).width = 40;

    return workbook;
  }

  /**
   * Export all orders with driver and route info to Excel (.xlsx)
   */
  async generateOrdersExcelExport(
    startDate?: string,
    endDate?: string,
    status?: string,
  ): Promise<ExcelJS.Workbook> {
    const workbook = new ExcelJS.Workbook();
    workbook.creator = 'SmartExpress Logistics';
    workbook.created = new Date();

    const sheet = workbook.addWorksheet('Danh sách Đơn hàng');

    // Title Banner
    sheet.mergeCells('A1:G1');
    const title = sheet.getCell('A1');
    title.value = 'SMARTEXPRESS LOGISTICS - BÁO CÁO DANH SÁCH ĐƠN HÀNG';
    title.font = { size: 15, bold: true, color: { argb: 'FFFFFFFF' } };
    title.fill = { type: 'pattern', pattern: 'solid', fgColor: { argb: 'FF1F4E79' } };
    title.alignment = { vertical: 'middle', horizontal: 'center' };
    sheet.getRow(1).height = 30;

    sheet.mergeCells('A2:G2');
    const subtitle = sheet.getCell('A2');
    subtitle.value = `Thời gian xuất: ${new Date().toLocaleString('vi-VN')}`;
    subtitle.font = { italic: true, size: 10, color: { argb: 'FF595959' } };
    subtitle.alignment = { vertical: 'middle', horizontal: 'left' };
    sheet.getRow(2).height = 20;

    // Header row
    const headerRow = sheet.getRow(4);
    headerRow.values = [
      'Mã Đơn',
      'Trạng thái',
      'Tiền Thu Hộ (COD)',
      'Phí giao hàng',
      'Người nhận',
      'Địa chỉ',
      'Tài xế',
    ];
    headerRow.font = { bold: true, color: { argb: 'FFFFFFFF' } };
    headerRow.fill = { type: 'pattern', pattern: 'solid', fgColor: { argb: 'FF2F5597' } };
    headerRow.alignment = { vertical: 'middle', horizontal: 'center' };
    headerRow.height = 25;

    // Query orders with route and driver
    const qb = this.orderRepo
      .createQueryBuilder('order')
      .leftJoin('stops', 'stop', 'stop.order_id = order.id')
      .leftJoin('routes', 'route', 'route.id = stop.route_id')
      .leftJoin('users', 'driver_user', 'driver_user.id = route.driver_id')
      .addSelect('driver_user.full_name', 'driverName')
      .addSelect('route.driver_id', 'driverId')
      .orderBy('order.created_at', 'DESC');

    if (startDate) {
      qb.andWhere('order.created_at >= :startDate', {
        startDate: this.toLocalDayStart(startDate),
      });
    }
    if (endDate) {
      qb.andWhere('order.created_at <= :endDate', {
        endDate: this.toLocalDayEnd(endDate),
      });
    }
    if (status && status !== 'ALL') {
      qb.andWhere('order.status = :status', { status });
    }

    const { entities: orders, raw } = await qb.getRawAndEntities<{
      driverName?: string;
      driver_user_full_name?: string;
    }>();

    const STATUS_MAP: Record<string, string> = {
      CREATED: 'Mới tạo',
      CONFIRMED: 'Đã xác nhận',
      PICKUP_ASSIGNED: 'Chờ lấy hàng',
      PICKING_UP: 'Đang lấy hàng',
      PICKED_UP: 'Đã lấy hàng',
      AT_HUB: 'Đã nhập Hub',
      READY_FOR_TRANSFER: 'Chờ trung chuyển',
      IN_TRANSFER: 'Đang trung chuyển',
      NEW: 'Sẵn sàng giao',
      ASSIGNED: 'Đã phân công',
      IN_TRANSIT: 'Đang giao hàng',
      DELIVERED: 'Giao thành công',
      FAILED: 'Giao thất bại',
      RESCHEDULED: 'Hẹn giao lại',
      RETURNING: 'Đang hoàn hàng',
      RETURNED: 'Đã hoàn hàng',
      CANCELLED: 'Đã hủy',
    };

    orders.forEach((o, index) => {
      const rawItem = raw[index];
      const driverName = rawItem?.driverName || rawItem?.driver_user_full_name || 'Chưa phân công';
      const weight = Number(o.weightKg || 1);
      const deliveryFee =
        o.deliveryFee !== undefined && o.deliveryFee !== null && Number(o.deliveryFee) >= 0
          ? Number(o.deliveryFee)
          : Math.round(20000 + Math.max(0, weight - 1) * 5000);

      const row = sheet.addRow([
        o.code || o.id,
        STATUS_MAP[o.status] || o.status,
        Number(o.codAmount || 0),
        deliveryFee,
        `${o.receiverName} (${o.receiverPhone})`,
        o.deliveryAddress,
        driverName,
      ]);

      // Formatting
      row.getCell(3).numFmt = '#,##0 "₫"';
      row.getCell(4).numFmt = '#,##0 "₫"';
      row.getCell(1).alignment = { horizontal: 'center' };
      row.getCell(2).alignment = { horizontal: 'center' };
      row.getCell(3).alignment = { horizontal: 'right' };
      row.getCell(4).alignment = { horizontal: 'right' };
      row.getCell(5).alignment = { horizontal: 'left' };
      row.getCell(6).alignment = { horizontal: 'left' };
      row.getCell(7).alignment = { horizontal: 'left' };
    });

    sheet.columns = [
      { width: 20 },
      { width: 18 },
      { width: 22 },
      { width: 18 },
      { width: 30 },
      { width: 45 },
      { width: 25 },
    ];

    return workbook;
  }

  // ─── Analytics ───────────────────────────────────────────────────────

  private computeGrossFee(order: Order): number {
    const rawFee = Number(order.deliveryFee);
    return rawFee > 0
      ? rawFee
      : Math.min(60000, Math.round((20000 + 2000 * Number(order.weightKg || 0)) / 1000) * 1000);
  }

  private computeRevenueSplit(grossFee: number) {
    const platformRevenue = Math.round((grossFee * 0.15) / 1000) * 1000;
    const driverIncome = grossFee - platformRevenue;
    return { platformRevenue, driverIncome };
  }

  async getAnalytics(days: number, startDate?: string, endDate?: string) {
    const normalizedDays = Math.max(1, Number(days) || 7);
    const isCustomRange = Boolean(startDate && endDate);
    const now = new Date();
    const { start, end } = isCustomRange
      ? this.resolveCustomDateBounds(startDate!, endDate!)
      : {
          start:
            normalizedDays <= 7
              ? startOfWeek(now, { weekStartsOn: 1 })
              : normalizedDays <= 31
                ? startOfMonth(now)
                : startOfYear(now),
          end:
            normalizedDays <= 7
              ? endOfWeek(now, { weekStartsOn: 1 })
              : normalizedDays <= 31
                ? endOfMonth(now)
                : endOfYear(now),
        };

    const customSpanDays = Math.max(
      1,
      Math.floor((end.getTime() - start.getTime()) / (24 * 60 * 60 * 1000)) + 1,
    );

    // ── 1. Revenue Report ──────────────────────────────────────────────
    const deliveredOrders = await this.orderRepo
      .createQueryBuilder('o')
      .where('o.status = :status', { status: OrderStatus.DELIVERED })
      .andWhere('o.created_at >= :start AND o.created_at <= :end', { start, end })
      .getMany();

    let totalGrossRevenue = 0;
    let totalPlatformRevenue = 0;
    let totalDriverPayout = 0;

    type RevenueBucket = {
      label: string;
      grossRevenue: number;
      platformRevenue: number;
      driverPayout: number;
      deliveredOrders: number;
    };

    let chartData: RevenueBucket[];

    if (!isCustomRange && normalizedDays <= 7) {
      const dayLabels = ['T2', 'T3', 'T4', 'T5', 'T6', 'T7', 'CN'];
      chartData = dayLabels.map((label) => ({
        label,
        grossRevenue: 0,
        platformRevenue: 0,
        driverPayout: 0,
        deliveredOrders: 0,
      }));

      deliveredOrders.forEach((o) => {
        const grossFee = this.computeGrossFee(o);
        const { platformRevenue, driverIncome } = this.computeRevenueSplit(grossFee);

        totalGrossRevenue += grossFee;
        totalPlatformRevenue += platformRevenue;
        totalDriverPayout += driverIncome;

        const d = o.createdAt ? new Date(o.createdAt) : new Date();
        const jsDay = d.getDay();
        const weekdayIdx = jsDay === 0 ? 6 : jsDay - 1;
        chartData[weekdayIdx].grossRevenue += grossFee;
        chartData[weekdayIdx].platformRevenue += platformRevenue;
        chartData[weekdayIdx].driverPayout += driverIncome;
        chartData[weekdayIdx].deliveredOrders += 1;
      });
    } else if (
      (!isCustomRange && normalizedDays <= 31) ||
      (isCustomRange && customSpanDays <= 31)
    ) {
      // Current calendar month or custom range <= 31 days: daily buckets (dd/MM)
      chartData = [];
      const bucketByKey = new Map<string, RevenueBucket>();
      const cursor = startOfDay(new Date(start));
      while (cursor <= end) {
        const key = this.formatDateKey(cursor);
        const bucket: RevenueBucket = {
          label: this.formatDayMonth(cursor),
          grossRevenue: 0,
          platformRevenue: 0,
          driverPayout: 0,
          deliveredOrders: 0,
        };
        chartData.push(bucket);
        bucketByKey.set(key, bucket);
        cursor.setDate(cursor.getDate() + 1);
      }

      deliveredOrders.forEach((o) => {
        const grossFee = this.computeGrossFee(o);
        const { platformRevenue, driverIncome } = this.computeRevenueSplit(grossFee);

        totalGrossRevenue += grossFee;
        totalPlatformRevenue += platformRevenue;
        totalDriverPayout += driverIncome;

        const d = o.createdAt ? new Date(o.createdAt) : new Date();
        const bucket = bucketByKey.get(this.formatDateKey(d));
        if (bucket) {
          bucket.grossRevenue += grossFee;
          bucket.platformRevenue += platformRevenue;
          bucket.driverPayout += driverIncome;
          bucket.deliveredOrders += 1;
        }
      });
    } else if (isCustomRange) {
      // Custom range > 31 days: monthly buckets (Tháng M or Tháng M/YYYY)
      const monthBuckets = this.buildMonthlyBuckets(start, end);
      const bucketByMonthKey = new Map<string, RevenueBucket>();
      chartData = monthBuckets.map((m) => {
        const bucket: RevenueBucket = {
          label: m.label,
          grossRevenue: 0,
          platformRevenue: 0,
          driverPayout: 0,
          deliveredOrders: 0,
        };
        bucketByMonthKey.set(m.key, bucket);
        return bucket;
      });

      deliveredOrders.forEach((o) => {
        const grossFee = this.computeGrossFee(o);
        const { platformRevenue, driverIncome } = this.computeRevenueSplit(grossFee);

        totalGrossRevenue += grossFee;
        totalPlatformRevenue += platformRevenue;
        totalDriverPayout += driverIncome;

        const d = o.createdAt ? new Date(o.createdAt) : new Date();
        const monthKey = `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}`;
        const bucket = bucketByMonthKey.get(monthKey);
        if (bucket) {
          bucket.grossRevenue += grossFee;
          bucket.platformRevenue += platformRevenue;
          bucket.driverPayout += driverIncome;
          bucket.deliveredOrders += 1;
        }
      });
    } else {
      // Current year grouped into 4 quarters: Quý 1, Quý 2, Quý 3, Quý 4
      const quarterBuckets = this.buildQuarterBuckets();
      const bucketByQuarter = new Map<number, RevenueBucket>();
      chartData = quarterBuckets.map((qb) => {
        const bucket: RevenueBucket = {
          label: qb.label,
          grossRevenue: 0,
          platformRevenue: 0,
          driverPayout: 0,
          deliveredOrders: 0,
        };
        bucketByQuarter.set(qb.quarter, bucket);
        return bucket;
      });

      deliveredOrders.forEach((o) => {
        const grossFee = this.computeGrossFee(o);
        const { platformRevenue, driverIncome } = this.computeRevenueSplit(grossFee);

        totalGrossRevenue += grossFee;
        totalPlatformRevenue += platformRevenue;
        totalDriverPayout += driverIncome;

        const d = o.createdAt ? new Date(o.createdAt) : new Date();
        const q = Math.floor(d.getMonth() / 3) + 1;
        const bucket = bucketByQuarter.get(q);
        if (bucket) {
          bucket.grossRevenue += grossFee;
          bucket.platformRevenue += platformRevenue;
          bucket.driverPayout += driverIncome;
          bucket.deliveredOrders += 1;
        }
      });
    }

    const revenueReport = {
      summary: {
        totalGrossRevenue,
        totalPlatformRevenue,
        totalDriverPayout,
        deliveredCount: deliveredOrders.length,
      },
      chartData,
    };

    // ── 2. Top Drivers by Revenue ──────────────────────────────────────
    const driverOrders = await this.orderRepo
      .createQueryBuilder('o')
      .leftJoin('drivers', 'd', 'd.user_id = o.driver_id')
      .leftJoin('users', 'u', 'u.id = d.user_id')
      .addSelect('d.user_id', 'd_user_id')
      .addSelect('u.full_name', 'u_full_name')
      .addSelect('d.license_plate', 'd_license_plate')
      .addSelect('d.vehicle_type', 'd_vehicle_type')
      .where('o.status = :status', { status: OrderStatus.DELIVERED })
      .andWhere('o.created_at >= :start AND o.created_at <= :end', { start, end })
      .getRawAndEntities();

    const driverMap = new Map<
      string,
      {
        driverId: string;
        fullName: string;
        licensePlate: string;
        vehicleType: string;
        deliveredOrders: number;
        totalGrossRevenue: number;
        platformRevenue: number;
        driverNetIncome: number;
      }
    >();

    driverOrders.entities.forEach((o, idx) => {
      const raw = driverOrders.raw[idx] as Record<string, string | undefined>;
      const dId = o.driverId || (raw['d_user_id'] ?? '');
      if (!dId) return;

      const grossFee = this.computeGrossFee(o);
      const { platformRevenue, driverIncome } = this.computeRevenueSplit(grossFee);

      const existing = driverMap.get(dId);
      if (existing) {
        existing.deliveredOrders += 1;
        existing.totalGrossRevenue += grossFee;
        existing.platformRevenue += platformRevenue;
        existing.driverNetIncome += driverIncome;
      } else {
        driverMap.set(dId, {
          driverId: dId,
          fullName: raw['u_full_name'] ?? `Tài xế #${dId.slice(0, 8)}`,
          licensePlate: raw['d_license_plate'] ?? 'N/A',
          vehicleType: raw['d_vehicle_type'] ?? 'N/A',
          deliveredOrders: 1,
          totalGrossRevenue: grossFee,
          platformRevenue,
          driverNetIncome: driverIncome,
        });
      }
    });

    const topDriversByRevenue = [...driverMap.values()]
      .sort((a, b) => b.totalGrossRevenue - a.totalGrossRevenue)
      .slice(0, 10);

    // ── 3. Top Customers by Orders ─────────────────────────────────────
    const customerOrders = await this.orderRepo
      .createQueryBuilder('o')
      .where('o.status != :cancelled', { cancelled: OrderStatus.CANCELLED })
      .andWhere('o.created_at >= :start AND o.created_at <= :end', { start, end })
      .getMany();

    const customerMap = new Map<
      string,
      {
        customerName: string;
        customerPhone: string;
        deliveryAddress: string;
        totalOrders: number;
        deliveredOrders: number;
        totalCodValue: number;
        totalShippingFee: number;
      }
    >();

    customerOrders.forEach((o) => {
      const phone = o.receiverPhone;
      if (!phone) return;
      const grossFee = this.computeGrossFee(o);

      const existing = customerMap.get(phone);
      if (existing) {
        existing.totalOrders += 1;
        if (o.status === OrderStatus.DELIVERED) existing.deliveredOrders += 1;
        existing.totalCodValue += Number(o.codAmount || 0);
        existing.totalShippingFee += grossFee;
      } else {
        customerMap.set(phone, {
          customerName: o.receiverName || 'Khách vãng lai',
          customerPhone: phone,
          deliveryAddress: o.deliveryAddress || 'N/A',
          totalOrders: 1,
          deliveredOrders: o.status === OrderStatus.DELIVERED ? 1 : 0,
          totalCodValue: Number(o.codAmount || 0),
          totalShippingFee: grossFee,
        });
      }
    });

    const topCustomersByOrders = [...customerMap.values()]
      .sort((a, b) => b.totalOrders - a.totalOrders || b.totalCodValue - a.totalCodValue)
      .slice(0, 10);

    return { revenueReport, topDriversByRevenue, topCustomersByOrders };
  }

  // ─── Analytics Excel Export ──────────────────────────────────────────

  async generateAnalyticsExcelExport(
    days: number,
    type: string,
    startDate?: string,
    endDate?: string,
  ): Promise<ExcelJS.Workbook> {
    const data = await this.getAnalytics(days, startDate, endDate);

    const workbook = new ExcelJS.Workbook();
    workbook.creator = 'SmartExpress System';
    workbook.created = new Date();

    const exporter = this.exporterFactory.getExporter(type);
    exporter.export(workbook, data);

    return workbook;
  }
}
