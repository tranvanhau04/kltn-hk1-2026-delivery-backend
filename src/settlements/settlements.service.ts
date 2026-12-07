import {
  BadRequestException,
  ConflictException,
  Inject,
  Injectable,
  Logger,
  NotFoundException,
  Optional,
} from '@nestjs/common';
import { CACHE_MANAGER } from '@nestjs/cache-manager';
import type { Cache } from 'cache-manager';
import { DataSource } from 'typeorm';
import { v4 as uuidv4 } from 'uuid';

import {
  CodSettlementStatus,
  FeePayer,
  Order,
  OrderStatus,
  ShortfallResolution,
} from '../entities/order.entity';
import { Shift, ShiftStatus } from '../entities/shift.entity';
import { OrderStatusHistory } from '../entities/order-status-history.entity';
import { UserRole } from '../entities/user.entity';
import { CodPayoutStatus } from '../entities/cod-payout.entity';
import { S3Service } from '../s3/s3.service';
import type { JwtPayload } from '../auth/interfaces/jwt-payload.interface';
import {
  classifyShortfall,
  computeShortfallResolutionAllocation,
  getExpectedDriverCollectAmount,
  roundMoney,
  type ShortfallAllocationResult,
  type ShortfallType,
} from '../common/utils/cod-accounting.util';
import { QueryShortfallsDto } from './dto/query-shortfalls.dto';
import { ResolveShortfallDto } from './dto/resolve-shortfall.dto';
import { QueryDebtsOverviewDto } from './dto/query-debts-overview.dto';

interface ShortfallJoinRow {
  order_id: string;
  order_code: string;
  order_status: string;
  fee_payer: string;
  cod_amount: string | number;
  delivery_fee: string | number;
  insurance_fee: string | number;
  driver_collect_amount: string | number;
  cod_settlement_status: CodSettlementStatus;
  shortfall_amount: string | number;
  shortfall_resolution: string | null;
  shortfall_resolved_by: string | null;
  shortfall_resolved_by_name: string | null;
  shortfall_resolved_at: Date | null;
  shortfall_resolution_note: string | null;
  driver_debt_amount: string | number;
  settled_shop_cod_amount: string | number | null;
  platform_fee_collected: string | number | null;
  order_updated_at: Date;
  stop_id: string | null;
  pod_id: string | null;
  pod_photo_url: string | null;
  pod_cod_collected: string | number | null;
  pod_confirmed_at: Date | null;
  shift_id: string | null;
  shift_status: string | null;
  shift_start_time: Date | null;
  shift_end_time: Date | null;
  shift_cod_collected: string | number | null;
  shift_cod_submitted: string | number | null;
  shift_reconciled_by: string | null;
  shift_reconciled_at: Date | null;
  driver_id: string | null;
  driver_name: string | null;
  driver_phone: string | null;
  driver_license_plate: string | null;
  driver_vehicle_type: string | null;
  shop_id: string | null;
  shop_name: string | null;
  shop_phone: string | null;
  shop_email: string | null;
}

interface DeliveryPodContextRow {
  stop_id: string;
  route_id: string;
  shift_id: string | null;
  pod_id: string | null;
  pod_cod_collected: string | number | null;
}

interface SumDebtRow {
  total_debt: string | number | null;
}

@Injectable()
export class SettlementsService {
  private readonly logger = new Logger(SettlementsService.name);

  constructor(
    private readonly dataSource: DataSource,
    private readonly s3Service: S3Service,
    @Optional()
    @Inject(CACHE_MANAGER)
    private readonly cacheManager?: Cache,
  ) {}

  private async invalidateDashboardCache(): Promise<void> {
    if (this.cacheManager) {
      await this.cacheManager.del('dashboard_stats').catch(() => undefined);
    }
  }

  private deriveRowShortfallClassification(row: ShortfallJoinRow): {
    shortfallType: ShortfallType;
    podShortfallAmount: number;
    shiftDiscrepancy: number;
    effectiveShortfallAmount: number;
    reason: string;
    allowedResolutions: ShortfallResolution[];
  } {
    const expectedCollect = getExpectedDriverCollectAmount({
      codAmount: Number(row.cod_amount || 0),
      deliveryFee: Number(row.delivery_fee || 0),
      insuranceFee: Number(row.insurance_fee || 0),
      driverCollectAmount: Number(row.driver_collect_amount || 0),
      feePayer: (row.fee_payer as FeePayer) || FeePayer.SENDER,
    });
    const podCollected = row.pod_id !== null ? roundMoney(Number(row.pod_cod_collected || 0)) : 0;
    const shiftCollected =
      row.shift_id !== null ? roundMoney(Number(row.shift_cod_collected || 0)) : null;
    const shiftSubmitted =
      row.shift_id !== null ? roundMoney(Number(row.shift_cod_submitted || 0)) : null;

    const classified = classifyShortfall({
      expectedCollectAmount: expectedCollect,
      podCodCollected: podCollected,
      shiftCodCollected: shiftCollected,
      shiftCodSubmitted: shiftSubmitted,
    });

    // Determine fallback classification for historical resolved orders whose shift was later reconciled
    const shortfallType: ShortfallType =
      classified.shortfallType ??
      (roundMoney(Number(row.shortfall_amount || 0)) > 0 ? 'POD_SHORTFALL' : 'SHIFT_SHORTFALL');

    const effectiveShortfallAmount =
      shortfallType === 'POD_SHORTFALL'
        ? classified.podShortfallAmount > 0
          ? classified.podShortfallAmount
          : roundMoney(Number(row.shortfall_amount || 0))
        : classified.shiftDiscrepancy > 0
          ? classified.shiftDiscrepancy
          : roundMoney(Number(row.driver_debt_amount || 0));

    const reason =
      shortfallType === 'POD_SHORTFALL'
        ? `Tài xế thu thiếu tại POD: thực thu ${podCollected.toLocaleString('vi-VN')} / phải thu ${expectedCollect.toLocaleString('vi-VN')} VNĐ (thiếu ${effectiveShortfallAmount.toLocaleString('vi-VN')} VNĐ)`
        : `Tài xế đã thu đủ tại POD nhưng nộp thiếu tiền mặt về Hub: thực nộp ${(shiftSubmitted ?? 0).toLocaleString('vi-VN')} / đã thu ${(shiftCollected ?? 0).toLocaleString('vi-VN')} VNĐ (thiếu ${classified.shiftDiscrepancy.toLocaleString('vi-VN')} VNĐ)`;

    const allowedResolutions: ShortfallResolution[] =
      shortfallType === 'POD_SHORTFALL' && classified.shiftDiscrepancy <= 0
        ? [ShortfallResolution.DRIVER_DEBT_CONFIRMED, ShortfallResolution.ADJUST_SHOP_COD]
        : [ShortfallResolution.DRIVER_DEBT_CONFIRMED];

    return {
      shortfallType,
      podShortfallAmount: classified.podShortfallAmount,
      shiftDiscrepancy: classified.shiftDiscrepancy,
      effectiveShortfallAmount,
      reason,
      allowedResolutions,
    };
  }

  private deduplicateByOrder(rows: ShortfallJoinRow[]): ShortfallJoinRow[] {
    const map = new Map<string, ShortfallJoinRow>();
    for (const row of rows) {
      const existing = map.get(row.order_id);
      if (!existing) {
        map.set(row.order_id, row);
        continue;
      }
      const prevTime = existing.pod_confirmed_at
        ? new Date(existing.pod_confirmed_at).getTime()
        : 0;
      const currTime = row.pod_confirmed_at ? new Date(row.pod_confirmed_at).getTime() : 0;
      if (currTime >= prevTime) {
        map.set(row.order_id, row);
      }
    }
    return Array.from(map.values());
  }

  private buildShortfallBaseSelectSql(): string {
    return `
      SELECT
        o.id AS order_id,
        o.code AS order_code,
        o.status AS order_status,
        o.fee_payer,
        o.cod_amount,
        o.delivery_fee,
        o.insurance_fee,
        o.driver_collect_amount,
        o.cod_settlement_status,
        o.shortfall_amount,
        o.shortfall_resolution,
        o.shortfall_resolved_by,
        ru.full_name AS shortfall_resolved_by_name,
        o.shortfall_resolved_at,
        o.shortfall_resolution_note,
        o.driver_debt_amount,
        o.settled_shop_cod_amount,
        o.platform_fee_collected,
        o.updated_at AS order_updated_at,
        s.id AS stop_id,
        p.id AS pod_id,
        p.photo_url AS pod_photo_url,
        p.cod_collected AS pod_cod_collected,
        p.confirmed_at AS pod_confirmed_at,
        sh.id AS shift_id,
        sh.status AS shift_status,
        sh.start_time AS shift_start_time,
        sh.end_time AS shift_end_time,
        sh.cod_collected AS shift_cod_collected,
        sh.cod_submitted AS shift_cod_submitted,
        sh.reconciled_by AS shift_reconciled_by,
        sh.reconciled_at AS shift_reconciled_at,
        COALESCE(sh.driver_id, r.driver_id, o.driver_id) AS driver_id,
        du.full_name AS driver_name,
        du.phone AS driver_phone,
        d.license_plate AS driver_license_plate,
        d.vehicle_type AS driver_vehicle_type,
        o.customer_id AS shop_id,
        cu.full_name AS shop_name,
        cu.phone AS shop_phone,
        cu.email AS shop_email
      FROM orders o
      LEFT JOIN stops s ON s.order_id = o.id AND s.status = 'COMPLETED'
      LEFT JOIN proof_of_deliveries p ON p.stop_id = s.id
      LEFT JOIN routes r ON r.id = s.route_id
      LEFT JOIN shifts sh ON sh.id = r.shift_id
      LEFT JOIN users du ON du.id = COALESCE(sh.driver_id, r.driver_id, o.driver_id)
      LEFT JOIN drivers d ON d.user_id = COALESCE(sh.driver_id, r.driver_id, o.driver_id)
      LEFT JOIN users cu ON cu.id = o.customer_id
      LEFT JOIN users ru ON ru.id = o.shortfall_resolved_by
    `;
  }

  /**
   * GET /api/settlements/shortfalls (ADMIN only — read-only)
   * Lists ONLY shortfall orders (pending review or already resolved), with pagination & filters.
   */
  async listShortfalls(query: QueryShortfallsDto) {
    const page = query.page ?? 1;
    const limit = query.limit ?? 20;

    const whereClauses: string[] = [];
    const params: unknown[] = [];

    if (query.status === 'PENDING') {
      whereClauses.push(`o.cod_settlement_status = ?`);
      params.push(CodSettlementStatus.SHORTFALL_PENDING_REVIEW);
    } else if (query.status === 'RESOLVED') {
      whereClauses.push(`o.shortfall_resolved_at IS NOT NULL`);
    } else {
      whereClauses.push(`(o.cod_settlement_status = ? OR o.shortfall_resolved_at IS NOT NULL)`);
      params.push(CodSettlementStatus.SHORTFALL_PENDING_REVIEW);
    }

    if (query.driverId?.trim()) {
      whereClauses.push(`COALESCE(sh.driver_id, r.driver_id, o.driver_id) = ?`);
      params.push(query.driverId.trim());
    }

    if (query.shiftId?.trim()) {
      whereClauses.push(`sh.id = ?`);
      params.push(query.shiftId.trim());
    }

    if (query.search?.trim()) {
      const pattern = `%${query.search.trim()}%`;
      whereClauses.push(
        `(o.code LIKE ? OR du.full_name LIKE ? OR cu.full_name LIKE ? OR cu.phone LIKE ?)`,
      );
      params.push(pattern, pattern, pattern, pattern);
    }

    const sql = `
      ${this.buildShortfallBaseSelectSql()}
      WHERE ${whereClauses.join(' AND ')}
      ORDER BY
        CASE WHEN o.cod_settlement_status = '${CodSettlementStatus.SHORTFALL_PENDING_REVIEW}' THEN 0 ELSE 1 END ASC,
        o.updated_at DESC,
        o.id ASC
    `;

    const rawRows: unknown = await this.dataSource.query(sql, params);
    const deduped = this.deduplicateByOrder(
      Array.isArray(rawRows) ? (rawRows as ShortfallJoinRow[]) : [],
    );

    const mappedAll = deduped
      .map((row) => {
        const cls = this.deriveRowShortfallClassification(row);
        const isPending =
          row.cod_settlement_status === CodSettlementStatus.SHORTFALL_PENDING_REVIEW &&
          row.shortfall_resolved_at === null;
        return {
          orderId: row.order_id,
          orderCode: row.order_code,
          orderStatus: row.order_status,
          codSettlementStatus: row.cod_settlement_status,
          shortfallType: cls.shortfallType,
          resolutionStatus: isPending ? ('PENDING' as const) : ('RESOLVED' as const),
          shiftId: row.shift_id,
          shiftStatus: row.shift_status,
          shiftCodCollected:
            row.shift_id !== null ? roundMoney(Number(row.shift_cod_collected || 0)) : null,
          shiftCodSubmitted:
            row.shift_id !== null ? roundMoney(Number(row.shift_cod_submitted || 0)) : null,
          shiftDiscrepancy: cls.shiftDiscrepancy,
          driver: row.driver_id
            ? {
                id: row.driver_id,
                fullName: row.driver_name,
                phone: row.driver_phone,
                licensePlate: row.driver_license_plate,
              }
            : null,
          shop: row.shop_id
            ? {
                id: row.shop_id,
                fullName: row.shop_name,
                phone: row.shop_phone,
                email: row.shop_email,
              }
            : null,
          feePayer: row.fee_payer as FeePayer,
          codAmount: roundMoney(Number(row.cod_amount || 0)),
          deliveryFee: roundMoney(Number(row.delivery_fee || 0)),
          insuranceFee: roundMoney(Number(row.insurance_fee || 0)),
          driverCollectAmount: roundMoney(Number(row.driver_collect_amount || 0)),
          podCodCollected:
            row.pod_id !== null ? roundMoney(Number(row.pod_cod_collected || 0)) : null,
          podShortfallAmount: cls.podShortfallAmount,
          shortfallAmount: cls.effectiveShortfallAmount,
          reason: cls.reason,
          allowedResolutions: cls.allowedResolutions,
          shortfallResolution: row.shortfall_resolution as ShortfallResolution | null,
          shortfallResolvedBy: row.shortfall_resolved_by,
          shortfallResolvedByName: row.shortfall_resolved_by_name,
          shortfallResolvedAt: row.shortfall_resolved_at,
          shortfallResolutionNote: row.shortfall_resolution_note,
          driverDebtAmount: roundMoney(Number(row.driver_debt_amount || 0)),
          settledShopCodAmount:
            row.settled_shop_cod_amount !== null
              ? roundMoney(Number(row.settled_shop_cod_amount))
              : null,
          platformFeeCollected:
            row.platform_fee_collected !== null
              ? roundMoney(Number(row.platform_fee_collected))
              : null,
          updatedAt: row.order_updated_at,
        };
      })
      .filter((item) => !query.shortfallType || item.shortfallType === query.shortfallType);

    const pendingCount = mappedAll.filter((i) => i.resolutionStatus === 'PENDING').length;
    const resolvedCount = mappedAll.filter((i) => i.resolutionStatus === 'RESOLVED').length;
    const total = mappedAll.length;
    const totalPages = Math.max(1, Math.ceil(total / limit));
    const offset = (page - 1) * limit;
    const items = mappedAll.slice(offset, offset + limit);

    return {
      success: true,
      items,
      total,
      page,
      limit,
      totalPages,
      summary: {
        pendingCount,
        resolvedCount,
      },
    };
  }

  /**
   * GET /api/settlements/shortfalls/:orderId (ADMIN only — read-only)
   * Returns full historical Order, POD, Shift, classification, and non-mutating allocation preview.
   */
  async getShortfallDetail(orderId: string) {
    const sql = `
      ${this.buildShortfallBaseSelectSql()}
      WHERE o.id = ?
        AND (o.cod_settlement_status = ? OR o.shortfall_resolved_at IS NOT NULL)
    `;

    const rawRows: unknown = await this.dataSource.query(sql, [
      orderId,
      CodSettlementStatus.SHORTFALL_PENDING_REVIEW,
    ]);
    const deduped = this.deduplicateByOrder(
      Array.isArray(rawRows) ? (rawRows as ShortfallJoinRow[]) : [],
    );

    if (deduped.length === 0) {
      throw new NotFoundException(`Không tìm thấy đơn hàng shortfall với id=${orderId}`);
    }

    const row = deduped[0];
    const cls = this.deriveRowShortfallClassification(row);
    const podCollected = row.pod_id !== null ? roundMoney(Number(row.pod_cod_collected || 0)) : 0;

    let presignedPhotoUrl: string | null = null;
    if (row.pod_photo_url) {
      presignedPhotoUrl = await this.s3Service.getPresignedUrl(row.pod_photo_url);
    }

    const orderLike = {
      codAmount: roundMoney(Number(row.cod_amount || 0)),
      deliveryFee: roundMoney(Number(row.delivery_fee || 0)),
      insuranceFee: roundMoney(Number(row.insurance_fee || 0)),
      driverCollectAmount: roundMoney(Number(row.driver_collect_amount || 0)),
      feePayer: (row.fee_payer as FeePayer) || FeePayer.SENDER,
    };

    const driverDebtPreview = computeShortfallResolutionAllocation({
      order: orderLike,
      shortfallType: cls.shortfallType,
      resolution: ShortfallResolution.DRIVER_DEBT_CONFIRMED,
      podCodCollected: podCollected,
      remainingShiftDiscrepancy: cls.shiftDiscrepancy,
    });

    const adjustShopCodPreview: ShortfallAllocationResult | null = cls.allowedResolutions.includes(
      ShortfallResolution.ADJUST_SHOP_COD,
    )
      ? computeShortfallResolutionAllocation({
          order: orderLike,
          shortfallType: cls.shortfallType,
          resolution: ShortfallResolution.ADJUST_SHOP_COD,
          podCodCollected: podCollected,
        })
      : null;

    const isPending =
      row.cod_settlement_status === CodSettlementStatus.SHORTFALL_PENDING_REVIEW &&
      row.shortfall_resolved_at === null;

    return {
      success: true,
      order: {
        id: row.order_id,
        code: row.order_code,
        status: row.order_status,
        feePayer: orderLike.feePayer,
        codAmount: orderLike.codAmount,
        deliveryFee: orderLike.deliveryFee,
        insuranceFee: orderLike.insuranceFee,
        driverCollectAmount: orderLike.driverCollectAmount,
        codSettlementStatus: row.cod_settlement_status,
        shortfallAmount: roundMoney(Number(row.shortfall_amount || 0)),
        shortfallResolution: row.shortfall_resolution as ShortfallResolution | null,
        shortfallResolvedBy: row.shortfall_resolved_by,
        shortfallResolvedByName: row.shortfall_resolved_by_name,
        shortfallResolvedAt: row.shortfall_resolved_at,
        shortfallResolutionNote: row.shortfall_resolution_note,
        driverDebtAmount: roundMoney(Number(row.driver_debt_amount || 0)),
        settledShopCodAmount:
          row.settled_shop_cod_amount !== null
            ? roundMoney(Number(row.settled_shop_cod_amount))
            : null,
        platformFeeCollected:
          row.platform_fee_collected !== null
            ? roundMoney(Number(row.platform_fee_collected))
            : null,
      },
      pod: row.pod_id
        ? {
            id: row.pod_id,
            stopId: row.stop_id,
            codCollected: podCollected,
            photoUrl: presignedPhotoUrl,
            confirmedAt: row.pod_confirmed_at,
          }
        : null,
      shift: row.shift_id
        ? {
            id: row.shift_id,
            status: row.shift_status,
            startTime: row.shift_start_time,
            endTime: row.shift_end_time,
            codCollected: roundMoney(Number(row.shift_cod_collected || 0)),
            codSubmitted: roundMoney(Number(row.shift_cod_submitted || 0)),
            discrepancy: cls.shiftDiscrepancy,
            reconciledBy: row.shift_reconciled_by,
            reconciledAt: row.shift_reconciled_at,
          }
        : null,
      driver: row.driver_id
        ? {
            id: row.driver_id,
            fullName: row.driver_name,
            phone: row.driver_phone,
            licensePlate: row.driver_license_plate,
            vehicleType: row.driver_vehicle_type,
          }
        : null,
      shop: row.shop_id
        ? {
            id: row.shop_id,
            fullName: row.shop_name,
            phone: row.shop_phone,
            email: row.shop_email,
          }
        : null,
      classification: {
        shortfallType: cls.shortfallType,
        resolutionStatus: isPending ? ('PENDING' as const) : ('RESOLVED' as const),
        podShortfallAmount: cls.podShortfallAmount,
        shiftDiscrepancy: cls.shiftDiscrepancy,
        effectiveShortfallAmount: cls.effectiveShortfallAmount,
        reason: cls.reason,
        allowedResolutions: cls.allowedResolutions,
      },
      accountingPreview: {
        [ShortfallResolution.DRIVER_DEBT_CONFIRMED]: driverDebtPreview,
        [ShortfallResolution.ADJUST_SHOP_COD]: adjustShopCodPreview,
      },
    };
  }

  /**
   * POST /api/settlements/orders/:id/resolve-shortfall (ADMIN only)
   * Atomically resolves a COD shortfall order using Canonical Lock Order: shifts -> orders.
   * - Never modifies original POD cod_collected, shift cod_collected/cod_submitted, or order fees/codAmount.
   * - Never creates payouts or shop_debt_ledgers (strictly out of scope for Milestone 5.2).
   * - Forbids ADJUST_SHOP_COD on SHIFT_SHORTFALL (400 BadRequestException — SF-06).
   * - Rejects double resolution (409 ConflictException).
   */
  async resolveShortfall(orderId: string, dto: ResolveShortfallDto, user: JwtPayload) {
    const trimmedNote = dto.note?.trim() ?? '';
    if (trimmedNote.length < 5) {
      throw new BadRequestException('Ghi chú xử lý shortfall phải có ít nhất 5 ký tự');
    }

    const finalNote = dto.evidenceUrl?.trim()
      ? `${trimmedNote} [Bằng chứng: ${dto.evidenceUrl.trim()}]`
      : trimmedNote;

    return this.dataSource.transaction(async (manager) => {
      // 1. Discover linked shift_id so we lock in Canonical Lock Order: shifts -> orders
      const ctxRows = await manager.query<DeliveryPodContextRow[]>(
        `SELECT
           s.id AS stop_id,
           s.route_id AS route_id,
           r.shift_id AS shift_id,
           p.id AS pod_id,
           p.cod_collected AS pod_cod_collected
         FROM stops s
         INNER JOIN routes r ON r.id = s.route_id
         LEFT JOIN proof_of_deliveries p ON p.stop_id = s.id
         WHERE s.order_id = ?
           AND s.status = 'COMPLETED'
         ORDER BY p.confirmed_at DESC
         LIMIT 1`,
        [orderId],
      );
      const deliveryCtx = Array.isArray(ctxRows) && ctxRows.length > 0 ? ctxRows[0] : null;

      // 2. Canonical Lock Order #1: Lock Shift (pessimistic_write) if linked
      let lockedShift: Shift | null = null;
      if (deliveryCtx?.shift_id) {
        lockedShift = await manager.findOne(Shift, {
          where: { id: deliveryCtx.shift_id },
          lock: { mode: 'pessimistic_write' },
        });
      }

      // 3. Canonical Lock Order #2: Lock Order (pessimistic_write)
      const order = await manager.findOne(Order, {
        where: { id: orderId },
        lock: { mode: 'pessimistic_write' },
      });

      if (!order) {
        throw new NotFoundException(`Không tìm thấy đơn hàng với id=${orderId}`);
      }

      // 4. Double resolution & status guards INSIDE lock
      if (order.shortfallResolvedAt !== null || order.shortfallResolution !== null) {
        throw new ConflictException(
          'Đơn hàng này đã được xử lý shortfall trước đó (không thể xử lý trùng lặp).',
        );
      }

      if (order.codSettlementStatus !== CodSettlementStatus.SHORTFALL_PENDING_REVIEW) {
        throw new ConflictException(
          `Đơn hàng không ở trạng thái SHORTFALL_PENDING_REVIEW (trạng thái hiện tại: ${order.codSettlementStatus}).`,
        );
      }

      if (order.status !== OrderStatus.DELIVERED) {
        throw new BadRequestException(
          `Chỉ có thể xử lý shortfall cho đơn hàng đã giao thành công (DELIVERED), trạng thái hiện tại: ${order.status}`,
        );
      }

      if (!deliveryCtx || !deliveryCtx.pod_id) {
        throw new BadRequestException(
          'Không tìm thấy chứng từ POD cho đơn hàng này, không thể xác định số tiền thực thu.',
        );
      }

      const expectedCollect = getExpectedDriverCollectAmount(order);
      const podCodCollected = roundMoney(Number(deliveryCtx.pod_cod_collected || 0));
      const shiftCodCollected = lockedShift
        ? roundMoney(Number(lockedShift.codCollected || 0))
        : null;
      const shiftCodSubmitted = lockedShift
        ? roundMoney(Number(lockedShift.codSubmitted || 0))
        : null;

      // 5. Classify POD_SHORTFALL vs SHIFT_SHORTFALL strictly from POD + Shift evidence
      const classified = classifyShortfall({
        expectedCollectAmount: expectedCollect,
        podCodCollected,
        shiftCodCollected,
        shiftCodSubmitted,
      });

      if (!classified.shortfallType) {
        throw new BadRequestException(
          'Không phát hiện chênh lệch thiếu hụt COD từ POD hoặc ca làm việc cho đơn hàng này.',
        );
      }

      // 6. Validate Shift lifecycle prerequisites
      if (lockedShift && lockedShift.status === ShiftStatus.OPEN) {
        throw new BadRequestException(
          'Ca tài xế vẫn đang ở trạng thái OPEN — cần đóng ca và đối soát trước khi xử lý shortfall.',
        );
      }

      // 7. SF-06 HARD GUARD: Strictly forbid ADJUST_SHOP_COD on SHIFT_SHORTFALL
      if (
        classified.shortfallType === 'SHIFT_SHORTFALL' &&
        dto.resolution === ShortfallResolution.ADJUST_SHOP_COD
      ) {
        throw new BadRequestException(
          'Cấm sử dụng ADJUST_SHOP_COD cho Shift Shortfall — tài xế đã thu đủ tiền từ người nhận nhưng nộp thiếu tại Hub. Chỉ cho phép DRIVER_DEBT_CONFIRMED hoặc thu bổ sung tiền mặt từ tài xế.',
        );
      }

      // 8. POD_SHORTFALL requires the related shift to be CLOSED (MASTER_PLAN_REVIEW.md Section 2.3)
      if (classified.shortfallType === 'POD_SHORTFALL') {
        if (!lockedShift || lockedShift.status !== ShiftStatus.CLOSED) {
          throw new BadRequestException(
            'Ca tài xế liên quan phải đã được đối soát đóng ca (CLOSED) trước khi xử lý POD Shortfall.',
          );
        }
        if (
          classified.shiftDiscrepancy > 0 &&
          dto.resolution === ShortfallResolution.ADJUST_SHOP_COD
        ) {
          throw new BadRequestException(
            'Không thể áp dụng ADJUST_SHOP_COD khi ca tài xế vẫn còn chênh lệch tiền mặt nộp thiếu tại Hub.',
          );
        }
      }

      // 9. Compute remaining shift discrepancy (for SHIFT_SHORTFALL so multi-order shifts never double-count debt)
      let remainingShiftDiscrepancy = classified.shiftDiscrepancy;
      if (classified.shortfallType === 'SHIFT_SHORTFALL' && lockedShift) {
        const sumRows = await manager.query<SumDebtRow[]>(
          `SELECT COALESCE(SUM(o2.driver_debt_amount), 0) AS total_debt
           FROM orders o2
           INNER JOIN stops s2 ON s2.order_id = o2.id AND s2.status = 'COMPLETED'
           INNER JOIN routes r2 ON r2.id = s2.route_id
           WHERE r2.shift_id = ?
             AND o2.id <> ?
             AND o2.shortfall_resolved_at IS NOT NULL`,
          [lockedShift.id, order.id],
        );
        const alreadyConfirmedDebt = roundMoney(Number(sumRows?.[0]?.total_debt || 0));
        remainingShiftDiscrepancy = roundMoney(
          Math.max(0, classified.shiftDiscrepancy - alreadyConfirmedDebt),
        );
      }

      // 10. Compute exact accounting allocation
      const allocation = computeShortfallResolutionAllocation({
        order,
        shortfallType: classified.shortfallType,
        resolution: dto.resolution,
        podCodCollected,
        remainingShiftDiscrepancy,
      });

      if (!allocation.accountingBalanced) {
        throw new BadRequestException('Lỗi kiểm tra phương trình cân đối kế toán COD shortfall.');
      }

      // 11. Persist ONLY shortfall resolution columns (original POD, shift cash & order fees stay untouched)
      const now = new Date();
      order.codSettlementStatus = CodSettlementStatus.RECONCILED_AT_HUB;
      order.shortfallResolution = dto.resolution;
      order.shortfallResolvedBy = user.sub;
      order.shortfallResolvedAt = now;
      order.shortfallResolutionNote = finalNote;
      order.driverDebtAmount = allocation.driverDebtAmount;
      order.settledShopCodAmount = allocation.settledShopCodAmount;
      order.platformFeeCollected = allocation.platformFeeCollected;
      order.updatedAt = now;

      await manager.save(Order, order);

      // 12. Append audit trail entry without altering OrderStatus (stays DELIVERED)
      const historyNote =
        `Admin xử lý ${classified.shortfallType} (${dto.resolution}): ` +
        `nợ tài xế=${allocation.driverDebtAmount.toLocaleString('vi-VN')}₫, ` +
        `COD trả Shop=${allocation.settledShopCodAmount.toLocaleString('vi-VN')}₫, ` +
        `phí thu về sàn=${allocation.platformFeeCollected.toLocaleString('vi-VN')}₫ — ` +
        `Lý do: ${finalNote}`;

      const history = manager.create(OrderStatusHistory, {
        id: uuidv4(),
        orderId: order.id,
        status: order.status,
        note: historyNote,
        createdAt: now,
      });
      await manager.save(OrderStatusHistory, history);

      // 13. Auto-close PENDING_SETTLEMENT shift if no more SHORTFALL_PENDING_REVIEW orders remain in this shift
      if (lockedShift && lockedShift.status === ShiftStatus.PENDING_SETTLEMENT) {
        const remainingShortfallRows = await manager.query<Array<{ cnt: string | number }>>(
          `SELECT COUNT(DISTINCT o2.id) AS cnt
           FROM orders o2
           INNER JOIN stops s2 ON s2.order_id = o2.id AND s2.status = 'COMPLETED'
           INNER JOIN routes r2 ON r2.id = s2.route_id
           WHERE r2.shift_id = ?
             AND o2.cod_settlement_status = ?`,
          [lockedShift.id, CodSettlementStatus.SHORTFALL_PENDING_REVIEW],
        );
        const remainingShortfalls = Number(remainingShortfallRows?.[0]?.cnt || 0);
        if (remainingShortfalls === 0) {
          lockedShift.status = ShiftStatus.CLOSED;
          lockedShift.reconciledBy = user.sub;
          lockedShift.reconciledAt = now;
          await manager.save(Shift, lockedShift);
          this.logger.log(
            `Auto-closed shift ${lockedShift.id} -> CLOSED after resolving all shortfall orders.`,
          );
        }
      }

      this.logger.log(
        `Resolved ${classified.shortfallType} for order ${order.id} (${order.code}) ` +
          `by admin ${user.sub} via ${dto.resolution}: debt=${allocation.driverDebtAmount}, ` +
          `shopCod=${allocation.settledShopCodAmount}, platformFee=${allocation.platformFeeCollected}`,
      );

      await this.invalidateDashboardCache();

      return {
        success: true,
        message: `Đã xử lý ${classified.shortfallType} bằng phương án ${dto.resolution}`,
        shortfallType: classified.shortfallType,
        order: {
          id: order.id,
          code: order.code,
          status: order.status,
          feePayer: order.feePayer,
          codAmount: roundMoney(Number(order.codAmount)),
          deliveryFee: roundMoney(Number(order.deliveryFee)),
          insuranceFee: roundMoney(Number(order.insuranceFee)),
          driverCollectAmount: roundMoney(Number(order.driverCollectAmount)),
          codSettlementStatus: order.codSettlementStatus,
          shortfallAmount: roundMoney(Number(order.shortfallAmount)),
          shortfallResolution: order.shortfallResolution,
          shortfallResolvedBy: order.shortfallResolvedBy,
          shortfallResolvedAt: order.shortfallResolvedAt,
          shortfallResolutionNote: order.shortfallResolutionNote,
          driverDebtAmount: roundMoney(Number(order.driverDebtAmount)),
          settledShopCodAmount: roundMoney(Number(order.settledShopCodAmount)),
          platformFeeCollected: roundMoney(Number(order.platformFeeCollected)),
        },
        allocation,
      };
    });
  }

  /**
   * GET /api/settlements/summary
   * ADMIN-only authoritative SQL aggregate for /dashboard/finance (no client-side 100-item truncation).
   */
  async getFinanceSummary() {
    const [payoutAggRows, debtAggRows, shopCountRows, shortfallCountRows, recentPayoutRows] =
      await Promise.all([
        this.dataSource.query<
          Array<{
            total_cod_settled: string | number | null;
            total_shipping_fee: string | number | null;
            total_return_fee: string | number | null;
            total_paid_out: string | number | null;
            pending_payout_count: string | number | null;
            completed_payout_count: string | number | null;
          }>
        >(
          `SELECT
             COALESCE(SUM(CASE WHEN status IN (?, ?, ?) THEN total_cod_collected ELSE 0 END), 0) AS total_cod_settled,
             COALESCE(SUM(CASE WHEN status IN (?, ?, ?) THEN total_shipping_fee ELSE 0 END), 0) AS total_shipping_fee,
             COALESCE(SUM(CASE WHEN status IN (?, ?, ?) THEN total_return_fee ELSE 0 END), 0) AS total_return_fee,
             COALESCE(SUM(CASE WHEN status = ? THEN net_payout_amount ELSE 0 END), 0) AS total_paid_out,
             COALESCE(SUM(CASE WHEN status IN (?, ?) THEN 1 ELSE 0 END), 0) AS pending_payout_count,
             COALESCE(SUM(CASE WHEN status IN (?, ?, ?) THEN 1 ELSE 0 END), 0) AS completed_payout_count
           FROM cod_payouts`,
          [
            CodPayoutStatus.PAID,
            CodPayoutStatus.SETTLED_DEBT_OFFSET,
            CodPayoutStatus.DEBT_CARRIED_FORWARD,
            CodPayoutStatus.PAID,
            CodPayoutStatus.SETTLED_DEBT_OFFSET,
            CodPayoutStatus.DEBT_CARRIED_FORWARD,
            CodPayoutStatus.PAID,
            CodPayoutStatus.SETTLED_DEBT_OFFSET,
            CodPayoutStatus.DEBT_CARRIED_FORWARD,
            CodPayoutStatus.PAID,
            CodPayoutStatus.DRAFT,
            CodPayoutStatus.CONFIRMED,
            CodPayoutStatus.PAID,
            CodPayoutStatus.SETTLED_DEBT_OFFSET,
            CodPayoutStatus.DEBT_CARRIED_FORWARD,
          ],
        ),
        this.dataSource.query<
          Array<{
            total_shop_debt: string | number | null;
            shops_with_debt_count: string | number | null;
          }>
        >(
          `SELECT
             COALESCE(SUM(CASE WHEN per_shop.bal > 0 THEN per_shop.bal ELSE 0 END), 0) AS total_shop_debt,
             COALESCE(SUM(CASE WHEN per_shop.bal > 0 THEN 1 ELSE 0 END), 0) AS shops_with_debt_count
           FROM (
             SELECT customer_id, COALESCE(SUM(amount), 0) AS bal
             FROM shop_debt_ledgers
             GROUP BY customer_id
           ) AS per_shop`,
        ),
        this.dataSource.query<Array<{ cnt: string | number }>>(
          `SELECT COUNT(*) AS cnt FROM users WHERE role = ?`,
          [UserRole.CUSTOMER],
        ),
        this.dataSource.query<Array<{ cnt: string | number }>>(
          `SELECT COUNT(*) AS cnt FROM orders WHERE cod_settlement_status = ?`,
          [CodSettlementStatus.SHORTFALL_PENDING_REVIEW],
        ),
        this.dataSource.query<
          Array<{
            id: string;
            code: string;
            customer_id: string;
            customer_name: string | null;
            customer_phone: string | null;
            customer_email: string | null;
            status: CodPayoutStatus;
            total_orders: number | string;
            total_cod_collected: number | string;
            total_shipping_fee: number | string;
            total_return_fee: number | string;
            gross_period_net: number | string;
            previous_debt_brought_forward: number | string;
            debt_deducted_amount: number | string;
            new_debt_carried_forward: number | string;
            net_payout_amount: number | string;
            bank_name: string | null;
            bank_account_no: string | null;
            bank_account_holder: string | null;
            payment_reference: string | null;
            cancelled_reason: string | null;
            created_by: string | null;
            created_by_name: string | null;
            confirmed_by: string | null;
            confirmed_by_name: string | null;
            confirmed_at: Date | null;
            paid_at: Date | null;
            created_at: Date;
            updated_at: Date;
          }>
        >(
          `SELECT
             p.*,
             c.full_name AS customer_name,
             c.phone AS customer_phone,
             c.email AS customer_email,
             cr.full_name AS created_by_name,
             cf.full_name AS confirmed_by_name
           FROM cod_payouts p
           LEFT JOIN users c ON c.id = p.customer_id
           LEFT JOIN users cr ON cr.id = p.created_by
           LEFT JOIN users cf ON cf.id = p.confirmed_by
           ORDER BY p.created_at DESC
           LIMIT 8`,
        ),
      ]);

    const payoutAgg = payoutAggRows?.[0];
    const debtAgg = debtAggRows?.[0];

    return {
      totalCodSettled: roundMoney(Number(payoutAgg?.total_cod_settled ?? 0)),
      totalShippingFee: roundMoney(Number(payoutAgg?.total_shipping_fee ?? 0)),
      totalReturnFee: roundMoney(Number(payoutAgg?.total_return_fee ?? 0)),
      totalPaidOut: roundMoney(Number(payoutAgg?.total_paid_out ?? 0)),
      pendingPayoutCount: Number(payoutAgg?.pending_payout_count ?? 0),
      completedPayoutCount: Number(payoutAgg?.completed_payout_count ?? 0),
      totalShopDebt: roundMoney(Number(debtAgg?.total_shop_debt ?? 0)),
      shopsWithDebtCount: Number(debtAgg?.shops_with_debt_count ?? 0),
      totalShopsCount: Number(shopCountRows?.[0]?.cnt ?? 0),
      pendingShortfallCount: Number(shortfallCountRows?.[0]?.cnt ?? 0),
      recentPayouts: (recentPayoutRows || []).map((r) => ({
        id: r.id,
        code: r.code,
        customerId: r.customer_id,
        customer: {
          id: r.customer_id,
          fullName: r.customer_name || 'Shop',
          phone: r.customer_phone || '',
          email: r.customer_email ?? null,
        },
        status: r.status,
        totalOrders: Number(r.total_orders || 0),
        totalCodCollected: roundMoney(Number(r.total_cod_collected || 0)),
        totalShippingFee: roundMoney(Number(r.total_shipping_fee || 0)),
        totalReturnFee: roundMoney(Number(r.total_return_fee || 0)),
        grossPeriodNet: roundMoney(Number(r.gross_period_net || 0)),
        previousDebtBroughtForward: roundMoney(Number(r.previous_debt_brought_forward || 0)),
        debtDeductedAmount: roundMoney(Number(r.debt_deducted_amount || 0)),
        newDebtCarriedForward: roundMoney(Number(r.new_debt_carried_forward || 0)),
        netPayoutAmount: roundMoney(Number(r.net_payout_amount || 0)),
        bankName: r.bank_name ?? null,
        bankAccountNo: r.bank_account_no ?? null,
        bankAccountHolder: r.bank_account_holder ?? null,
        paymentReference: r.payment_reference ?? null,
        cancelledReason: r.cancelled_reason ?? null,
        createdBy: r.created_by ?? null,
        createdByName: r.created_by_name ?? null,
        confirmedBy: r.confirmed_by ?? null,
        confirmedByName: r.confirmed_by_name ?? null,
        confirmedAt: r.confirmed_at ?? null,
        paidAt: r.paid_at ?? null,
        createdAt: r.created_at,
        updatedAt: r.updated_at,
      })),
    };
  }

  /**
   * GET /api/settlements/debts/overview
   * ADMIN-only SQL aggregate across ALL CUSTOMER shops (eliminates N+1 and 100-shop limit).
   */
  async getDebtsOverview(query: QueryDebtsOverviewDto) {
    const page = Math.max(1, Number(query.page) || 1);
    const limit = Math.min(200, Math.max(1, Number(query.limit) || 50));
    const offset = (page - 1) * limit;
    const onlyWithDebt = query.onlyWithDebt === 'true';
    const search = query.search?.trim() || '';

    const whereClauses: string[] = ['u.role = ?'];
    const params: unknown[] = [UserRole.CUSTOMER];

    if (search) {
      const like = `%${search}%`;
      whereClauses.push(
        '(u.full_name LIKE ? OR u.phone LIKE ? OR COALESCE(u.email, \'\') LIKE ?)',
      );
      params.push(like, like, like);
    }

    if (onlyWithDebt) {
      whereClauses.push('COALESCE(agg.current_balance, 0) > 0');
    }

    const whereSql = whereClauses.join(' AND ');

    const ledgerSubquery = `
      SELECT
        customer_id,
        GREATEST(0, COALESCE(SUM(amount), 0)) AS current_balance,
        COALESCE(SUM(CASE WHEN entry_type = 'DEBT_ACCRUED' THEN amount ELSE 0 END), 0) AS total_accrued,
        COALESCE(SUM(CASE WHEN entry_type = 'DEBT_DEDUCTED' THEN ABS(amount) ELSE 0 END), 0) AS total_deducted,
        COALESCE(SUM(CASE WHEN entry_type = 'MANUAL_PAYMENT' THEN ABS(amount) ELSE 0 END), 0) AS total_manual_paid,
        COUNT(*) AS entry_count
      FROM shop_debt_ledgers
      GROUP BY customer_id
    `;

    const [globalTotalsRows, countRows, rows] = await Promise.all([
      this.dataSource.query<
        Array<{
          total_shops: string | number;
          shops_with_debt: string | number;
          total_balance: string | number;
          total_accrued: string | number;
          total_deducted: string | number;
          total_manual_paid: string | number;
        }>
      >(
        `SELECT
           COUNT(u.id) AS total_shops,
           COALESCE(SUM(CASE WHEN COALESCE(agg.current_balance, 0) > 0 THEN 1 ELSE 0 END), 0) AS shops_with_debt,
           COALESCE(SUM(COALESCE(agg.current_balance, 0)), 0) AS total_balance,
           COALESCE(SUM(COALESCE(agg.total_accrued, 0)), 0) AS total_accrued,
           COALESCE(SUM(COALESCE(agg.total_deducted, 0)), 0) AS total_deducted,
           COALESCE(SUM(COALESCE(agg.total_manual_paid, 0)), 0) AS total_manual_paid
         FROM users u
         LEFT JOIN (${ledgerSubquery}) agg ON agg.customer_id = u.id
         WHERE u.role = ?`,
        [UserRole.CUSTOMER],
      ),
      this.dataSource.query<Array<{ cnt: string | number }>>(
        `SELECT COUNT(u.id) AS cnt
         FROM users u
         LEFT JOIN (${ledgerSubquery}) agg ON agg.customer_id = u.id
         WHERE ${whereSql}`,
        params,
      ),
      this.dataSource.query<
        Array<{
          id: string;
          full_name: string;
          phone: string;
          email: string | null;
          role: UserRole;
          status: string;
          current_balance: string | number;
          total_accrued: string | number;
          total_deducted: string | number;
          total_manual_paid: string | number;
          entry_count: string | number;
        }>
      >(
        `SELECT
           u.id,
           u.full_name,
           u.phone,
           u.email,
           u.role,
           u.status,
           COALESCE(agg.current_balance, 0) AS current_balance,
           COALESCE(agg.total_accrued, 0) AS total_accrued,
           COALESCE(agg.total_deducted, 0) AS total_deducted,
           COALESCE(agg.total_manual_paid, 0) AS total_manual_paid,
           COALESCE(agg.entry_count, 0) AS entry_count
         FROM users u
         LEFT JOIN (${ledgerSubquery}) agg ON agg.customer_id = u.id
         WHERE ${whereSql}
         ORDER BY COALESCE(agg.current_balance, 0) DESC, COALESCE(agg.entry_count, 0) DESC, u.full_name ASC
         LIMIT ? OFFSET ?`,
        [...params, limit, offset],
      ),
    ]);

    const gt = globalTotalsRows?.[0];
    const totalDeducted = roundMoney(Number(gt?.total_deducted ?? 0));
    const totalManualPaid = roundMoney(Number(gt?.total_manual_paid ?? 0));
    const total = Number(countRows?.[0]?.cnt ?? 0);

    return {
      totals: {
        totalBalance: roundMoney(Number(gt?.total_balance ?? 0)),
        shopsWithDebt: Number(gt?.shops_with_debt ?? 0),
        totalShops: Number(gt?.total_shops ?? 0),
        totalAccrued: roundMoney(Number(gt?.total_accrued ?? 0)),
        totalDeducted,
        totalManualPaid,
        totalSettled: roundMoney(totalDeducted + totalManualPaid),
      },
      items: (rows || []).map((r) => ({
        shop: {
          id: r.id,
          fullName: r.full_name,
          phone: r.phone,
          email: r.email ?? null,
          role: r.role,
          status: r.status,
        },
        currentBalance: roundMoney(Number(r.current_balance ?? 0)),
        totalAccrued: roundMoney(Number(r.total_accrued ?? 0)),
        totalDeducted: roundMoney(Number(r.total_deducted ?? 0)),
        totalManualPaid: roundMoney(Number(r.total_manual_paid ?? 0)),
        entryCount: Number(r.entry_count ?? 0),
      })),
      meta: {
        total,
        page,
        limit,
        totalPages: Math.max(1, Math.ceil(total / limit)),
      },
    };
  }
}
