import { Test, TestingModule } from '@nestjs/testing';
import { getRepositoryToken } from '@nestjs/typeorm';
import { JwtService } from '@nestjs/jwt';
import { ConfigService } from '@nestjs/config';
import {
  BadRequestException,
  ConflictException,
  ExecutionContext,
  ForbiddenException,
  UnauthorizedException,
} from '@nestjs/common';
import { Reflector } from '@nestjs/core';
import { DataSource } from 'typeorm';
import * as bcrypt from 'bcrypt';
import { AuthService } from './auth.service';
import { User, UserRole, UserStatus } from '../entities/user.entity';
import { PasswordReset } from '../entities/password-reset.entity';
import { MailService } from '../mail/mail.service';
import { RolesGuard } from './guards/roles.guard';
import { JwtStrategy } from './strategies/jwt.strategy';
import { ROLES_KEY } from './decorators/roles.decorator';
import { IS_PUBLIC_KEY } from './decorators/public.decorator';

describe('AuthService & Customer RBAC (Phase 1)', () => {
  let service: AuthService;

  const mockLoginQb = {
    addSelect: jest.fn().mockReturnThis(),
    where: jest.fn().mockReturnThis(),
    getOne: jest.fn(),
  };

  const mockUserRepo = {
    findOne: jest.fn(),
    create: jest.fn((data: Partial<User>) => data),
    save: jest.fn((user: Partial<User>) =>
      Promise.resolve({
        ...user,
        createdAt: new Date('2026-12-01T00:00:00Z'),
        updatedAt: new Date('2026-12-01T00:00:00Z'),
      }),
    ),
    createQueryBuilder: jest.fn(() => mockLoginQb),
    update: jest.fn(),
  };

  const mockPasswordResetRepo = {
    update: jest.fn(),
    create: jest.fn(),
    save: jest.fn(),
  };

  const mockJwtService = {
    signAsync: jest.fn((payload: { type?: string }) =>
      Promise.resolve(`mock-${payload.type}-token`),
    ),
  };

  const mockConfigService = {
    get: jest.fn((key: string) => {
      if (key === 'JWT_SECRET') return 'test-jwt-secret';
      if (key === 'JWT_REFRESH_SECRET') return 'test-refresh-secret';
      if (key === 'JWT_REFRESH_EXPIRES_IN') return '7d';
      if (key === 'JWT_EXPIRES_IN') return '1d';
      return undefined;
    }),
  };

  const mockMailService = {
    sendPasswordResetEmail: jest.fn(),
  };

  const mockDataSource = {
    transaction: jest.fn(),
  };

  beforeEach(async () => {
    jest.clearAllMocks();
    const module: TestingModule = await Test.createTestingModule({
      providers: [
        AuthService,
        { provide: getRepositoryToken(User), useValue: mockUserRepo },
        { provide: getRepositoryToken(PasswordReset), useValue: mockPasswordResetRepo },
        { provide: JwtService, useValue: mockJwtService },
        { provide: ConfigService, useValue: mockConfigService },
        { provide: MailService, useValue: mockMailService },
        { provide: DataSource, useValue: mockDataSource },
      ],
    }).compile();

    service = module.get<AuthService>(AuthService);
  });

  describe('registerCustomer', () => {
    it('should register CUSTOMER with phone only (email null), hash password, and return JWT tokens', async () => {
      mockUserRepo.findOne.mockResolvedValue(null);

      const res = await service.registerCustomer({
        fullName: '  Nguyễn Khách Hàng  ',
        phone: '+84901234567',
        password: 'password123',
      });

      expect(mockUserRepo.findOne).toHaveBeenCalledWith({
        where: { phone: '0901234567' },
      });
      expect(mockUserRepo.create).toHaveBeenCalledWith(
        expect.objectContaining({
          fullName: 'Nguyễn Khách Hàng',
          phone: '0901234567',
          email: null,
          role: UserRole.CUSTOMER,
          status: UserStatus.ACTIVE,
        }),
      );

      const createdArg = mockUserRepo.create.mock.calls[0][0];
      expect(createdArg.passwordHash).toBeDefined();
      expect(createdArg.passwordHash).not.toBe('password123');
      expect(await bcrypt.compare('password123', createdArg.passwordHash!)).toBe(true);

      expect(res.accessToken).toBe('mock-access-token');
      expect(res.refreshToken).toBe('mock-refresh-token');
      expect(res.user.role).toBe(UserRole.CUSTOMER);
      expect(res.user.email).toBeNull();
      expect((res.user as Partial<User>).passwordHash).toBeUndefined();
    });

    it('should check duplicate email when email is provided', async () => {
      mockUserRepo.findOne
        .mockResolvedValueOnce(null) // phone check
        .mockResolvedValueOnce({ id: 'existing-user', email: 'khach@gmail.com' }); // email check

      await expect(
        service.registerCustomer({
          fullName: 'Khách B',
          phone: '0908887776',
          email: 'Khach@Gmail.com',
          password: 'password123',
        }),
      ).rejects.toThrow(ConflictException);
    });

    it('should throw ConflictException when phone number is already registered', async () => {
      mockUserRepo.findOne.mockResolvedValueOnce({ id: 'existing-user', phone: '0901234567' });

      await expect(
        service.registerCustomer({
          fullName: 'Khách A',
          phone: '0901234567',
          password: 'password123',
        }),
      ).rejects.toThrow(ConflictException);
    });
  });

  describe('login (phone or email)', () => {
    it('should log in customer by phone number', async () => {
      const passwordHash = await bcrypt.hash('secret123', 10);
      mockLoginQb.getOne.mockResolvedValue({
        id: 'cust-1',
        fullName: 'Nguyễn Khách',
        phone: '0901234567',
        email: null,
        passwordHash,
        role: UserRole.CUSTOMER,
        status: UserStatus.ACTIVE,
      });

      const res = await service.login({
        phone: '+84901234567',
        password: 'secret123',
      });

      expect(mockLoginQb.where).toHaveBeenCalledWith('user.phone = :phone', {
        phone: '0901234567',
      });
      expect(res.accessToken).toBe('mock-access-token');
      expect(res.user.role).toBe(UserRole.CUSTOMER);
    });

    it('should log in staff/customer by email (backward compatible)', async () => {
      const passwordHash = await bcrypt.hash('secret123', 10);
      mockLoginQb.getOne.mockResolvedValue({
        id: 'admin-1',
        fullName: 'Admin',
        phone: '0901000001',
        email: 'admin@smartexpress.vn',
        passwordHash,
        role: UserRole.ADMIN,
        status: UserStatus.ACTIVE,
      });

      const res = await service.login({
        email: 'ADMIN@smartexpress.vn',
        password: 'secret123',
      });

      expect(mockLoginQb.where).toHaveBeenCalledWith('user.email = :email', {
        email: 'admin@smartexpress.vn',
      });
      expect(res.user.role).toBe(UserRole.ADMIN);
    });

    it('should throw BadRequestException if no email/phone/identifier is provided', async () => {
      await expect(service.login({ password: 'secret123' })).rejects.toThrow(BadRequestException);
    });

    it('should throw UnauthorizedException for invalid password', async () => {
      const passwordHash = await bcrypt.hash('secret123', 10);
      mockLoginQb.getOne.mockResolvedValue({
        id: 'cust-1',
        phone: '0901234567',
        email: null,
        passwordHash,
        role: UserRole.CUSTOMER,
        status: UserStatus.ACTIVE,
      });

      await expect(service.login({ identifier: '0901234567', password: 'wrong' })).rejects.toThrow(
        UnauthorizedException,
      );
    });
  });

  describe('getProfile', () => {
    it('should return full profile without passwordHash for active user', async () => {
      mockUserRepo.findOne.mockResolvedValue({
        id: 'cust-1',
        fullName: 'Nguyễn Khách',
        phone: '0901234567',
        email: null,
        role: UserRole.CUSTOMER,
        status: UserStatus.ACTIVE,
        createdAt: new Date('2026-12-01T00:00:00Z'),
      });

      const profile = await service.getProfile('cust-1');
      expect(profile).toEqual(
        expect.objectContaining({
          sub: 'cust-1',
          id: 'cust-1',
          fullName: 'Nguyễn Khách',
          phone: '0901234567',
          email: null,
          role: UserRole.CUSTOMER,
        }),
      );
    });
  });

  describe('updateProfile', () => {
    it('should update own fullName, phone (+84 normalized), and email and return safe DTO without passwordHash', async () => {
      mockUserRepo.findOne
        .mockResolvedValueOnce({
          id: 'cust-1',
          fullName: 'Tên Cũ',
          phone: '0901111111',
          email: null,
          passwordHash: 'secret-hash',
          role: UserRole.CUSTOMER,
          status: UserStatus.ACTIVE,
          createdAt: new Date('2026-12-01T00:00:00Z'),
          updatedAt: new Date('2026-12-01T00:00:00Z'),
        })
        .mockResolvedValueOnce(null) // phone uniqueness check
        .mockResolvedValueOnce(null); // email uniqueness check

      const result = await service.updateProfile('cust-1', {
        fullName: '  Shop Minh Anh  ',
        phone: '+84909998887',
        email: 'Shop@Example.VN',
      });

      expect(result.fullName).toBe('Shop Minh Anh');
      expect(result.phone).toBe('0909998887');
      expect(result.email).toBe('shop@example.vn');
      expect(result.role).toBe(UserRole.CUSTOMER);
      expect((result as Record<string, unknown>).passwordHash).toBeUndefined();
    });

    it('should throw ConflictException on duplicate phone', async () => {
      mockUserRepo.findOne
        .mockResolvedValueOnce({
          id: 'cust-1',
          fullName: 'Shop A',
          phone: '0901111111',
          email: null,
          role: UserRole.CUSTOMER,
          status: UserStatus.ACTIVE,
        })
        .mockResolvedValueOnce({ id: 'cust-2', phone: '0902222222' });

      await expect(service.updateProfile('cust-1', { phone: '0902222222' })).rejects.toThrow(
        ConflictException,
      );
    });

    it('should throw ConflictException on duplicate email', async () => {
      mockUserRepo.findOne
        .mockResolvedValueOnce({
          id: 'cust-1',
          fullName: 'Shop A',
          phone: '0901111111',
          email: null,
          role: UserRole.CUSTOMER,
          status: UserStatus.ACTIVE,
        })
        .mockResolvedValueOnce({ id: 'cust-2', email: 'taken@shop.vn' });

      await expect(service.updateProfile('cust-1', { email: 'taken@shop.vn' })).rejects.toThrow(
        ConflictException,
      );
    });

    it('should allow CUSTOMER to clear email to null but reject clearing email for internal roles', async () => {
      mockUserRepo.findOne.mockResolvedValueOnce({
        id: 'cust-1',
        fullName: 'Shop A',
        phone: '0901111111',
        email: 'old@shop.vn',
        role: UserRole.CUSTOMER,
        status: UserStatus.ACTIVE,
      });

      const updatedCustomer = await service.updateProfile('cust-1', { email: null });
      expect(updatedCustomer.email).toBeNull();

      mockUserRepo.findOne.mockResolvedValueOnce({
        id: 'admin-1',
        fullName: 'Admin',
        phone: '0901000001',
        email: 'admin@smartexpress.vn',
        role: UserRole.ADMIN,
        status: UserStatus.ACTIVE,
      });

      await expect(service.updateProfile('admin-1', { email: null })).rejects.toThrow(
        BadRequestException,
      );
    });

    it('should reject inactive account with UnauthorizedException', async () => {
      mockUserRepo.findOne.mockResolvedValueOnce({
        id: 'cust-locked',
        status: UserStatus.LOCKED,
        role: UserRole.CUSTOMER,
      });

      await expect(service.updateProfile('cust-locked', { fullName: 'Test' })).rejects.toThrow(
        UnauthorizedException,
      );
    });
  });

  describe('JwtStrategy & RolesGuard RBAC isolation', () => {
    it('JwtStrategy should validate CUSTOMER payload even when email is null', () => {
      const strategy = new JwtStrategy(mockConfigService as unknown as ConfigService);
      const validated = strategy.validate({
        sub: 'cust-1',
        email: null,
        phone: '0901234567',
        role: UserRole.CUSTOMER,
        type: 'access',
      });

      expect(validated.sub).toBe('cust-1');
      expect(validated.email).toBeNull();
      expect(validated.role).toBe(UserRole.CUSTOMER);
    });

    it('RolesGuard should block CUSTOMER from internal ADMIN/DISPATCHER/DRIVER routes and allow CUSTOMER routes', () => {
      const reflector = {
        getAllAndOverride: jest.fn(),
      } as unknown as Reflector;
      const guard = new RolesGuard(reflector);

      const createCtx = (role: UserRole) =>
        ({
          getHandler: () => ({}),
          getClass: () => ({}),
          switchToHttp: () => ({
            getRequest: () => ({ user: { sub: 'cust-1', email: null, role } }),
          }),
        }) as unknown as ExecutionContext;

      // 1. Internal ADMIN/DISPATCHER endpoint rejects CUSTOMER
      (reflector.getAllAndOverride as jest.Mock).mockImplementation((key: string) => {
        if (key === IS_PUBLIC_KEY) return false;
        if (key === ROLES_KEY) return [UserRole.ADMIN, UserRole.DISPATCHER];
        return undefined;
      });
      expect(() => guard.canActivate(createCtx(UserRole.CUSTOMER))).toThrow(ForbiddenException);

      // 2. Internal DRIVER endpoint rejects CUSTOMER
      (reflector.getAllAndOverride as jest.Mock).mockImplementation((key: string) => {
        if (key === IS_PUBLIC_KEY) return false;
        if (key === ROLES_KEY) return [UserRole.DRIVER];
        return undefined;
      });
      expect(() => guard.canActivate(createCtx(UserRole.CUSTOMER))).toThrow(ForbiddenException);

      // 3. Customer endpoint allows CUSTOMER
      (reflector.getAllAndOverride as jest.Mock).mockImplementation((key: string) => {
        if (key === IS_PUBLIC_KEY) return false;
        if (key === ROLES_KEY) return [UserRole.CUSTOMER];
        return undefined;
      });
      expect(guard.canActivate(createCtx(UserRole.CUSTOMER))).toBe(true);
    });
  });
});
