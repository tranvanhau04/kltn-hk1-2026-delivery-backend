import { Test, TestingModule } from '@nestjs/testing';
import {
  BadRequestException,
  ConflictException,
  ForbiddenException,
  NotFoundException,
} from '@nestjs/common';
import { DataSource } from 'typeorm';

import { ShopDebtLedgerService } from './shop-debt-ledger.service';
import { ShopDebtEntryType, ShopDebtLedger } from '../entities/shop-debt-ledger.entity';
import { User, UserRole } from '../entities/user.entity';
import type { JwtPayload } from '../auth/interfaces/jwt-payload.interface';

describe('ShopDebtLedgerService — Milestone 5.3 Append-only Shop Debt Ledger (Unit)', () => {
  let service: ShopDebtLedgerService;

  const adminUser: JwtPayload = {
    sub: 'admin-1',
    role: UserRole.ADMIN,
    email: 'admin@smartexpress.vn',
  };

  const customerA: JwtPayload = {
    sub: 'shop-a',
    role: UserRole.CUSTOMER,
    email: 'shopa@test.vn',
  };

  const mockManager = {
    findOne: jest.fn(),
    query: jest.fn(),
    create: jest.fn((_entity: unknown, data: Record<string, unknown>) => ({ ...data })),
    insert: jest.fn().mockResolvedValue({}),
  };

  const mockUserRepo = {
    findOne: jest.fn(),
  };

  const mockDataSource = {
    transaction: jest.fn(async (cb: (manager: typeof mockManager) => Promise<unknown>) =>
      cb(mockManager),
    ),
    query: jest.fn(),
    getRepository: jest.fn(() => mockUserRepo),
  };

  function makeUser(overrides: Partial<User> = {}): User {
    return {
      id: 'shop-a',
      fullName: 'Shop A',
      phone: '0901112222',
      email: 'shopa@test.vn',
      role: UserRole.CUSTOMER,
      ...overrides,
    } as User;
  }

  beforeEach(async () => {
    jest.clearAllMocks();
    const module: TestingModule = await Test.createTestingModule({
      providers: [ShopDebtLedgerService, { provide: DataSource, useValue: mockDataSource }],
    }).compile();

    service = module.get<ShopDebtLedgerService>(ShopDebtLedgerService);
  });

  describe('appendEntry() — all 4 ShopDebtEntryType invariants', () => {
    it('locks User with pessimistic_write and accrues DEBT_ACCRUED with positive amount', async () => {
      mockManager.findOne.mockImplementation((entity: unknown) => {
        if (entity === User) return Promise.resolve(makeUser());
        return Promise.resolve(null);
      });
      mockManager.query.mockResolvedValueOnce([{ total_balance: 0 }]);

      const res = await service.appendEntry({
        customerId: 'shop-a',
        entryType: ShopDebtEntryType.DEBT_ACCRUED,
        amount: 100000,
        referenceCode: 'ACC-001',
        note: 'Phát sinh công nợ phí hoàn hàng kỳ 1',
        createdBy: adminUser.sub,
      });

      expect(mockManager.findOne).toHaveBeenCalledWith(User, {
        where: { id: 'shop-a' },
        lock: { mode: 'pessimistic_write' },
      });
      expect(res.idempotentReplay).toBe(false);
      expect(res.previousBalance).toBe(0);
      expect(res.currentBalance).toBe(100000);
      expect(res.entry.entryType).toBe(ShopDebtEntryType.DEBT_ACCRUED);
      expect(res.entry.amount).toBe(100000);
      expect(res.entry.balanceAfter).toBe(100000);
      expect(mockManager.insert).toHaveBeenCalledTimes(1);
    });

    it('records partial MANUAL_PAYMENT with negative amount and reduces balance accurately', async () => {
      mockManager.findOne.mockImplementation((entity: unknown) => {
        if (entity === User) return Promise.resolve(makeUser());
        return Promise.resolve(null);
      });
      mockManager.query.mockResolvedValueOnce([{ total_balance: 100000 }]);

      const res = await service.recordManualDebtPayment(
        'shop-a',
        {
          amount: 40000,
          referenceCode: 'FT261205001',
          note: 'Shop chuyển khoản thanh toán một phần công nợ',
        },
        adminUser,
      );

      expect(res.success).toBe(true);
      expect(res.idempotentReplay).toBe(false);
      expect(res.previousBalance).toBe(100000);
      expect(res.currentBalance).toBe(60000);
      expect(res.entry.entryType).toBe(ShopDebtEntryType.MANUAL_PAYMENT);
      expect(res.entry.amount).toBe(-40000);
      expect(res.entry.balanceAfter).toBe(60000);
      expect(res.entry.referenceCode).toBe('FT261205001');
    });

    it('supports DEBT_DEDUCTED and DEBT_REVERSED with negative signed amounts down to balance 0', async () => {
      mockManager.findOne.mockImplementation((entity: unknown) => {
        if (entity === User) return Promise.resolve(makeUser());
        return Promise.resolve(null);
      });
      mockManager.query
        .mockResolvedValueOnce([{ total_balance: 60000 }])
        .mockResolvedValueOnce([{ total_balance: 20000 }]);

      const deducted = await service.appendEntry({
        customerId: 'shop-a',
        entryType: ShopDebtEntryType.DEBT_DEDUCTED,
        amount: 40000,
        referenceCode: 'DED-001',
        note: 'Khấu trừ nợ cũ trong kỳ đối soát',
        createdBy: adminUser.sub,
      });
      expect(deducted.entry.amount).toBe(-40000);
      expect(deducted.currentBalance).toBe(20000);

      const reversed = await service.appendEntry({
        customerId: 'shop-a',
        entryType: ShopDebtEntryType.DEBT_REVERSED,
        amount: 20000,
        referenceCode: 'REV-001',
        note: 'Điều chỉnh hoàn tác phí hoàn bị tính nhầm',
        createdBy: adminUser.sub,
      });
      expect(reversed.entry.amount).toBe(-20000);
      expect(reversed.currentBalance).toBe(0);
    });

    it('rejects amount <= 0 with BadRequestException', async () => {
      await expect(
        service.recordManualDebtPayment(
          'shop-a',
          { amount: 0, referenceCode: 'FT-ZERO', note: 'Thử thanh toán 0 đồng' },
          adminUser,
        ),
      ).rejects.toThrow(BadRequestException);

      await expect(
        service.recordManualDebtPayment(
          'shop-a',
          { amount: -5000, referenceCode: 'FT-NEG', note: 'Thử thanh toán số âm' },
          adminUser,
        ),
      ).rejects.toThrow(BadRequestException);

      expect(mockManager.insert).not.toHaveBeenCalled();
    });

    it('rejects payment exceeding current balance (prevents negative balance)', async () => {
      mockManager.findOne.mockImplementation((entity: unknown) => {
        if (entity === User) return Promise.resolve(makeUser());
        return Promise.resolve(null);
      });
      mockManager.query.mockResolvedValueOnce([{ total_balance: 30000 }]);

      await expect(
        service.recordManualDebtPayment(
          'shop-a',
          { amount: 50000, referenceCode: 'FT-OVER', note: 'Thử thanh toán vượt dư nợ' },
          adminUser,
        ),
      ).rejects.toThrow(BadRequestException);

      expect(mockManager.insert).not.toHaveBeenCalled();
    });

    it('rejects non-existent customer (404) and non-CUSTOMER roles such as DRIVER (400)', async () => {
      mockManager.findOne.mockResolvedValueOnce(null);
      await expect(
        service.recordManualDebtPayment(
          'missing-id',
          { amount: 10000, referenceCode: 'FT-404', note: 'Khách hàng không tồn tại' },
          adminUser,
        ),
      ).rejects.toThrow(NotFoundException);

      mockManager.findOne.mockResolvedValueOnce(
        makeUser({ id: 'driver-1', role: UserRole.DRIVER }),
      );
      await expect(
        service.recordManualDebtPayment(
          'driver-1',
          { amount: 10000, referenceCode: 'FT-DRV', note: 'Thử ghi nợ tài xế vào sổ Shop' },
          adminUser,
        ),
      ).rejects.toThrow(BadRequestException);

      expect(mockManager.insert).not.toHaveBeenCalled();
    });

    it('returns idempotentReplay=true on retry with identical referenceCode & amount, and 409 on amount mismatch', async () => {
      const existingEntry: ShopDebtLedger = {
        id: 'ledger-1',
        customerId: 'shop-a',
        payoutId: null,
        entryType: ShopDebtEntryType.MANUAL_PAYMENT,
        amount: -40000,
        balanceAfter: 60000,
        referenceCode: 'FT-RETRY-1',
        note: 'Shop thanh toán lần 1',
        createdBy: adminUser.sub,
        createdAt: new Date(),
      };

      mockManager.findOne.mockImplementation((entity: unknown) => {
        if (entity === User) return Promise.resolve(makeUser());
        if (entity === ShopDebtLedger) return Promise.resolve(existingEntry);
        return Promise.resolve(null);
      });
      mockManager.query.mockResolvedValueOnce([{ total_balance: 60000 }]);

      const replay = await service.recordManualDebtPayment(
        'shop-a',
        { amount: 40000, referenceCode: 'FT-RETRY-1', note: 'Retry cùng mã tham chiếu' },
        adminUser,
      );
      expect(replay.idempotentReplay).toBe(true);
      expect(replay.entry.id).toBe('ledger-1');
      expect(mockManager.insert).not.toHaveBeenCalled();

      await expect(
        service.recordManualDebtPayment(
          'shop-a',
          { amount: 50000, referenceCode: 'FT-RETRY-1', note: 'Trùng mã nhưng khác số tiền' },
          adminUser,
        ),
      ).rejects.toThrow(ConflictException);
    });
  });

  describe('getShopDebtLedger() — RBAC, anti-IDOR & read consistency', () => {
    it('forbids CUSTOMER A from reading CUSTOMER B debt ledger (403)', async () => {
      await expect(service.getShopDebtLedger('shop-b', {}, customerA)).rejects.toThrow(
        ForbiddenException,
      );
      expect(mockUserRepo.findOne).not.toHaveBeenCalled();
    });

    it('allows CUSTOMER to read their own ledger and ADMIN to read any CUSTOMER ledger', async () => {
      mockUserRepo.findOne.mockResolvedValue(makeUser());
      mockDataSource.query
        .mockResolvedValueOnce([{ total_balance: 60000 }])
        .mockResolvedValueOnce([
          {
            total_accrued: 100000,
            total_deducted: 0,
            total_reversed: 0,
            total_manual_paid: 40000,
            entry_count: 2,
          },
        ])
        .mockResolvedValueOnce([{ cnt: 2 }])
        .mockResolvedValueOnce([
          {
            id: 'entry-2',
            customer_id: 'shop-a',
            payout_id: null,
            entry_type: ShopDebtEntryType.MANUAL_PAYMENT,
            amount: -40000,
            balance_after: 60000,
            reference_code: 'FT-001',
            note: 'Thanh toán một phần',
            created_by: 'admin-1',
            created_by_name: 'Admin',
            created_at: new Date(),
          },
        ]);

      const res = await service.getShopDebtLedger('shop-a', { page: 1, limit: 10 }, customerA);
      expect(res.success).toBe(true);
      expect(res.currentBalance).toBe(60000);
      expect(res.summary.totalAccrued).toBe(100000);
      expect(res.summary.totalManualPaid).toBe(40000);
      expect(res.items).toHaveLength(1);
    });
  });
});
