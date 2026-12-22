import {
  ForbiddenException,
  Inject,
  Injectable,
  Logger,
  NotFoundException,
  Optional,
  UnauthorizedException,
} from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { InjectRepository } from '@nestjs/typeorm';
import { CACHE_MANAGER } from '@nestjs/cache-manager';
import type { Cache } from 'cache-manager';
import { Repository } from 'typeorm';
import { v4 as uuidv4 } from 'uuid';
import {
  BankTransaction,
  BankTransactionDirection,
  BankTransactionProvider,
  BankTransactionStatus,
} from '../entities/bank-transaction.entity';
import { CodPayout, CodPayoutStatus } from '../entities/cod-payout.entity';
import { UserRole } from '../entities/user.entity';
import type { JwtPayload } from '../auth/interfaces/jwt-payload.interface';
import { CodPayoutsService } from '../settlements/cod-payouts.service';
import { TrackingGateway } from '../tracking/tracking.gateway';
import { SePayWebhookDto, SimulateBankTransferDto } from './dto/sepay-webhook.dto';
import {
  buildPayoutTransferContent,
  buildVietQrUrl,
  parsePayoutCodeFromContent,
  verifyWebhookSecret,
} from './payments.util';

@Injectable()
export class PaymentsService {
  private readonly logger = new Logger(PaymentsService.name);

  constructor(
    private readonly configService: ConfigService,
    @InjectRepository(BankTransaction)
    private readonly bankTxRepo: Repository<BankTransaction>,
    @InjectRepository(CodPayout)
    private readonly payoutRepo: Repository<CodPayout>,
    private readonly codPayoutsService: CodPayoutsService,
    @Optional()
    private readonly trackingGateway?: TrackingGateway,
    @Optional()
    @Inject(CACHE_MANAGER)
    private readonly cacheManager?: Cache,
  ) {}

  private isSimulatorAllowed(): boolean {
    const nodeEnv = (this.configService.get<string>('NODE_ENV') ?? 'development').toLowerCase();
    const enabled = (
      this.configService.get<string>('ENABLE_BANK_SIMULATOR') ?? 'false'
    ).toLowerCase();
    return nodeEnv !== 'production' && (enabled === 'true' || enabled === '1');
  }

  /** Returns VietQR payment details for a CONFIRMED COD payout. */
  async getPayoutVietQr(payoutId: string) {
    const payout = await this.payoutRepo.findOne({ where: { id: payoutId } });
    if (!payout) {
      throw new NotFoundException(`Không tìm thấy phiếu chi COD với id=${payoutId}`);
    }

    const amount = Math.round(Number(payout.netPayoutAmount) || 0);
    const transferContent = buildPayoutTransferContent(payout.code);
    const qrImageUrl = buildVietQrUrl({
      bankName: payout.bankName,
      bankAccountNo: payout.bankAccountNo,
      bankAccountHolder: payout.bankAccountHolder,
      amount,
      transferContent,
    });

    return {
      payoutId: payout.id,
      payoutCode: payout.code,
      status: payout.status,
      amount,
      bankName: payout.bankName,
      bankAccountNo: payout.bankAccountNo,
      bankAccountHolder: payout.bankAccountHolder,
      transferContent,
      qrImageUrl,
      simulatorEnabled: this.isSimulatorAllowed(),
    };
  }

  /**
   * Lists recorded webhook bank transactions for ADMIN audit/reconciliation.
   */
  async listBankTransactions(status?: BankTransactionStatus, limit = 50) {
    const safeLimit = Math.min(200, Math.max(1, Number(limit) || 50));
    const qb = this.bankTxRepo
      .createQueryBuilder('tx')
      .orderBy('tx.createdAt', 'DESC')
      .take(safeLimit);

    if (status) {
      qb.where('tx.status = :status', { status });
    }
    const items = await qb.getMany();
    return {
      data: items.map((t) => ({
        ...t,
        amount: Number(t.amount),
      })),
      simulatorEnabled: this.isSimulatorAllowed(),
    };
  }

  /**
   * Processes an authenticated SePay webhook with strict idempotency, amount verification,
   * audit logging, and reuse of CodPayoutsService.markPayoutPaid().
   */
  async handleSePayWebhook(params: {
    dto: SePayWebhookDto;
    authorizationHeader?: string;
    signatureHeader?: string;
    rawBodyString: string;
  }) {
    const secret = this.configService.get<string>('SEPAY_WEBHOOK_SECRET');
    const valid = verifyWebhookSecret({
      secret,
      authorizationHeader: params.authorizationHeader,
      signatureHeader: params.signatureHeader,
      rawBodyString: params.rawBodyString,
    });
    if (!valid) {
      this.logger.warn('Rejected SePay webhook: invalid API key / HMAC signature');
      throw new UnauthorizedException('Chữ ký hoặc API Key Webhook SePay không hợp lệ');
    }

    return this.reconcileTransaction(params.dto, BankTransactionProvider.SEPAY);
  }

  /**
   * Demo-only bank transfer simulator strictly disabled in production.
   * Never has permission to confirm real production payments.
   */
  async simulatePayoutTransfer(dto: SimulateBankTransferDto, adminUser: JwtPayload) {
    if (!this.isSimulatorAllowed()) {
      throw new ForbiddenException(
        'Bank Mock Simulator chỉ được phép bật ở môi trường development/demo (NODE_ENV != production và ENABLE_BANK_SIMULATOR=true).',
      );
    }

    const payout = await this.payoutRepo.findOne({ where: { id: dto.payoutId } });
    if (!payout) {
      throw new NotFoundException(`Không tìm thấy phiếu chi COD với id=${dto.payoutId}`);
    }

    const amount =
      dto.amountOverride !== undefined
        ? Math.round(dto.amountOverride)
        : Math.round(Number(payout.netPayoutAmount) || 0);

    const mockDto: SePayWebhookDto = {
      id: `MOCK-${Date.now()}-${Math.floor(Math.random() * 10000)}`,
      gateway: payout.bankName ?? 'MOCK_BANK',
      transactionDate: new Date().toISOString(),
      accountNumber: payout.bankAccountNo ?? '0000000000',
      content: buildPayoutTransferContent(payout.code),
      transferType: 'out',
      transferAmount: amount,
      referenceCode: `MOCKREF-${Date.now()}`,
      description: `Simulated transfer by ${adminUser.sub}`,
    };

    return this.reconcileTransaction(mockDto, BankTransactionProvider.MOCK, adminUser);
  }

  /**
   * Shared idempotent reconciliation engine used by both real SePay webhook and gated simulator.
   */
  async reconcileTransaction(
    dto: SePayWebhookDto,
    provider: BankTransactionProvider,
    actor?: JwtPayload,
  ) {
    const externalTxId = String(dto.referenceCode ?? dto.id ?? '').trim();
    if (!externalTxId) {
      return {
        ok: false,
        status: BankTransactionStatus.FAILED,
        message: 'Thiếu mã giao dịch (id/referenceCode)',
      };
    }

    // 1. Idempotency check (UNIQUE external_tx_id)
    const existing = await this.bankTxRepo.findOne({ where: { externalTxId } });
    if (existing) {
      this.logger.log(`Duplicate bank webhook ignored (idempotent): ${externalTxId}`);
      return {
        ok: true,
        duplicate: true,
        status: BankTransactionStatus.DUPLICATE,
        transactionId: existing.id,
        previousStatus: existing.status,
      };
    }

    const direction =
      String(dto.transferType).toUpperCase() === 'OUT'
        ? BankTransactionDirection.OUT
        : BankTransactionDirection.IN;
    const amount = Number(dto.transferAmount) || 0;
    const transferContent = String(dto.content ?? '').trim();

    const parsedDate = dto.transactionDate ? new Date(dto.transactionDate) : new Date();
    const transactionAt = Number.isNaN(parsedDate.getTime()) ? new Date() : parsedDate;

    const txRecord = this.bankTxRepo.create({
      id: uuidv4(),
      provider,
      externalTxId,
      direction,
      amount,
      transferContent,
      accountNo: dto.accountNumber ?? null,
      gateway: dto.gateway ?? null,
      transactionAt,
      rawPayload: dto as unknown as Record<string, unknown>,
      matchedType: null,
      matchedId: null,
      status: BankTransactionStatus.RECEIVED,
      errorNote: null,
    });

    await this.bankTxRepo.save(txRecord);

    // 2. Match outgoing COD Payout transfer (`SEPAYOUT <code>`)
    const normalizedCode = parsePayoutCodeFromContent(transferContent);
    if (!normalizedCode) {
      txRecord.status = BankTransactionStatus.UNMATCHED;
      txRecord.errorNote =
        'Không tìm thấy mã đối soát hợp lệ (SEPAYOUT <code>) trong nội dung chuyển khoản.';
      await this.bankTxRepo.save(txRecord);
      return {
        ok: true,
        status: txRecord.status,
        transactionId: txRecord.id,
        reason: txRecord.errorNote,
      };
    }

    // Match payout ignoring dashes/spaces for robustness
    const candidatePayouts = await this.payoutRepo
      .createQueryBuilder('p')
      .where("REPLACE(REPLACE(UPPER(p.code), '-', ''), ' ', '') = :code", {
        code: normalizedCode,
      })
      .getMany();

    const payout = candidatePayouts[0];
    if (!payout) {
      txRecord.status = BankTransactionStatus.UNMATCHED;
      txRecord.errorNote = `Không tìm thấy phiếu chi COD khớp với mã ${normalizedCode}.`;
      await this.bankTxRepo.save(txRecord);
      return {
        ok: true,
        status: txRecord.status,
        transactionId: txRecord.id,
        reason: txRecord.errorNote,
      };
    }

    txRecord.matchedType = 'COD_PAYOUT';
    txRecord.matchedId = payout.id;

    // Never auto-confirm if status is not CONFIRMED
    if (payout.status !== CodPayoutStatus.CONFIRMED) {
      txRecord.status = BankTransactionStatus.UNMATCHED;
      txRecord.errorNote = `Phiếu chi ${payout.code} đang ở trạng thái ${payout.status}, chỉ tự động xác nhận khi CONFIRMED.`;
      await this.bankTxRepo.save(txRecord);
      return {
        ok: true,
        status: txRecord.status,
        transactionId: txRecord.id,
        reason: txRecord.errorNote,
      };
    }

    // Exact amount check (tolerance < 1 VND)
    const expectedAmount = Number(payout.netPayoutAmount) || 0;
    if (Math.abs(amount - expectedAmount) >= 1) {
      txRecord.status = BankTransactionStatus.AMOUNT_MISMATCH;
      txRecord.errorNote = `Sai lệch số tiền: nhận ${amount.toLocaleString('vi-VN')} VNĐ nhưng phiếu chi ${payout.code} yêu cầu ${expectedAmount.toLocaleString('vi-VN')} VNĐ.`;
      await this.bankTxRepo.save(txRecord);
      return {
        ok: true,
        status: txRecord.status,
        transactionId: txRecord.id,
        reason: txRecord.errorNote,
      };
    }

    // 3. Reconcile atomically via single-source-of-truth CodPayoutsService.markPayoutPaid()
    const systemActor: JwtPayload = actor ?? {
      sub: 'system-sepay-webhook',
      email: null,
      role: UserRole.ADMIN,
      type: 'access',
    };

    try {
      await this.codPayoutsService.markPayoutPaid(
        payout.id,
        {
          paymentReference: externalTxId,
          note: `Tự động xác nhận qua ${provider} webhook (GD: ${externalTxId})`,
        },
        systemActor,
      );

      txRecord.status = BankTransactionStatus.MATCHED;
      txRecord.errorNote = null;
      await this.bankTxRepo.save(txRecord);

      if (this.cacheManager) {
        await this.cacheManager.del('dashboard_stats').catch(() => undefined);
      }

      if (this.trackingGateway?.server) {
        this.trackingGateway.server.emit('payout:updated', {
          payoutId: payout.id,
          code: payout.code,
          status: CodPayoutStatus.PAID,
          paymentReference: externalTxId,
          provider,
        });
      }

      return {
        ok: true,
        status: BankTransactionStatus.MATCHED,
        transactionId: txRecord.id,
        payoutId: payout.id,
        payoutCode: payout.code,
        payoutStatus: CodPayoutStatus.PAID,
      };
    } catch (err: unknown) {
      const msg = err instanceof Error ? err.message : String(err);
      txRecord.status = BankTransactionStatus.FAILED;
      txRecord.errorNote = `Lỗi cập nhật phiếu chi ${payout.code}: ${msg}`;
      await this.bankTxRepo.save(txRecord);
      this.logger.error(`Auto-reconcile failed for payout=${payout.code}: ${msg}`);
      return {
        ok: false,
        status: txRecord.status,
        transactionId: txRecord.id,
        reason: txRecord.errorNote,
      };
    }
  }
}
