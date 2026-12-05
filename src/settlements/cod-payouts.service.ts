import {
  BadRequestException,
  ConflictException,
  ForbiddenException,
  Injectable,
  Logger,
  NotFoundException,
} from '@nestjs/common';
import { DataSource, EntityManager, In, QueryFailedError } from 'typeorm';
import { v4 as uuidv4 } from 'uuid';
import * as crypto from 'crypto';

import { CodPayout, CodPayoutStatus } from '../entities/cod-payout.entity';
import { CodPayoutItem } from '../entities/cod-payout-item.entity';
import { CodSettlementStatus, Order, OrderStatus } from '../entities/order.entity';
import { ShopDebtEntryType, ShopDebtLedger } from '../entities/shop-debt-ledger.entity';
import { User, UserRole } from '../entities/user.entity';
import type { JwtPayload } from '../auth/interfaces/jwt-payload.interface';
import {
  computePayoutItemAmounts,
  computePayoutPeriodSummary,
  roundMoney,
} from '../common/utils/cod-accounting.util';
import { ShopDebtLedgerService } from './shop-debt-ledger.service';
import { CreatePayoutDto } from './dto/create-payout.dto';
import { QueryPayoutsDto } from './dto/query-payouts.dto';
import { MarkPayoutPaidDto } from './dto/mark-payout-paid.dto';
import { FinalizeOffsetPayoutDto } from './dto/finalize-offset-payout.dto';
import { CancelPayoutDto } from './dto/cancel-payout.dto';

interface PayoutCustomerRow {
  customer_id: string;
}

interface PayoutListRow {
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
}

interface PayoutItemDetailRow {
  id: string;
  payout_id: string;
  order_id: string;
  order_code: string | null;
  receiver_name: string | null;
  fee_payer: string | null;
  active_order_id: string | null;
  order_status_snapshot: string;
  cod_amount_snapshot: number | string;
  settled_shop_cod_amount: number | string;
  shipping_fee_deducted: number | string;
  return_fee_deducted: number | string;
  net_item_amount: number | string;
  created_at: Date;
}

interface CountRow {
  cnt: number | string;
}

const TERMINAL_PAYOUT_STATUSES = new Set<CodPayoutStatus>([
  CodPayoutStatus.PAID,
  CodPayoutStatus.SETTLED_DEBT_OFFSET,
  CodPayoutStatus.DEBT_CARRIED_FORWARD,
  CodPayoutStatus.CANCELLED,
]);

function generatePayoutCode(): string {
  const now = new Date();
  const y = now.getFullYear();
  const m = String(now.getMonth() + 1).padStart(2, '0');
  const d = String(now.getDate()).padStart(2, '0');
  const suffix = crypto.randomBytes(4).toString('hex').toUpperCase();
  return `PO-${y}${m}${d}-${suffix}`;
}

function isMysqlDuplicateEntryError(err: unknown): boolean {
  if (!(err instanceof QueryFailedError)) return false;
  const driverError = (
    err as QueryFailedError & { driverError?: { code?: string; errno?: number } }
  ).driverError;
  return driverError?.code === 'ER_DUP_ENTRY' || driverError?.errno === 1062;
}

/**
 * COD Payout & Settlement Finalization Service (Phase 5.4).
 *
 * Canonical Lock Ordering strictly enforced across every mutating transaction:
 *   users (customer_id) -> cod_payouts (id) -> orders (ORDER BY id ASC)
 *
 * Double protection (Application Lock + MySQL 8.0 Engine Constraints):
 * - At most 1 open (DRAFT/CONFIRMED) payout per Shop (`uq_cod_payouts_active_customer`).
 * - At most 1 active/settled payout per Order (`uq_payout_items_active_order`).
 * - Shop Debt Ledger entries are written ONLY on terminal finalization (`markPaid` / `finalizeOffset`)
 *   exclusively through `ShopDebtLedgerService.appendEntryInTx()` inside the same DB transaction.
 * - Cancelling a DRAFT/CONFIRMED payout preserves 100% history, frees `active_customer_id` and
 *   `active_order_id`, restores orders to `RECONCILED_AT_HUB` / `RETURN_FEE_PENDING`, and leaves
 *   `shop_debt_ledgers` completely untouched.
 */
@Injectable()
export class CodPayoutsService {
  private readonly logger = new Logger(CodPayoutsService.name);

  constructor(
    private readonly dataSource: DataSource,
    private readonly shopDebtLedgerService: ShopDebtLedgerService,
  ) {}

  private isOrderEligibleForPayout(order: Order): boolean {
    if (
      order.status === OrderStatus.DELIVERED &&
      order.codSettlementStatus === CodSettlementStatus.RECONCILED_AT_HUB
    ) {
      return true;
    }
    if (
      order.status === OrderStatus.RETURNED &&
      order.codSettlementStatus === CodSettlementStatus.RETURN_FEE_PENDING
    ) {
      return true;
    }
    return false;
  }

  private serializePayoutEntity(payout: CodPayout) {
    return {
      id: payout.id,
      code: payout.code,
      customerId: payout.customerId,
      activeCustomerId: payout.activeCustomerId,
      status: payout.status,
      totalOrders: Number(payout.totalOrders),
      totalCodCollected: roundMoney(Number(payout.totalCodCollected)),
      totalShippingFee: roundMoney(Number(payout.totalShippingFee)),
      totalReturnFee: roundMoney(Number(payout.totalReturnFee)),
      grossPeriodNet: roundMoney(Number(payout.grossPeriodNet)),
      previousDebtBroughtForward: roundMoney(Number(payout.previousDebtBroughtForward)),
      debtDeductedAmount: roundMoney(Number(payout.debtDeductedAmount)),
      newDebtCarriedForward: roundMoney(Number(payout.newDebtCarriedForward)),
      netPayoutAmount: roundMoney(Number(payout.netPayoutAmount)),
      bankName: payout.bankName,
      bankAccountNo: payout.bankAccountNo,
      bankAccountHolder: payout.bankAccountHolder,
      paymentReference: payout.paymentReference,
      cancelledReason: payout.cancelledReason,
      createdBy: payout.createdBy,
      confirmedBy: payout.confirmedBy,
      confirmedAt: payout.confirmedAt,
      paidAt: payout.paidAt,
      createdAt: payout.createdAt,
      updatedAt: payout.updatedAt,
    };
  }

  private serializePayoutListRow(row: PayoutListRow) {
    return {
      id: row.id,
      code: row.code,
      customerId: row.customer_id,
      customer: {
        id: row.customer_id,
        fullName: row.customer_name,
        phone: row.customer_phone,
        email: row.customer_email,
      },
      status: row.status,
      totalOrders: Number(row.total_orders),
      totalCodCollected: roundMoney(Number(row.total_cod_collected)),
      totalShippingFee: roundMoney(Number(row.total_shipping_fee)),
      totalReturnFee: roundMoney(Number(row.total_return_fee)),
      grossPeriodNet: roundMoney(Number(row.gross_period_net)),
      previousDebtBroughtForward: roundMoney(Number(row.previous_debt_brought_forward)),
      debtDeductedAmount: roundMoney(Number(row.debt_deducted_amount)),
      newDebtCarriedForward: roundMoney(Number(row.new_debt_carried_forward)),
      netPayoutAmount: roundMoney(Number(row.net_payout_amount)),
      bankName: row.bank_name,
      bankAccountNo: row.bank_account_no,
      bankAccountHolder: row.bank_account_holder,
      paymentReference: row.payment_reference,
      cancelledReason: row.cancelled_reason,
      createdBy: row.created_by,
      createdByName: row.created_by_name,
      confirmedBy: row.confirmed_by,
      confirmedByName: row.confirmed_by_name,
      confirmedAt: row.confirmed_at,
      paidAt: row.paid_at,
      createdAt: row.created_at,
      updatedAt: row.updated_at,
    };
  }

  /**
   * Resolves payout.customerId first (outside lock) so every mutating payout operation
   * acquires locks strictly in Canonical Lock Order: users -> cod_payouts -> orders (ORDER BY id ASC).
   */
  private async lockPayoutAndOrdersInTx(
    manager: EntityManager,
    payoutId: string,
  ): Promise<{
    customer: User;
    payout: CodPayout;
    items: CodPayoutItem[];
    orders: Order[];
  }> {
    const ownerRows = await manager.query<PayoutCustomerRow[]>(
      `SELECT customer_id FROM cod_payouts WHERE id = ? LIMIT 1`,
      [payoutId],
    );
    const customerId = ownerRows?.[0]?.customer_id;
    if (!customerId) {
      throw new NotFoundException(`Không tìm thấy phiếu chi COD với id=${payoutId}`);
    }

    // Canonical Lock Order #1: users (customer_id)
    const customer = await manager.findOne(User, {
      where: { id: customerId },
      lock: { mode: 'pessimistic_write' },
    });
    if (!customer) {
      throw new NotFoundException(`Không tìm thấy tài khoản Shop với id=${customerId}`);
    }

    // Canonical Lock Order #2: cod_payouts (id)
    const payout = await manager.findOne(CodPayout, {
      where: { id: payoutId },
      lock: { mode: 'pessimistic_write' },
    });
    if (!payout) {
      throw new NotFoundException(`Không tìm thấy phiếu chi COD với id=${payoutId}`);
    }

    const items = await manager.find(CodPayoutItem, {
      where: { payoutId: payout.id },
      order: { orderId: 'ASC' },
    });

    // Canonical Lock Order #3: orders (ORDER BY id ASC)
    const sortedOrderIds = Array.from(new Set(items.map((i) => i.orderId))).sort();
    const orders =
      sortedOrderIds.length > 0
        ? await manager.find(Order, {
            where: { id: In(sortedOrderIds) },
            order: { id: 'ASC' },
            lock: { mode: 'pessimistic_write' },
          })
        : [];

    return { customer, payout, items, orders };
  }

  // ─── GET /api/settlements/shops/:customerId/eligible-orders ──────────────────

  async getEligibleOrdersPreview(customerId: string, actor: JwtPayload) {
    if (actor.role === UserRole.CUSTOMER && actor.sub !== customerId) {
      throw new ForbiddenException(
        'Bạn chỉ được phép xem dữ liệu đối soát của chính tài khoản mình.',
      );
    }

    const customer = await this.dataSource.getRepository(User).findOne({
      where: { id: customerId },
      select: ['id', 'fullName', 'phone', 'email', 'role'],
    });
    if (!customer) {
      throw new NotFoundException(`Không tìm thấy tài khoản Shop/Khách hàng với id=${customerId}`);
    }
    if (customer.role !== UserRole.CUSTOMER) {
      throw new BadRequestException('Chỉ tài khoản khách hàng (CUSTOMER) mới có kỳ đối soát COD.');
    }

    const [eligibleOrders, activePayout, balanceRows] = await Promise.all([
      this.dataSource.getRepository(Order).find({
        where: [
          {
            customerId,
            status: OrderStatus.DELIVERED,
            codSettlementStatus: CodSettlementStatus.RECONCILED_AT_HUB,
          },
          {
            customerId,
            status: OrderStatus.RETURNED,
            codSettlementStatus: CodSettlementStatus.RETURN_FEE_PENDING,
          },
        ],
        order: { updatedAt: 'DESC', id: 'ASC' },
      }),
      this.dataSource.getRepository(CodPayout).findOne({
        where: { activeCustomerId: customerId },
        select: ['id', 'code', 'status', 'createdAt'],
      }),
      this.dataSource.query<Array<{ total_balance: string | number | null }>>(
        `SELECT COALESCE(SUM(amount), 0) AS total_balance FROM shop_debt_ledgers WHERE customer_id = ?`,
        [customerId],
      ),
    ]);

    const currentDebtBalance = roundMoney(Number(balanceRows?.[0]?.total_balance || 0));
    const itemPreviews = eligibleOrders.map((order) => {
      const calc = computePayoutItemAmounts(order);
      return {
        orderId: order.id,
        orderCode: order.code,
        status: order.status,
        codSettlementStatus: order.codSettlementStatus,
        feePayer: order.feePayer,
        codAmount: calc.codAmountSnapshot,
        settledShopCodAmount: calc.settledShopCodAmount,
        shippingFeeDeducted: calc.shippingFeeDeducted,
        returnFeeDeducted: calc.returnFeeDeducted,
        netItemAmount: calc.netItemAmount,
        updatedAt: order.updatedAt,
      };
    });

    const summary = computePayoutPeriodSummary(
      eligibleOrders.map((o) => computePayoutItemAmounts(o)),
      currentDebtBalance,
    );

    return {
      success: true,
      customer: {
        id: customer.id,
        fullName: customer.fullName,
        phone: customer.phone,
        email: customer.email,
      },
      hasActivePayout: activePayout !== null,
      activePayout: activePayout
        ? {
            id: activePayout.id,
            code: activePayout.code,
            status: activePayout.status,
            createdAt: activePayout.createdAt,
          }
        : null,
      currentDebtBalance,
      summary,
      orders: itemPreviews,
    };
  }

  // ─── POST /api/settlements/payouts ───────────────────────────────────────────

  /**
   * Creates a DRAFT COD payout for a Shop.
   * Does NOT execute bank transfer and does NOT write to shop_debt_ledgers yet
   * (ledger entries are appended strictly on terminal finalization).
   */
  async createPayout(dto: CreatePayoutDto, adminUser: JwtPayload) {
    if (dto.orderIds !== undefined && dto.orderIds.length === 0) {
      throw new BadRequestException('Danh sách orderIds không được rỗng.');
    }

    try {
      return await this.dataSource.transaction(async (manager) => {
        // 1. Canonical Lock Order #1: Lock Shop/Customer record (pessimistic_write)
        const customer = await manager.findOne(User, {
          where: { id: dto.customerId },
          lock: { mode: 'pessimistic_write' },
        });
        if (!customer) {
          throw new NotFoundException(
            `Không tìm thấy tài khoản Shop/Khách hàng với id=${dto.customerId}`,
          );
        }
        if (customer.role !== UserRole.CUSTOMER) {
          throw new BadRequestException(
            'Chỉ có thể tạo phiếu chi COD cho tài khoản khách hàng (CUSTOMER).',
          );
        }

        // 2. Enforce at most 1 open (DRAFT/CONFIRMED) payout per Shop (also enforced by uq_cod_payouts_active_customer)
        const existingActivePayout = await manager.findOne(CodPayout, {
          where: { activeCustomerId: customer.id },
          lock: { mode: 'pessimistic_write' },
        });
        if (existingActivePayout) {
          throw new ConflictException(
            `Shop đang có phiếu chi mở (${existingActivePayout.code} - ${existingActivePayout.status}). Vui lòng hoàn tất hoặc hủy phiếu cũ trước khi tạo phiếu mới.`,
          );
        }

        // 3. Canonical Lock Order #3: Lock candidate orders in deterministic ORDER BY id ASC
        let lockedOrders: Order[];
        if (dto.orderIds && dto.orderIds.length > 0) {
          const sortedIds = Array.from(new Set(dto.orderIds)).sort();
          lockedOrders = await manager.find(Order, {
            where: { id: In(sortedIds) },
            order: { id: 'ASC' },
            lock: { mode: 'pessimistic_write' },
          });

          if (lockedOrders.length !== sortedIds.length) {
            const foundIds = new Set(lockedOrders.map((o) => o.id));
            const missing = sortedIds.filter((id) => !foundIds.has(id));
            throw new NotFoundException(`Không tìm thấy đơn hàng: ${missing.join(', ')}`);
          }

          for (const order of lockedOrders) {
            if (order.customerId !== customer.id) {
              throw new BadRequestException(
                `Đơn hàng ${order.code} không thuộc Shop ${customer.fullName}.`,
              );
            }
            if (!this.isOrderEligibleForPayout(order)) {
              throw new ConflictException(
                `Đơn hàng ${order.code} chưa đủ điều kiện đưa vào phiếu chi (status=${order.status}, codSettlementStatus=${order.codSettlementStatus}).`,
              );
            }
          }
        } else {
          lockedOrders = await manager.find(Order, {
            where: [
              {
                customerId: customer.id,
                status: OrderStatus.DELIVERED,
                codSettlementStatus: CodSettlementStatus.RECONCILED_AT_HUB,
              },
              {
                customerId: customer.id,
                status: OrderStatus.RETURNED,
                codSettlementStatus: CodSettlementStatus.RETURN_FEE_PENDING,
              },
            ],
            order: { id: 'ASC' },
            lock: { mode: 'pessimistic_write' },
          });

          if (lockedOrders.length === 0) {
            throw new BadRequestException(
              'Shop hiện không có đơn hàng đủ điều kiện đối soát (RECONCILED_AT_HUB hoặc RETURN_FEE_PENDING).',
            );
          }
        }

        // 4. Double-check none of the orders already belong to an active/settled payout item
        const existingActiveItems = await manager.find(CodPayoutItem, {
          where: { activeOrderId: In(lockedOrders.map((o) => o.id)) },
        });
        if (existingActiveItems.length > 0) {
          throw new ConflictException(
            `Có ${existingActiveItems.length} đơn hàng đã thuộc phiếu chi khác đang hoạt động hoặc đã tất toán.`,
          );
        }

        // 5. Read live Shop debt balance INSIDE the locked customer transaction
        const previousDebt = await this.shopDebtLedgerService.getCurrentBalanceInTx(
          manager,
          customer.id,
        );

        // 6. Compute item snapshots and period totals per MASTER_PLAN_REVIEW.md Section 3.2
        const calculatedPairs = lockedOrders.map((order) => ({
          order,
          calc: computePayoutItemAmounts(order),
        }));
        const summary = computePayoutPeriodSummary(
          calculatedPairs.map((p) => p.calc),
          previousDebt,
        );

        const now = new Date();
        const payoutId = uuidv4();
        const payoutCode = generatePayoutCode();

        const payout = manager.create(CodPayout, {
          id: payoutId,
          code: payoutCode,
          customerId: customer.id,
          activeCustomerId: customer.id,
          status: CodPayoutStatus.DRAFT,
          totalOrders: summary.totalOrders,
          totalCodCollected: summary.totalCodCollected,
          totalShippingFee: summary.totalShippingFee,
          totalReturnFee: summary.totalReturnFee,
          grossPeriodNet: summary.grossPeriodNet,
          previousDebtBroughtForward: summary.previousDebtBroughtForward,
          debtDeductedAmount: summary.debtDeductedAmount,
          newDebtCarriedForward: summary.newDebtCarriedForward,
          netPayoutAmount: summary.netPayoutAmount,
          bankName: dto.bankName?.trim() || null,
          bankAccountNo: dto.bankAccountNo?.trim() || null,
          bankAccountHolder: dto.bankAccountHolder?.trim() || null,
          paymentReference: null,
          cancelledReason: null,
          createdBy: adminUser.sub,
          confirmedBy: null,
          confirmedAt: null,
          paidAt: null,
          createdAt: now,
          updatedAt: now,
        });

        await manager.insert(CodPayout, payout);

        const payoutItems = calculatedPairs.map(({ order, calc }) =>
          manager.create(CodPayoutItem, {
            id: uuidv4(),
            payoutId: payout.id,
            orderId: order.id,
            activeOrderId: order.id,
            orderStatusSnapshot: calc.orderStatusSnapshot,
            codAmountSnapshot: calc.codAmountSnapshot,
            settledShopCodAmount: calc.settledShopCodAmount,
            shippingFeeDeducted: calc.shippingFeeDeducted,
            returnFeeDeducted: calc.returnFeeDeducted,
            netItemAmount: calc.netItemAmount,
            createdAt: now,
          }),
        );
        await manager.insert(CodPayoutItem, payoutItems);

        // 7. Lock included orders into PAYOUT_PROCESSING
        for (const order of lockedOrders) {
          order.codSettlementStatus = CodSettlementStatus.PAYOUT_PROCESSING;
          order.updatedAt = now;
        }
        await manager.save(Order, lockedOrders);

        this.logger.log(
          `Created DRAFT payout ${payout.code} (${payout.id}) for shop ${customer.id}: ` +
            `orders=${summary.totalOrders}, grossNet=${summary.grossPeriodNet}, ` +
            `prevDebt=${summary.previousDebtBroughtForward}, netPayout=${summary.netPayoutAmount}`,
        );

        return {
          success: true,
          message: `Đã tạo phiếu chi COD ${payout.code} ở trạng thái DRAFT`,
          payout: this.serializePayoutEntity(payout),
          expectedTerminalStatus: summary.expectedTerminalStatus,
          items: payoutItems.map((it) => ({
            id: it.id,
            orderId: it.orderId,
            orderStatusSnapshot: it.orderStatusSnapshot,
            codAmountSnapshot: roundMoney(Number(it.codAmountSnapshot)),
            settledShopCodAmount: roundMoney(Number(it.settledShopCodAmount)),
            shippingFeeDeducted: roundMoney(Number(it.shippingFeeDeducted)),
            returnFeeDeducted: roundMoney(Number(it.returnFeeDeducted)),
            netItemAmount: roundMoney(Number(it.netItemAmount)),
          })),
        };
      });
    } catch (err) {
      if (isMysqlDuplicateEntryError(err)) {
        throw new ConflictException(
          'Xung đột đồng thời khi tạo phiếu chi: Shop đã có phiếu chi mở hoặc đơn hàng đã nằm trong phiếu chi khác.',
        );
      }
      throw err;
    }
  }

  // ─── PATCH /api/settlements/payouts/:id/confirm ──────────────────────────────

  async confirmPayout(payoutId: string, adminUser: JwtPayload) {
    return this.dataSource.transaction(async (manager) => {
      const { payout } = await this.lockPayoutAndOrdersInTx(manager, payoutId);

      if (payout.status !== CodPayoutStatus.DRAFT) {
        throw new ConflictException(
          `Chỉ có thể xác nhận phiếu chi đang ở trạng thái DRAFT (hiện tại: ${payout.status}).`,
        );
      }

      // Guard: ensure live Shop debt balance has not drifted since DRAFT creation
      const liveDebt = await this.shopDebtLedgerService.getCurrentBalanceInTx(
        manager,
        payout.customerId,
      );
      const snapshotDebt = roundMoney(Number(payout.previousDebtBroughtForward));
      if (liveDebt !== snapshotDebt) {
        throw new ConflictException(
          `Số dư công nợ Shop đã thay đổi (lúc lập phiếu: ${snapshotDebt.toLocaleString('vi-VN')} VNĐ, hiện tại: ${liveDebt.toLocaleString('vi-VN')} VNĐ). Vui lòng hủy phiếu này và lập phiếu mới.`,
        );
      }

      const now = new Date();
      payout.status = CodPayoutStatus.CONFIRMED;
      payout.confirmedBy = adminUser.sub;
      payout.confirmedAt = now;
      payout.updatedAt = now;

      await manager.save(CodPayout, payout);

      return {
        success: true,
        message: `Đã xác nhận phiếu chi ${payout.code} (CONFIRMED)`,
        payout: this.serializePayoutEntity(payout),
      };
    });
  }

  // ─── PATCH /api/settlements/payouts/:id/mark-paid ────────────────────────────

  /**
   * Finalizes a CONFIRMED payout with netPayoutAmount > 0 (actual bank transfer executed).
   * - Writes DEBT_DEDUCTED to shop_debt_ledgers via ShopDebtLedgerService if previousDebt > 0.
   * - Releases activeCustomerId = NULL and marks status = PAID.
   * - Updates all included orders to PAID_TO_SENDER.
   */
  async markPayoutPaid(payoutId: string, dto: MarkPayoutPaidDto, adminUser: JwtPayload) {
    const paymentReference = dto.paymentReference.trim();
    if (paymentReference.length < 3) {
      throw new BadRequestException('Mã giao dịch chuyển khoản (paymentReference) không hợp lệ.');
    }

    return this.dataSource.transaction(async (manager) => {
      const { payout, orders } = await this.lockPayoutAndOrdersInTx(manager, payoutId);

      if (TERMINAL_PAYOUT_STATUSES.has(payout.status)) {
        throw new ConflictException(
          `Phiếu chi ${payout.code} đã ở trạng thái kết thúc (${payout.status}), không thể tất toán lại.`,
        );
      }

      if (payout.status !== CodPayoutStatus.CONFIRMED) {
        throw new ConflictException(
          `Phiếu chi ${payout.code} phải ở trạng thái CONFIRMED trước khi đánh dấu đã thanh toán (hiện tại: ${payout.status}).`,
        );
      }

      const netPayout = roundMoney(Number(payout.netPayoutAmount));
      if (netPayout <= 0) {
        throw new BadRequestException(
          `Phiếu chi ${payout.code} có số tiền thực chuyển bằng 0 — vui lòng sử dụng finalize-offset thay vì mark-paid.`,
        );
      }

      // Guard: ensure all included orders are still locked in PAYOUT_PROCESSING
      const invalidOrder = orders.find(
        (o) => o.codSettlementStatus !== CodSettlementStatus.PAYOUT_PROCESSING,
      );
      if (invalidOrder) {
        throw new ConflictException(
          `Đơn hàng ${invalidOrder.code} không còn ở trạng thái PAYOUT_PROCESSING (hiện tại: ${invalidOrder.codSettlementStatus}).`,
        );
      }

      // Guard: re-verify live Shop debt balance matches payout snapshot before deducting
      const previousDebt = roundMoney(Number(payout.previousDebtBroughtForward));
      const liveDebt = await this.shopDebtLedgerService.getCurrentBalanceInTx(
        manager,
        payout.customerId,
      );
      if (liveDebt !== previousDebt) {
        throw new ConflictException(
          `Số dư công nợ Shop đã thay đổi (lúc lập phiếu: ${previousDebt.toLocaleString('vi-VN')} VNĐ, hiện tại: ${liveDebt.toLocaleString('vi-VN')} VNĐ). Vui lòng hủy phiếu này và lập phiếu mới.`,
        );
      }

      // 1. Append DEBT_DEDUCTED to Shop Debt Ledger ONLY if previousDebt > 0 (through ShopDebtLedgerService)
      let ledgerEntry: ShopDebtLedger | null = null;
      if (previousDebt > 0) {
        const ledgerRes = await this.shopDebtLedgerService.appendEntryInTx(manager, {
          customerId: payout.customerId,
          payoutId: payout.id,
          entryType: ShopDebtEntryType.DEBT_DEDUCTED,
          amount: previousDebt,
          referenceCode: payout.code,
          note:
            dto.note?.trim() ||
            `Khấu trừ toàn bộ công nợ cũ khi tất toán chuyển khoản phiếu chi ${payout.code} (Ref: ${paymentReference})`,
          createdBy: adminUser.sub,
        });
        ledgerEntry = ledgerRes.entry;
      }

      // 2. Finalize payout -> PAID (activeCustomerId = NULL)
      const now = new Date();
      payout.status = CodPayoutStatus.PAID;
      payout.activeCustomerId = null;
      payout.paymentReference = paymentReference;
      payout.paidAt = now;
      payout.updatedAt = now;
      await manager.save(CodPayout, payout);

      // 3. Transition all included orders -> PAID_TO_SENDER
      for (const order of orders) {
        order.codSettlementStatus = CodSettlementStatus.PAID_TO_SENDER;
        order.updatedAt = now;
      }
      if (orders.length > 0) {
        await manager.save(Order, orders);
      }

      const finalDebtBalance = await this.shopDebtLedgerService.getCurrentBalanceInTx(
        manager,
        payout.customerId,
      );

      this.logger.log(
        `Finalized PAID payout ${payout.code} (${payout.id}): netPayout=${netPayout}, ` +
          `debtDeducted=${previousDebt}, finalShopDebt=${finalDebtBalance}, ref=${paymentReference}`,
      );

      return {
        success: true,
        message: `Đã hoàn tất thanh toán phiếu chi ${payout.code} (PAID)`,
        payout: this.serializePayoutEntity(payout),
        finalShopDebtBalance: finalDebtBalance,
        ledgerEntry: ledgerEntry
          ? {
              id: ledgerEntry.id,
              entryType: ledgerEntry.entryType,
              amount: roundMoney(Number(ledgerEntry.amount)),
              balanceAfter: roundMoney(Number(ledgerEntry.balanceAfter)),
              referenceCode: ledgerEntry.referenceCode,
            }
          : null,
      };
    });
  }

  // ─── PATCH /api/settlements/payouts/:id/finalize-offset ──────────────────────

  /**
   * Finalizes a CONFIRMED payout with netPayoutAmount === 0 (zero cash transfer — settled by debt offset or debt carry-forward).
   * Strictly implements MASTER_PLAN_REVIEW.md Section 3.2:
   * - rawBalance === 0 -> SETTLED_DEBT_OFFSET (+ DEBT_DEDUCTED if prevDebt > 0)
   * - rawBalance < 0   -> DEBT_CARRIED_FORWARD (+ DEBT_ACCRUED if grossPeriodNet < 0, or DEBT_DEDUCTED if grossPeriodNet > 0)
   * - All included orders -> SETTLED_BY_OFFSET (NEVER mislabeled PAID_TO_SENDER).
   */
  async finalizeOffsetPayout(
    payoutId: string,
    dto: FinalizeOffsetPayoutDto,
    adminUser: JwtPayload,
  ) {
    return this.dataSource.transaction(async (manager) => {
      const { payout, orders } = await this.lockPayoutAndOrdersInTx(manager, payoutId);

      if (TERMINAL_PAYOUT_STATUSES.has(payout.status)) {
        throw new ConflictException(
          `Phiếu chi ${payout.code} đã ở trạng thái kết thúc (${payout.status}), không thể tất toán lại.`,
        );
      }

      if (payout.status !== CodPayoutStatus.CONFIRMED) {
        throw new ConflictException(
          `Phiếu chi ${payout.code} phải ở trạng thái CONFIRMED trước khi tất toán cấn trừ (hiện tại: ${payout.status}).`,
        );
      }

      const netPayout = roundMoney(Number(payout.netPayoutAmount));
      if (netPayout > 0) {
        throw new BadRequestException(
          `Phiếu chi ${payout.code} có số tiền thực chuyển ${netPayout.toLocaleString('vi-VN')} VNĐ (> 0) — vui lòng sử dụng mark-paid kèm paymentReference.`,
        );
      }

      const invalidOrder = orders.find(
        (o) => o.codSettlementStatus !== CodSettlementStatus.PAYOUT_PROCESSING,
      );
      if (invalidOrder) {
        throw new ConflictException(
          `Đơn hàng ${invalidOrder.code} không còn ở trạng thái PAYOUT_PROCESSING (hiện tại: ${invalidOrder.codSettlementStatus}).`,
        );
      }

      const previousDebt = roundMoney(Number(payout.previousDebtBroughtForward));
      const liveDebt = await this.shopDebtLedgerService.getCurrentBalanceInTx(
        manager,
        payout.customerId,
      );
      if (liveDebt !== previousDebt) {
        throw new ConflictException(
          `Số dư công nợ Shop đã thay đổi (lúc lập phiếu: ${previousDebt.toLocaleString('vi-VN')} VNĐ, hiện tại: ${liveDebt.toLocaleString('vi-VN')} VNĐ). Vui lòng hủy phiếu này và lập phiếu mới.`,
        );
      }

      const grossPeriodNet = roundMoney(Number(payout.grossPeriodNet));
      const rawBalance = roundMoney(grossPeriodNet - previousDebt);
      const terminalStatus =
        rawBalance === 0
          ? CodPayoutStatus.SETTLED_DEBT_OFFSET
          : CodPayoutStatus.DEBT_CARRIED_FORWARD;

      // Append exact ledger entry per MASTER_PLAN_REVIEW.md Section 3.2
      let ledgerEntry: ShopDebtLedger | null = null;
      if (rawBalance === 0) {
        if (previousDebt > 0) {
          const ledgerRes = await this.shopDebtLedgerService.appendEntryInTx(manager, {
            customerId: payout.customerId,
            payoutId: payout.id,
            entryType: ShopDebtEntryType.DEBT_DEDUCTED,
            amount: previousDebt,
            referenceCode: payout.code,
            note:
              dto.note?.trim() ||
              `Cấn trừ hết công nợ cũ trên phiếu đối soát ${payout.code} (SETTLED_DEBT_OFFSET)`,
            createdBy: adminUser.sub,
          });
          ledgerEntry = ledgerRes.entry;
        }
      } else if (grossPeriodNet < 0) {
        const ledgerRes = await this.shopDebtLedgerService.appendEntryInTx(manager, {
          customerId: payout.customerId,
          payoutId: payout.id,
          entryType: ShopDebtEntryType.DEBT_ACCRUED,
          amount: roundMoney(Math.abs(grossPeriodNet)),
          referenceCode: payout.code,
          note:
            dto.note?.trim() ||
            `Ghi nhận công nợ phát sinh kỳ đối soát ${payout.code} (DEBT_CARRIED_FORWARD)`,
          createdBy: adminUser.sub,
        });
        ledgerEntry = ledgerRes.entry;
      } else if (grossPeriodNet > 0) {
        const ledgerRes = await this.shopDebtLedgerService.appendEntryInTx(manager, {
          customerId: payout.customerId,
          payoutId: payout.id,
          entryType: ShopDebtEntryType.DEBT_DEDUCTED,
          amount: grossPeriodNet,
          referenceCode: payout.code,
          note:
            dto.note?.trim() ||
            `Khấu trừ một phần công nợ cũ bằng số dương kỳ đối soát ${payout.code} (DEBT_CARRIED_FORWARD)`,
          createdBy: adminUser.sub,
        });
        ledgerEntry = ledgerRes.entry;
      }

      const now = new Date();
      payout.status = terminalStatus;
      payout.activeCustomerId = null;
      payout.paidAt = now;
      payout.updatedAt = now;
      await manager.save(CodPayout, payout);

      for (const order of orders) {
        order.codSettlementStatus = CodSettlementStatus.SETTLED_BY_OFFSET;
        order.updatedAt = now;
      }
      if (orders.length > 0) {
        await manager.save(Order, orders);
      }

      const finalDebtBalance = await this.shopDebtLedgerService.getCurrentBalanceInTx(
        manager,
        payout.customerId,
      );

      this.logger.log(
        `Finalized ${terminalStatus} payout ${payout.code} (${payout.id}): ` +
          `grossNet=${grossPeriodNet}, prevDebt=${previousDebt}, finalShopDebt=${finalDebtBalance}`,
      );

      return {
        success: true,
        message: `Đã tất toán cấn trừ công nợ cho phiếu chi ${payout.code} (${terminalStatus})`,
        payout: this.serializePayoutEntity(payout),
        finalShopDebtBalance: finalDebtBalance,
        ledgerEntry: ledgerEntry
          ? {
              id: ledgerEntry.id,
              entryType: ledgerEntry.entryType,
              amount: roundMoney(Number(ledgerEntry.amount)),
              balanceAfter: roundMoney(Number(ledgerEntry.balanceAfter)),
              referenceCode: ledgerEntry.referenceCode,
            }
          : null,
      };
    });
  }

  // ─── PATCH /api/settlements/payouts/:id/cancel ───────────────────────────────

  /**
   * Cancels a DRAFT or CONFIRMED payout while preserving 100% audit history.
   * - Never deletes cod_payouts or cod_payout_items.
   * - Releases active_customer_id = NULL and cod_payout_items.active_order_id = NULL.
   * - Restores orders to RECONCILED_AT_HUB (DELIVERED) or RETURN_FEE_PENDING (RETURNED).
   * - Zero mutations to shop_debt_ledgers.
   */
  async cancelPayout(payoutId: string, dto: CancelPayoutDto, adminUser: JwtPayload) {
    const reason = dto.reason.trim();
    if (reason.length < 5) {
      throw new BadRequestException('Lý do hủy phiếu chi phải có ít nhất 5 ký tự.');
    }

    return this.dataSource.transaction(async (manager) => {
      const { payout, items, orders } = await this.lockPayoutAndOrdersInTx(manager, payoutId);

      if (TERMINAL_PAYOUT_STATUSES.has(payout.status)) {
        throw new ConflictException(
          `Không thể hủy phiếu chi ${payout.code} vì đã ở trạng thái kết thúc (${payout.status}).`,
        );
      }

      const now = new Date();
      payout.status = CodPayoutStatus.CANCELLED;
      payout.activeCustomerId = null;
      payout.cancelledReason = `${reason} (Hủy bởi Admin ${adminUser.sub})`;
      payout.updatedAt = now;
      await manager.save(CodPayout, payout);

      // Release unique active_order_id lock while preserving immutable item history
      if (items.length > 0) {
        await manager.update(CodPayoutItem, { payoutId: payout.id }, { activeOrderId: null });
      }

      // Restore orders to their exact pre-payout settlement status
      for (const order of orders) {
        if (order.status === OrderStatus.RETURNED) {
          order.codSettlementStatus = CodSettlementStatus.RETURN_FEE_PENDING;
        } else {
          order.codSettlementStatus = CodSettlementStatus.RECONCILED_AT_HUB;
        }
        order.updatedAt = now;
      }
      if (orders.length > 0) {
        await manager.save(Order, orders);
      }

      this.logger.log(
        `Cancelled payout ${payout.code} (${payout.id}) by admin ${adminUser.sub}: restored ${orders.length} order(s)`,
      );

      return {
        success: true,
        message: `Đã hủy phiếu chi ${payout.code} và khôi phục ${orders.length} đơn hàng về hàng đợi đối soát`,
        payout: this.serializePayoutEntity(payout),
        restoredOrderIds: orders.map((o) => o.id),
      };
    });
  }

  // ─── GET /api/settlements/payouts & GET /api/settlements/shops/:customerId/payouts

  async listPayouts(query: QueryPayoutsDto, forcedCustomerId?: string, actor?: JwtPayload) {
    if (forcedCustomerId && actor?.role === UserRole.CUSTOMER && actor.sub !== forcedCustomerId) {
      throw new ForbiddenException(
        'Bạn chỉ được phép xem lịch sử đối soát của chính tài khoản mình.',
      );
    }

    const page = query.page ?? 1;
    const limit = query.limit ?? 20;
    const offset = (page - 1) * limit;

    const whereClauses: string[] = [];
    const params: unknown[] = [];

    const effectiveCustomerId = forcedCustomerId ?? query.customerId?.trim();
    if (effectiveCustomerId) {
      whereClauses.push('p.customer_id = ?');
      params.push(effectiveCustomerId);
    }

    if (query.status) {
      whereClauses.push('p.status = ?');
      params.push(query.status);
    }

    if (query.search?.trim()) {
      const pattern = `%${query.search.trim()}%`;
      whereClauses.push(
        '(p.code LIKE ? OR p.payment_reference LIKE ? OR c.full_name LIKE ? OR c.phone LIKE ?)',
      );
      params.push(pattern, pattern, pattern, pattern);
    }

    const whereSql = whereClauses.length > 0 ? `WHERE ${whereClauses.join(' AND ')}` : '';

    const [countRows, rows] = await Promise.all([
      this.dataSource.query<CountRow[]>(
        `SELECT COUNT(*) AS cnt
         FROM cod_payouts p
         LEFT JOIN users c ON c.id = p.customer_id
         ${whereSql}`,
        params,
      ),
      this.dataSource.query<PayoutListRow[]>(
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
         ${whereSql}
         ORDER BY p.created_at DESC, p.id DESC
         LIMIT ? OFFSET ?`,
        [...params, limit, offset],
      ),
    ]);

    const total = Number(countRows?.[0]?.cnt || 0);
    const totalPages = Math.max(1, Math.ceil(total / limit));

    return {
      success: true,
      items: (Array.isArray(rows) ? rows : []).map((r) => this.serializePayoutListRow(r)),
      total,
      page,
      limit,
      totalPages,
    };
  }

  // ─── GET /api/settlements/payouts/:id ────────────────────────────────────────

  async getPayoutDetail(payoutId: string, actor: JwtPayload) {
    const payoutRows = await this.dataSource.query<PayoutListRow[]>(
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
       WHERE p.id = ?
       LIMIT 1`,
      [payoutId],
    );

    const row = payoutRows?.[0];
    if (!row) {
      throw new NotFoundException(`Không tìm thấy phiếu chi COD với id=${payoutId}`);
    }

    if (actor.role === UserRole.CUSTOMER && row.customer_id !== actor.sub) {
      throw new ForbiddenException('Bạn không có quyền xem chi tiết phiếu chi của Shop khác.');
    }

    const [itemRows, ledgerRows] = await Promise.all([
      this.dataSource.query<PayoutItemDetailRow[]>(
        `SELECT
           i.*,
           o.code AS order_code,
           o.receiver_name,
           o.fee_payer
         FROM cod_payout_items i
         LEFT JOIN orders o ON o.id = i.order_id
         WHERE i.payout_id = ?
         ORDER BY i.created_at ASC, i.order_id ASC`,
        [payoutId],
      ),
      this.dataSource.getRepository(ShopDebtLedger).find({
        where: { payoutId },
        order: { createdAt: 'ASC', id: 'ASC' },
      }),
    ]);

    return {
      success: true,
      payout: this.serializePayoutListRow(row),
      items: (Array.isArray(itemRows) ? itemRows : []).map((it) => ({
        id: it.id,
        payoutId: it.payout_id,
        orderId: it.order_id,
        orderCode: it.order_code,
        receiverName: it.receiver_name,
        feePayer: it.fee_payer,
        activeOrderId: it.active_order_id,
        orderStatusSnapshot: it.order_status_snapshot,
        codAmountSnapshot: roundMoney(Number(it.cod_amount_snapshot)),
        settledShopCodAmount: roundMoney(Number(it.settled_shop_cod_amount)),
        shippingFeeDeducted: roundMoney(Number(it.shipping_fee_deducted)),
        returnFeeDeducted: roundMoney(Number(it.return_fee_deducted)),
        netItemAmount: roundMoney(Number(it.net_item_amount)),
        createdAt: it.created_at,
      })),
      ledgerEntries: ledgerRows.map((l) => ({
        id: l.id,
        entryType: l.entryType,
        amount: roundMoney(Number(l.amount)),
        balanceAfter: roundMoney(Number(l.balanceAfter)),
        referenceCode: l.referenceCode,
        note: l.note,
        createdBy: l.createdBy,
        createdAt: l.createdAt,
      })),
    };
  }
}
