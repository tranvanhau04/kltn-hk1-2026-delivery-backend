import { Test, TestingModule } from '@nestjs/testing';
import { getRepositoryToken } from '@nestjs/typeorm';
import {
  BadRequestException,
  NotFoundException,
  UnprocessableEntityException,
} from '@nestjs/common';
import { DataSource } from 'typeorm';
import { CustomerAddressesService } from './customer-addresses.service';
import { CustomerAddress, CustomerAddressType } from '../entities/customer-address.entity';
import { User, UserRole, UserStatus } from '../entities/user.entity';
import { GeocodingService } from '../geocoding/geocoding.service';

describe('CustomerAddressesService (Phase 1)', () => {
  let service: CustomerAddressesService;

  const mockUpdateQb = {
    update: jest.fn().mockReturnThis(),
    set: jest.fn().mockReturnThis(),
    where: jest.fn().mockReturnThis(),
    andWhere: jest.fn().mockReturnThis(),
    execute: jest.fn().mockResolvedValue({ affected: 1 }),
  };

  const mockUserLockQb = {
    setLock: jest.fn().mockReturnThis(),
    where: jest.fn().mockReturnThis(),
    getOne: jest.fn(),
  };

  const mockTxAddrRepo = {
    count: jest.fn(),
    findOne: jest.fn(),
    create: jest.fn((data: Partial<CustomerAddress>) => ({
      ...data,
      createdAt: new Date('2026-12-04T00:00:00Z'),
      updatedAt: new Date('2026-12-04T00:00:00Z'),
    })),
    save: jest.fn((entity: CustomerAddress) => Promise.resolve(entity)),
    createQueryBuilder: jest.fn(() => mockUpdateQb),
  };

  const mockTxUserRepo = {
    createQueryBuilder: jest.fn(() => mockUserLockQb),
  };

  const mockManager = {
    getRepository: jest.fn((entity: unknown) => {
      if (entity === User) return mockTxUserRepo;
      return mockTxAddrRepo;
    }),
  };

  const mockListQb = {
    where: jest.fn().mockReturnThis(),
    andWhere: jest.fn().mockReturnThis(),
    orderBy: jest.fn().mockReturnThis(),
    addOrderBy: jest.fn().mockReturnThis(),
    getMany: jest.fn(),
  };

  const mockAddressRepo = {
    findOne: jest.fn(),
    createQueryBuilder: jest.fn(() => mockListQb),
  };

  const mockGeocodingService = {
    geocodeAddress: jest.fn(),
  };

  const mockDataSource = {
    transaction: jest.fn(async (cb: (manager: typeof mockManager) => Promise<unknown>) =>
      cb(mockManager),
    ),
  };

  beforeEach(async () => {
    jest.clearAllMocks();
    mockUserLockQb.getOne.mockResolvedValue({
      id: 'cust-1',
      role: UserRole.CUSTOMER,
      status: UserStatus.ACTIVE,
    });

    const module: TestingModule = await Test.createTestingModule({
      providers: [
        CustomerAddressesService,
        { provide: getRepositoryToken(CustomerAddress), useValue: mockAddressRepo },
        { provide: GeocodingService, useValue: mockGeocodingService },
        { provide: DataSource, useValue: mockDataSource },
      ],
    }).compile();

    service = module.get<CustomerAddressesService>(CustomerAddressesService);
  });

  it('auto-sets the first customer address as default with activeDefaultCustomerId in transaction', async () => {
    mockTxAddrRepo.count.mockResolvedValue(0);

    const created = await service.create('cust-1', {
      label: 'Kho Gò Vấp',
      contactName: 'Nguyễn Văn A',
      contactPhone: '+84901234567',
      addressLine: '12 Nguyễn Văn Bảo, Gò Vấp',
      latitude: 10.8222,
      longitude: 106.6875,
    });

    expect(mockUserLockQb.setLock).toHaveBeenCalledWith('pessimistic_write');
    expect(created.isDefault).toBe(true);
    expect(created.contactPhone).toBe('0901234567');
    expect(created.type).toBe(CustomerAddressType.BOTH);
    expect(mockTxAddrRepo.create).toHaveBeenCalledWith(
      expect.objectContaining({
        isDefault: true,
        activeDefaultCustomerId: 'cust-1',
      }),
    );
    expect((created as unknown as Record<string, unknown>).activeDefaultCustomerId).toBeUndefined();
  });

  it('rejects geocoding fallback (isGeocoded: false) with 422 UnprocessableEntityException', async () => {
    mockGeocodingService.geocodeAddress.mockResolvedValue({
      latitude: 10.8468,
      longitude: 106.6752,
      isGeocoded: false,
    });

    await expect(
      service.create('cust-1', {
        label: 'Địa chỉ mờ hồ',
        contactName: 'Khách',
        contactPhone: '0901234567',
        addressLine: 'abcxyz không tồn tại',
      }),
    ).rejects.toThrow(UnprocessableEntityException);

    expect(mockDataSource.transaction).not.toHaveBeenCalled();
  });

  it('accepts geocoded coordinates when isGeocoded is true', async () => {
    mockGeocodingService.geocodeAddress.mockResolvedValue({
      latitude: 10.7721,
      longitude: 106.6983,
      isGeocoded: true,
    });
    mockTxAddrRepo.count.mockResolvedValue(1);

    const created = await service.create('cust-1', {
      label: 'Chi nhánh Q1',
      contactName: 'Trần B',
      contactPhone: '0908889999',
      addressLine: 'Chợ Bến Thành',
      city: 'TP.HCM',
      isDefault: false,
    });

    expect(created.latitude).toBe(10.7721);
    expect(created.longitude).toBe(106.6983);
    expect(created.isDefault).toBe(false);
  });

  it('rejects partial coordinates or (0, 0) coordinates with BadRequestException', async () => {
    await expect(
      service.create('cust-1', {
        label: 'Thiếu lng',
        contactName: 'A',
        contactPhone: '0901234567',
        addressLine: '123 Lê Lợi',
        latitude: 10.77,
      }),
    ).rejects.toThrow(BadRequestException);

    await expect(
      service.create('cust-1', {
        label: 'Tọa độ 0,0',
        contactName: 'A',
        contactPhone: '0901234567',
        addressLine: '123 Lê Lợi',
        latitude: 0,
        longitude: 0,
      }),
    ).rejects.toThrow(BadRequestException);
  });

  it('switches default address atomically inside a transaction', async () => {
    mockTxAddrRepo.findOne.mockResolvedValue({
      id: 'addr-2',
      customerId: 'cust-1',
      label: 'Kho mới',
      contactName: 'A',
      contactPhone: '0901234567',
      addressLine: '456 Phan Văn Trị',
      latitude: 10.83,
      longitude: 106.69,
      type: CustomerAddressType.PICKUP,
      isDefault: false,
      activeDefaultCustomerId: null,
      deletedAt: null,
      createdAt: new Date(),
      updatedAt: new Date(),
    });

    const res = await service.setDefault('cust-1', 'addr-2');

    expect(mockUpdateQb.set).toHaveBeenCalledWith(
      expect.objectContaining({
        isDefault: false,
        activeDefaultCustomerId: null,
      }),
    );
    expect(res.isDefault).toBe(true);
    expect(mockTxAddrRepo.save).toHaveBeenCalledWith(
      expect.objectContaining({
        id: 'addr-2',
        isDefault: true,
        activeDefaultCustomerId: 'cust-1',
      }),
    );
  });

  it('prevents cross-customer access (IDOR) with NotFoundException', async () => {
    mockAddressRepo.findOne.mockResolvedValue(null);
    await expect(service.findOne('cust-2', 'addr-of-cust-1')).rejects.toThrow(NotFoundException);

    mockTxAddrRepo.findOne.mockResolvedValue(null);
    await expect(service.setDefault('cust-2', 'addr-of-cust-1')).rejects.toThrow(NotFoundException);
    await expect(service.remove('cust-2', 'addr-of-cust-1')).rejects.toThrow(NotFoundException);
  });

  it('soft-deletes default address and promotes the next most recent active address', async () => {
    const defaultAddr = {
      id: 'addr-1',
      customerId: 'cust-1',
      isDefault: true,
      activeDefaultCustomerId: 'cust-1',
      deletedAt: null,
      updatedAt: new Date(),
    };
    const nextAddr = {
      id: 'addr-2',
      customerId: 'cust-1',
      isDefault: false,
      activeDefaultCustomerId: null,
      deletedAt: null,
      updatedAt: new Date(),
    };

    mockTxAddrRepo.findOne.mockResolvedValueOnce(defaultAddr).mockResolvedValueOnce(nextAddr);

    const res = await service.remove('cust-1', 'addr-1');

    expect(res).toEqual({ success: true, id: 'addr-1' });
    expect(defaultAddr.deletedAt).toBeInstanceOf(Date);
    expect(defaultAddr.isDefault).toBe(false);
    expect(defaultAddr.activeDefaultCustomerId).toBeNull();
    expect(nextAddr.isDefault).toBe(true);
    expect(nextAddr.activeDefaultCustomerId).toBe('cust-1');
  });
});
