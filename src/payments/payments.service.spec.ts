import { ForbiddenException, UnauthorizedException } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { Repository } from 'typeorm';
import { PaymentsService } from './payments.service';
import { BankTransaction, BankTransactionStatus } from '../entities/bank-transaction.entity';
import { CodPayout, CodPayoutStatus } from '../entities/cod-payout.entity';
import { UserRole } from '../entities/user.entity';
import type { CodPayoutsService } from '../settlements/cod-payouts.service';

describe('PaymentsService (Phase 4 SePay + Idempotency + Simulator Guard)', () => {
  let service: PaymentsService;
  let bankTxRepo: jest.Mocked<
    Pick<Repository<BankTransaction>, 'findOne' | 'create' | 'save' | 'createQueryBuilder'>
  >;
  let payoutRepo: jest.Mocked<Pick<Repository<CodPayout>, 'findOne' | 'createQueryBuilder'>>;
  let codPayoutsService: jest.Mocked<Pick<CodPayoutsService, 'markPayoutPaid'>>;
  let envValues: Record<string, string>;

  const confirmedPayout = {
    id: 'payout-1',
    code: 'PO-20261222-001',
    status: CodPayoutStatus.CONFIRMED,
    netPayoutAmount: 500000,
    bankName: 'MBBank',
    bankAccountNo: '0901234567',
    bankAccountHolder: 'SHOP DEMO',
  };

  beforeEach(() => {
    envValues = {
      NODE_ENV: 'development',
      SEPAY_WEBHOOK_SECRET: 'test-sepay-secret',
      ENABLE_BANK_SIMULATOR: 'false',
    };

    const configService = {
      get: jest.fn((key: string) => envValues[key]),
    } as unknown as ConfigService;

    bankTxRepo = {
      findOne: jest.fn().mockResolvedValue(null),
      create: jest.fn((data) => data as BankTransaction),
      save: jest.fn((data) => Promise.resolve(data as BankTransaction)),
      createQueryBuilder: jest.fn(),
    };

    const payoutQb = {
      where: jest.fn().mockReturnThis(),
      getMany: jest.fn().mockResolvedValue([confirmedPayout]),
    };

    payoutRepo = {
      findOne: jest.fn().mockResolvedValue(confirmedPayout),
      createQueryBuilder: jest.fn(() => payoutQb as never),
    };

    codPayoutsService = {
      markPayoutPaid: jest.fn().mockResolvedValue({ success: true }),
    };

    service = new PaymentsService(
      configService,
      bankTxRepo as unknown as Repository<BankTransaction>,
      payoutRepo as unknown as Repository<CodPayout>,
      codPayoutsService as unknown as CodPayoutsService,
    );
  });

  it('rejects SePay webhook with invalid API key', async () => {
    await expect(
      service.handleSePayWebhook({
        dto: { content: 'SEPAYOUT PO20261222001', transferType: 'out', transferAmount: 500000 },
        authorizationHeader: 'Apikey wrong-secret',
        rawBodyString: '{}',
      }),
    ).rejects.toThrow(UnauthorizedException);
    expect(codPayoutsService.markPayoutPaid).not.toHaveBeenCalled();
  });

  it('matches valid SePay webhook and marks payout PAID via CodPayoutsService', async () => {
    const res = await service.handleSePayWebhook({
      dto: {
        id: 'TX-100',
        referenceCode: 'REF-100',
        content: 'SEPAYOUT PO20261222001',
        transferType: 'out',
        transferAmount: 500000,
      },
      authorizationHeader: 'Apikey test-sepay-secret',
      rawBodyString: '{}',
    });

    expect(res.status).toBe(BankTransactionStatus.MATCHED);
    expect(codPayoutsService.markPayoutPaid).toHaveBeenCalledTimes(1);
    expect(codPayoutsService.markPayoutPaid).toHaveBeenCalledWith(
      'payout-1',
      expect.objectContaining({ paymentReference: 'REF-100' }),
      expect.objectContaining({ role: UserRole.ADMIN }),
    );
  });

  it('ignores duplicate externalTxId idempotently', async () => {
    bankTxRepo.findOne.mockResolvedValueOnce({
      id: 'existing-tx',
      status: BankTransactionStatus.MATCHED,
    } as BankTransaction);

    const res = await service.handleSePayWebhook({
      dto: {
        referenceCode: 'REF-DUP',
        content: 'SEPAYOUT PO20261222001',
        transferType: 'out',
        transferAmount: 500000,
      },
      authorizationHeader: 'Apikey test-sepay-secret',
      rawBodyString: '{}',
    });

    expect(res.status).toBe(BankTransactionStatus.DUPLICATE);
    expect(codPayoutsService.markPayoutPaid).not.toHaveBeenCalled();
  });

  it('records AMOUNT_MISMATCH and refuses auto-confirm when amount differs', async () => {
    const res = await service.handleSePayWebhook({
      dto: {
        referenceCode: 'REF-BAD-AMT',
        content: 'SEPAYOUT PO20261222001',
        transferType: 'out',
        transferAmount: 450000,
      },
      authorizationHeader: 'Apikey test-sepay-secret',
      rawBodyString: '{}',
    });

    expect(res.status).toBe(BankTransactionStatus.AMOUNT_MISMATCH);
    expect(codPayoutsService.markPayoutPaid).not.toHaveBeenCalled();
  });

  it('hard-blocks Mock Simulator in production or when disabled', async () => {
    const admin = { sub: 'admin-1', email: null, role: UserRole.ADMIN };

    await expect(service.simulatePayoutTransfer({ payoutId: 'payout-1' }, admin)).rejects.toThrow(
      ForbiddenException,
    );

    envValues.NODE_ENV = 'production';
    envValues.ENABLE_BANK_SIMULATOR = 'true';
    await expect(service.simulatePayoutTransfer({ payoutId: 'payout-1' }, admin)).rejects.toThrow(
      ForbiddenException,
    );
  });
});
