import {
  BadRequestException,
  ConflictException,
  ForbiddenException,
  Injectable,
  Logger,
  NotFoundException,
} from '@nestjs/common';
import { DataSource, EntityManager } from 'typeorm';
import * as crypto from 'crypto';

import { ShopDebtEntryType, ShopDebtLedger } from '../entities/shop-debt-ledger.entity';
import { User, UserRole } from '../entities/user.entity';
import type { JwtPayload } from '../auth/interfaces/jwt-payload.interface';
import { roundMoney } from '../common/utils/cod-accounting.util';
import { QueryShopDebtLedgerDto } from './dto/query-shop-debt-ledger.dto';
import { RecordDebtPaymentDto } from './dto/record-debt-payment.dto';

export interface AppendShopDebtEntryParams {
  customerId: string;
  entryType: ShopDebtEntryType;
  /**
   * Positive magnitude (> 0) of the accounting event.
   * Sign is applied strictly per entryType:
   * - DEBT_ACCRUED   -> +magnitude (increases Shop debt owed to SmartExpress)
   * - DEBT_DEDUCTED  -> -magnitude (decreases Shop debt; must not exceed current balance)
   * - DEBT_REVERSED  -> -magnitude (reverses accrued debt; must not exceed current balance)
   * - MANUAL_PAYMENT -> -magnitude (Shop pays debt directly; must not exceed current balance)
   */
  amount: number;
  note: string;
  createdBy: string | null;
  payoutId?: string | null;
  referenceCode?: string | null;
}

export interface AppendShopDebtEntryResult {
  entry: ShopDebtLedger;
  previousBalance: number;
  currentBalance: number;
  idempotentReplay: boolean;
}

interface BalanceSumRow {
  total_balance: string | number | null;
}

interface LedgerSummaryRow {
  total_accrued: string | number | null;
  total_deducted: string | number | null;
  total_reversed: string | number | null;
  total_manual_paid: string | number | null;
  entry_count: string | number | null;
}

interface LedgerQueryRow {
  id: string;
  customer_id: string;
  payout_id: string | null;
  entry_type: ShopDebtEntryType;
  amount: string | number;
  balance_after: string | number;
  reference_code: string | null;
  note: string | null;
  created_by: string | null;
  created_by_name: string | null;
  created_at: Date;
}

interface CountRow {
  cnt: string | number;
}

/**
 * Generates a lexicographically time-ordered 36-char UUIDv7-compatible ID so entries created
 * within the same MySQL TIMESTAMP second maintain deterministic insertion order via ORDER BY created_at DESC, id DESC.
 */
let lastLedgerTimestampMs = 0;
let lastLedgerSeq = 0;

function generateOrderedLedgerId(): string {
  const now = Date.now();
  if (now > lastLedgerTimestampMs) {
    lastLedgerTimestampMs = now;
    lastLedgerSeq = 0;
  } else {
    lastLedgerSeq = (lastLedgerSeq + 1) & 0x0fff;
    if (lastLedgerSeq === 0) {
      lastLedgerTimestampMs += 1;
    }
  }

  const tsHex = lastLedgerTimestampMs.toString(16).padStart(12, '0');
  const seqHex = lastLedgerSeq.toString(16).padStart(3, '0');
  const randBytes = crypto.randomBytes(8);
  randBytes[0] = (randBytes[0] & 0x3f) | 0x80; // RFC 4122 variant
  const randHex = randBytes.toString('hex');

  return `${tsHex.slice(0, 8)}-${tsHex.slice(8, 12)}-7${seqHex}-${randHex.slice(0, 4)}-${randHex.slice(4, 16)}`;
}

/**
 * Append-only Shop Debt Ledger accounting service (Milestone 5.3).
 *
 * Strict invariants:
 * - Append-only: ZERO update/delete operations on shop_debt_ledgers.
 * - Shop-only: Applies exclusively to UserRole.CUSTOMER (never mixes Driver Debt).
 * - Balance integrity: Canonical Lock Order locks `users (customer_id)` with `pessimistic_write`
 *   before computing current balance = SUM(amount) and inserting the new entry with `balance_after >= 0`.
 * - Idempotent retry protection: Checked inside the locked `users` transaction by
 *   `(customer_id, entry_type, reference_code)` or `(customer_id, payout_id, entry_type)`.
 */
@Injectable()
export class ShopDebtLedgerService {
  private readonly logger = new Logger(ShopDebtLedgerService.name);

  constructor(private readonly dataSource: DataSource) {}

  private serializeEntry(
    entry: ShopDebtLedger,
    createdByName?: string | null,
  ): {
    id: string;
    customerId: string;
    payoutId: string | null;
    entryType: ShopDebtEntryType;
    amount: number;
    balanceAfter: number;
    referenceCode: string | null;
    note: string | null;
    createdBy: string | null;
    createdByName: string | null;
    createdAt: Date;
  } {
    return {
      id: entry.id,
      customerId: entry.customerId,
      payoutId: entry.payoutId ?? null,
      entryType: entry.entryType,
      amount: roundMoney(Number(entry.amount)),
      balanceAfter: roundMoney(Number(entry.balanceAfter)),
      referenceCode: entry.referenceCode ?? null,
      note: entry.note ?? null,
      createdBy: entry.createdBy ?? null,
      createdByName: createdByName ?? null,
      createdAt: entry.createdAt,
    };
  }

  /**
   * Computes current Shop debt balance strictly as SUM(amount) inside the caller's EntityManager.
   * Because shop_debt_ledgers is strictly append-only starting from 0, SUM(amount) === latest balance_after
   * and is completely immune to same-second MySQL TIMESTAMP ties.
   */
  async getCurrentBalanceInTx(manager: EntityManager, customerId: string): Promise<number> {
    const rows = await manager.query<BalanceSumRow[]>(
      `SELECT COALESCE(SUM(amount), 0) AS total_balance
       FROM shop_debt_ledgers
       WHERE customer_id = ?`,
      [customerId],
    );
    return roundMoney(Number(rows?.[0]?.total_balance || 0));
  }

  /**
   * Appends a single immutable ledger entry inside an active transaction.
   * Locks `users (customer_id)` with `pessimistic_write` (Canonical Lock Order #1: users -> ...).
   */
  async appendEntryInTx(
    manager: EntityManager,
    params: AppendShopDebtEntryParams,
  ): Promise<AppendShopDebtEntryResult> {
    const magnitude = roundMoney(Number(params.amount));
    if (isNaN(magnitude) || magnitude <= 0) {
      throw new BadRequestException('Số tiền bút toán công nợ phải lớn hơn 0');
    }

    const trimmedNote = params.note?.trim() ?? '';
    if (trimmedNote.length < 5) {
      throw new BadRequestException('Ghi chú bút toán công nợ phải có ít nhất 5 ký tự');
    }

    const normalizedRef = params.referenceCode?.trim() || null;
    const payoutId = params.payoutId?.trim() || null;

    // 1. Canonical Lock Order #1: Lock Shop/Customer record first (pessimistic_write)
    const customer = await manager.findOne(User, {
      where: { id: params.customerId },
      lock: { mode: 'pessimistic_write' },
    });

    if (!customer) {
      throw new NotFoundException(
        `Không tìm thấy tài khoản Shop/Khách hàng với id=${params.customerId}`,
      );
    }

    if (customer.role !== UserRole.CUSTOMER) {
      throw new BadRequestException(
        'Sổ công nợ Shop chỉ áp dụng cho tài khoản khách hàng (CUSTOMER), không áp dụng cho tài xế hoặc nhân viên nội bộ.',
      );
    }

    // 2. Apply authoritative accounting sign per MASTER_PLAN_REVIEW.md Section 3.2
    const signedAmount =
      params.entryType === ShopDebtEntryType.DEBT_ACCRUED ? magnitude : roundMoney(-magnitude);

    // 3. Idempotency / duplicate protection INSIDE the locked customer transaction
    if (normalizedRef) {
      const existingByRef = await manager.findOne(ShopDebtLedger, {
        where: {
          customerId: customer.id,
          entryType: params.entryType,
          referenceCode: normalizedRef,
        },
      });

      if (existingByRef) {
        const existingAmount = roundMoney(Number(existingByRef.amount));
        if (existingAmount !== signedAmount) {
          throw new ConflictException(
            `Mã tham chiếu "${normalizedRef}" đã được sử dụng cho giao dịch khác với số tiền không khớp.`,
          );
        }
        const currentBalance = await this.getCurrentBalanceInTx(manager, customer.id);
        return {
          entry: existingByRef,
          previousBalance: roundMoney(Number(existingByRef.balanceAfter) - existingAmount),
          currentBalance,
          idempotentReplay: true,
        };
      }
    } else if (payoutId) {
      const existingByPayout = await manager.findOne(ShopDebtLedger, {
        where: {
          customerId: customer.id,
          payoutId,
          entryType: params.entryType,
        },
      });

      if (existingByPayout) {
        const existingAmount = roundMoney(Number(existingByPayout.amount));
        if (existingAmount !== signedAmount) {
          throw new ConflictException(
            `Phiếu chi "${payoutId}" đã có bút toán ${params.entryType} với số tiền khác.`,
          );
        }
        const currentBalance = await this.getCurrentBalanceInTx(manager, customer.id);
        return {
          entry: existingByPayout,
          previousBalance: roundMoney(Number(existingByPayout.balanceAfter) - existingAmount),
          currentBalance,
          idempotentReplay: true,
        };
      }
    }

    // 4. Compute previousBalance INSIDE lock and enforce balance_after >= 0
    const previousBalance = await this.getCurrentBalanceInTx(manager, customer.id);
    const balanceAfter = roundMoney(previousBalance + signedAmount);

    if (signedAmount < 0 && previousBalance <= 0) {
      throw new BadRequestException(
        'Shop hiện không có dư nợ công nợ để khấu trừ hoặc thanh toán.',
      );
    }

    if (balanceAfter < 0) {
      throw new BadRequestException(
        `Số tiền (${magnitude.toLocaleString('vi-VN')} VNĐ) vượt quá dư nợ công nợ hiện tại (${previousBalance.toLocaleString('vi-VN')} VNĐ).`,
      );
    }

    // 5. Append immutable ledger entry (INSERT only — never UPDATE/DELETE)
    const now = new Date();
    const entry = manager.create(ShopDebtLedger, {
      id: generateOrderedLedgerId(),
      customerId: customer.id,
      payoutId,
      entryType: params.entryType,
      amount: signedAmount,
      balanceAfter,
      referenceCode: normalizedRef,
      note: trimmedNote,
      createdBy: params.createdBy,
      createdAt: now,
    });

    await manager.insert(ShopDebtLedger, entry);

    this.logger.log(
      `Appended shop_debt_ledgers entry ${entry.id} for customer ${customer.id}: ` +
        `type=${entry.entryType}, amount=${signedAmount}, prev=${previousBalance}, after=${balanceAfter}`,
    );

    return {
      entry,
      previousBalance,
      currentBalance: balanceAfter,
      idempotentReplay: false,
    };
  }

  /**
   * Standalone transactional wrapper for appending an immutable Shop debt ledger entry.
   */
  async appendEntry(params: AppendShopDebtEntryParams): Promise<AppendShopDebtEntryResult> {
    return this.dataSource.transaction((manager) => this.appendEntryInTx(manager, params));
  }

  /**
   * GET /api/settlements/shops/:customerId/debt-ledger
   * - ADMIN: allowed for any valid CUSTOMER account.
   * - CUSTOMER: allowed ONLY for their own account (customerId === user.sub).
   * - Other roles blocked by RolesGuard (403).
   */
  async getShopDebtLedger(customerId: string, query: QueryShopDebtLedgerDto, actor: JwtPayload) {
    // Anti-IDOR ownership check BEFORE any DB read for CUSTOMER
    if (actor.role === UserRole.CUSTOMER && actor.sub !== customerId) {
      throw new ForbiddenException('Bạn chỉ được phép xem sổ công nợ của chính tài khoản mình.');
    }

    const targetCustomer = await this.dataSource.getRepository(User).findOne({
      where: { id: customerId },
      select: ['id', 'fullName', 'phone', 'email', 'role'],
    });

    if (!targetCustomer) {
      throw new NotFoundException(`Không tìm thấy tài khoản Shop/Khách hàng với id=${customerId}`);
    }

    if (targetCustomer.role !== UserRole.CUSTOMER) {
      throw new BadRequestException(
        'Sổ công nợ Shop chỉ áp dụng cho tài khoản khách hàng (CUSTOMER).',
      );
    }

    const page = query.page ?? 1;
    const limit = query.limit ?? 20;
    const offset = (page - 1) * limit;

    // 1. Authoritative current balance & full-account summary (independent of pagination/filters)
    const [balanceRows, summaryRows] = await Promise.all([
      this.dataSource.query<BalanceSumRow[]>(
        `SELECT COALESCE(SUM(amount), 0) AS total_balance
         FROM shop_debt_ledgers
         WHERE customer_id = ?`,
        [customerId],
      ),
      this.dataSource.query<LedgerSummaryRow[]>(
        `SELECT
           COALESCE(SUM(CASE WHEN entry_type = 'DEBT_ACCRUED' THEN amount ELSE 0 END), 0) AS total_accrued,
           COALESCE(SUM(CASE WHEN entry_type = 'DEBT_DEDUCTED' THEN ABS(amount) ELSE 0 END), 0) AS total_deducted,
           COALESCE(SUM(CASE WHEN entry_type = 'DEBT_REVERSED' THEN ABS(amount) ELSE 0 END), 0) AS total_reversed,
           COALESCE(SUM(CASE WHEN entry_type = 'MANUAL_PAYMENT' THEN ABS(amount) ELSE 0 END), 0) AS total_manual_paid,
           COUNT(*) AS entry_count
         FROM shop_debt_ledgers
         WHERE customer_id = ?`,
        [customerId],
      ),
    ]);

    const currentBalance = roundMoney(Number(balanceRows?.[0]?.total_balance || 0));
    const summaryRow = summaryRows?.[0];

    // 2. Filtered & paginated ledger history (strictly chronological DESC)
    const whereClauses: string[] = ['l.customer_id = ?'];
    const filterParams: unknown[] = [customerId];

    if (query.entryType) {
      whereClauses.push('l.entry_type = ?');
      filterParams.push(query.entryType);
    }

    if (query.startDate) {
      whereClauses.push('l.created_at >= ?');
      filterParams.push(new Date(query.startDate));
    }

    if (query.endDate) {
      whereClauses.push('l.created_at <= ?');
      filterParams.push(new Date(query.endDate));
    }

    const whereSql = whereClauses.join(' AND ');

    const [countRows, rows] = await Promise.all([
      this.dataSource.query<CountRow[]>(
        `SELECT COUNT(*) AS cnt FROM shop_debt_ledgers l WHERE ${whereSql}`,
        filterParams,
      ),
      this.dataSource.query<LedgerQueryRow[]>(
        `SELECT
           l.id,
           l.customer_id,
           l.payout_id,
           l.entry_type,
           l.amount,
           l.balance_after,
           l.reference_code,
           l.note,
           l.created_by,
           u.full_name AS created_by_name,
           l.created_at
         FROM shop_debt_ledgers l
         LEFT JOIN users u ON u.id = l.created_by
         WHERE ${whereSql}
         ORDER BY l.created_at DESC, l.id DESC
         LIMIT ? OFFSET ?`,
        [...filterParams, limit, offset],
      ),
    ]);

    const total = Number(countRows?.[0]?.cnt || 0);
    const totalPages = Math.max(1, Math.ceil(total / limit));

    const items = (Array.isArray(rows) ? rows : []).map((r) => ({
      id: r.id,
      customerId: r.customer_id,
      payoutId: r.payout_id,
      entryType: r.entry_type,
      amount: roundMoney(Number(r.amount)),
      balanceAfter: roundMoney(Number(r.balance_after)),
      referenceCode: r.reference_code,
      note: r.note,
      createdBy: r.created_by,
      createdByName: r.created_by_name,
      createdAt: r.created_at,
    }));

    return {
      success: true,
      customer: {
        id: targetCustomer.id,
        fullName: targetCustomer.fullName,
        phone: targetCustomer.phone,
        email: targetCustomer.email,
      },
      currentBalance,
      summary: {
        totalAccrued: roundMoney(Number(summaryRow?.total_accrued || 0)),
        totalDeducted: roundMoney(Number(summaryRow?.total_deducted || 0)),
        totalReversed: roundMoney(Number(summaryRow?.total_reversed || 0)),
        totalManualPaid: roundMoney(Number(summaryRow?.total_manual_paid || 0)),
        entryCount: Number(summaryRow?.entry_count || 0),
      },
      items,
      total,
      page,
      limit,
      totalPages,
    };
  }

  /**
   * POST /api/settlements/shops/:customerId/record-debt-payment (ADMIN only)
   * Records a direct manual Shop debt payment (`MANUAL_PAYMENT`, amount = -paidAmount, balance_after >= 0).
   */
  async recordManualDebtPayment(
    customerId: string,
    dto: RecordDebtPaymentDto,
    adminUser: JwtPayload,
  ) {
    const result = await this.appendEntry({
      customerId,
      entryType: ShopDebtEntryType.MANUAL_PAYMENT,
      amount: dto.amount,
      referenceCode: dto.referenceCode,
      note: dto.note,
      createdBy: adminUser.sub,
      payoutId: null,
    });

    return {
      success: true,
      idempotentReplay: result.idempotentReplay,
      message: result.idempotentReplay
        ? 'Giao dịch thanh toán công nợ đã được ghi nhận trước đó (idempotent replay)'
        : 'Đã ghi nhận thanh toán công nợ Shop thành công',
      previousBalance: result.previousBalance,
      currentBalance: result.currentBalance,
      entry: this.serializeEntry(result.entry),
    };
  }
}
