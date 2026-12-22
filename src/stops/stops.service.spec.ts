import { Test, TestingModule } from '@nestjs/testing';
import { getRepositoryToken } from '@nestjs/typeorm';
import { BadRequestException, ConflictException } from '@nestjs/common';
import { DataSource } from 'typeorm';
import sharp from 'sharp';

import { StopsService } from './stops.service';
import { Stop } from '../entities/stop.entity';
import { Route } from '../entities/route.entity';
import { CodSettlementStatus, FeePayer, Order, OrderStatus } from '../entities/order.entity';
import { Shift, ShiftStatus } from '../entities/shift.entity';
import { ProofOfDelivery } from '../entities/proof-of-delivery.entity';
import { OrderStatusHistory } from '../entities/order-status-history.entity';
import { UserRole } from '../entities/user.entity';
import { S3Service } from '../s3/s3.service';
import type { JwtPayload } from '../auth/interfaces/jwt-payload.interface';

describe('StopsService — Milestone 5.1 COD Foundation (Unit)', () => {
  let service: StopsService;
  let validPngBuffer: Buffer;

  const driverUser: JwtPayload = {
    sub: 'driver-1',
    role: UserRole.DRIVER,
    email: 'driver1@smartexpress.vn',
  };

  const mockStopRepo = { findOne: jest.fn(), save: jest.fn() };
  const mockRouteRepo = { findOne: jest.fn(), save: jest.fn() };
  const mockOrderRepo = { findOne: jest.fn(), save: jest.fn() };
  const mockShiftRepo = { findOne: jest.fn() };
  const mockPodRepo = { findOne: jest.fn() };
  const mockHistoryRepo = { create: jest.fn(), save: jest.fn() };

  const mockS3Service = {
    uploadFile: jest.fn(),
    getPresignedUrl: jest.fn(),
    deleteFileWithRetry: jest.fn(),
  };

  const mockManager = {
    findOne: jest.fn(),
    create: jest.fn((_entity: unknown, data: Record<string, unknown>) => ({ ...data })),
    save: jest.fn((entity: unknown) => Promise.resolve(entity)),
    increment: jest.fn(),
    count: jest.fn(),
    update: jest.fn(),
  };

  const mockQueryRunner = {
    connect: jest.fn(),
    startTransaction: jest.fn(),
    commitTransaction: jest.fn(),
    rollbackTransaction: jest.fn(),
    release: jest.fn(),
    manager: mockManager,
  };

  const mockDataSource = {
    createQueryRunner: jest.fn(() => mockQueryRunner),
  };

  function makeOrder(overrides: Partial<Order> = {}): Order {
    return {
      id: 'order-1',
      code: 'ORD-001',
      status: OrderStatus.IN_TRANSIT,
      codAmount: 300000,
      deliveryFee: 25000,
      insuranceFee: 5000,
      feePayer: FeePayer.SENDER,
      driverCollectAmount: 300000,
      codSettlementStatus: CodSettlementStatus.PENDING_COLLECTION,
      shortfallAmount: 0,
      settledShopCodAmount: null,
      platformFeeCollected: null,
      driverDebtAmount: 0,
      updatedAt: new Date(),
      ...overrides,
    } as Order;
  }

  function makeStop(order: Order, overrides: Partial<Stop> = {}): Stop {
    return {
      id: 'stop-1',
      routeId: 'route-1',
      orderId: order.id,
      sequenceNo: 1,
      status: 'ARRIVED',
      arrivedAt: new Date(),
      plannedEtaMin: null,
      predictedEtaAt: null,
      baselineDurationMin: null,
      etaModelVersion: null,
      order,
      ...overrides,
    };
  }

  function makeRoute(overrides: Partial<Route> = {}): Route {
    return {
      id: 'route-1',
      driverId: 'driver-1',
      shiftId: 'shift-1',
      status: 'IN_PROGRESS',
      ...overrides,
    } as Route;
  }

  function makeShift(overrides: Partial<Shift> = {}): Shift {
    return {
      id: 'shift-1',
      driverId: 'driver-1',
      status: ShiftStatus.OPEN,
      codCollected: 0,
      codSubmitted: 0,
      ...overrides,
    } as Shift;
  }

  function makeMulterFile(): Express.Multer.File {
    return {
      fieldname: 'file',
      originalname: 'pod.png',
      encoding: '7bit',
      mimetype: 'image/png',
      size: validPngBuffer.length,
      buffer: validPngBuffer,
    } as Express.Multer.File;
  }

  beforeAll(async () => {
    validPngBuffer = await sharp({
      create: { width: 16, height: 16, channels: 3, background: { r: 20, g: 120, b: 200 } },
    })
      .png()
      .toBuffer();
  });

  beforeEach(async () => {
    jest.clearAllMocks();
    mockS3Service.uploadFile.mockResolvedValue({ key: 'pod/pod-test.png' });
    mockS3Service.getPresignedUrl.mockResolvedValue('https://s3.local/pod-test.png');
    mockS3Service.deleteFileWithRetry.mockResolvedValue(undefined);
    mockPodRepo.findOne.mockResolvedValue(null);
    mockManager.count.mockResolvedValue(1);

    const module: TestingModule = await Test.createTestingModule({
      providers: [
        StopsService,
        { provide: DataSource, useValue: mockDataSource },
        { provide: getRepositoryToken(Stop), useValue: mockStopRepo },
        { provide: getRepositoryToken(Route), useValue: mockRouteRepo },
        { provide: getRepositoryToken(Order), useValue: mockOrderRepo },
        { provide: getRepositoryToken(Shift), useValue: mockShiftRepo },
        { provide: getRepositoryToken(ProofOfDelivery), useValue: mockPodRepo },
        { provide: getRepositoryToken(OrderStatusHistory), useValue: mockHistoryRepo },
        { provide: S3Service, useValue: mockS3Service },
      ],
    }).compile();

    service = module.get<StopsService>(StopsService);
  });

  function setupTxLocks(shift: Shift | null, order: Order, stop: Stop) {
    const lockOrder: string[] = [];
    mockManager.findOne.mockImplementation((entity: unknown) => {
      if (entity === Shift) {
        lockOrder.push('Shift');
        return Promise.resolve(shift);
      }
      if (entity === Order) {
        lockOrder.push('Order');
        return Promise.resolve(order);
      }
      if (entity === Stop) {
        lockOrder.push('Stop');
        return Promise.resolve(stop);
      }
      if (entity === ProofOfDelivery) {
        return Promise.resolve(null);
      }
      return Promise.resolve(null);
    });
    return lockOrder;
  }

  it('acquires pessimistic_write locks in canonical order (shifts -> orders -> stops) and marks SENDER full collection as COLLECTED_BY_DRIVER', async () => {
    const order = makeOrder({
      feePayer: FeePayer.SENDER,
      codAmount: 300000,
      deliveryFee: 25000,
      insuranceFee: 5000,
      driverCollectAmount: 300000,
    });
    const stop = makeStop(order);
    const route = makeRoute();
    const shift = makeShift({ codCollected: 100000 });

    mockStopRepo.findOne.mockResolvedValue(stop);
    mockRouteRepo.findOne.mockResolvedValue(route);
    const lockOrder = setupTxLocks(shift, order, stop);

    const res = await service.submitPod(
      stop.id,
      { codCollected: 300000 },
      makeMulterFile(),
      driverUser,
    );

    expect(lockOrder).toEqual(['Shift', 'Order', 'Stop']);
    expect(res.success).toBe(true);
    expect(res.data.codCollected).toBe(300000);
    expect(res.data.expectedCollectAmount).toBe(300000);
    expect(res.data.shortfallAmount).toBe(0);
    expect(res.data.codSettlementStatus).toBe(CodSettlementStatus.COLLECTED_BY_DRIVER);
    expect(res.data.shiftCodCollected).toBe(400000);

    expect(order.status).toBe(OrderStatus.DELIVERED);
    expect(order.codSettlementStatus).toBe(CodSettlementStatus.COLLECTED_BY_DRIVER);
    expect(order.shortfallAmount).toBe(0);
    expect(order.settledShopCodAmount).toBeNull();
    expect(order.platformFeeCollected).toBeNull();
    expect(mockManager.increment).toHaveBeenCalledWith(
      Shift,
      { id: shift.id },
      'codCollected',
      300000,
    );
    expect(mockQueryRunner.commitTransaction).toHaveBeenCalledTimes(1);
  });

  it('handles RECEIVER pays shipping full collection (cod + deliveryFee + insuranceFee)', async () => {
    const order = makeOrder({
      feePayer: FeePayer.RECEIVER,
      codAmount: 300000,
      deliveryFee: 25000,
      insuranceFee: 5000,
      driverCollectAmount: 330000,
    });
    const stop = makeStop(order);
    const route = makeRoute();
    const shift = makeShift({ codCollected: 0 });

    mockStopRepo.findOne.mockResolvedValue(stop);
    mockRouteRepo.findOne.mockResolvedValue(route);
    setupTxLocks(shift, order, stop);

    const res = await service.submitPod(
      stop.id,
      { codCollected: 330000 },
      makeMulterFile(),
      driverUser,
    );

    expect(res.data.codCollected).toBe(330000);
    expect(res.data.expectedCollectAmount).toBe(330000);
    expect(res.data.shortfallAmount).toBe(0);
    expect(res.data.codSettlementStatus).toBe(CodSettlementStatus.COLLECTED_BY_DRIVER);
    expect(order.codSettlementStatus).toBe(CodSettlementStatus.COLLECTED_BY_DRIVER);
    expect(mockManager.increment).toHaveBeenCalledWith(
      Shift,
      { id: shift.id },
      'codCollected',
      330000,
    );
  });

  it('marks POD shortfall as SHORTFALL_PENDING_REVIEW without auto-allocating shop COD or platform fee', async () => {
    const order = makeOrder({
      feePayer: FeePayer.RECEIVER,
      codAmount: 300000,
      deliveryFee: 25000,
      insuranceFee: 5000,
      driverCollectAmount: 330000,
    });
    const stop = makeStop(order);
    const route = makeRoute();
    const shift = makeShift({ codCollected: 0 });

    mockStopRepo.findOne.mockResolvedValue(stop);
    mockRouteRepo.findOne.mockResolvedValue(route);
    setupTxLocks(shift, order, stop);

    const res = await service.submitPod(
      stop.id,
      { codCollected: 300000 },
      makeMulterFile(),
      driverUser,
    );

    expect(res.data.codCollected).toBe(300000);
    expect(res.data.expectedCollectAmount).toBe(330000);
    expect(res.data.shortfallAmount).toBe(30000);
    expect(res.data.codSettlementStatus).toBe(CodSettlementStatus.SHORTFALL_PENDING_REVIEW);

    expect(order.codSettlementStatus).toBe(CodSettlementStatus.SHORTFALL_PENDING_REVIEW);
    expect(order.shortfallAmount).toBe(30000);
    expect(order.settledShopCodAmount).toBeNull();
    expect(order.platformFeeCollected).toBeNull();
    // Shift must accumulate ACTUAL collected cash (300k), not expected (330k)
    expect(mockManager.increment).toHaveBeenCalledWith(
      Shift,
      { id: shift.id },
      'codCollected',
      300000,
    );
  });

  it('marks zero-COD SENDER order as CodSettlementStatus.NONE', async () => {
    const order = makeOrder({
      feePayer: FeePayer.SENDER,
      codAmount: 0,
      deliveryFee: 25000,
      insuranceFee: 0,
      driverCollectAmount: 0,
      codSettlementStatus: CodSettlementStatus.NONE,
    });
    const stop = makeStop(order);
    const route = makeRoute();
    const shift = makeShift({ codCollected: 0 });

    mockStopRepo.findOne.mockResolvedValue(stop);
    mockRouteRepo.findOne.mockResolvedValue(route);
    setupTxLocks(shift, order, stop);

    const res = await service.submitPod(stop.id, { codCollected: 0 }, makeMulterFile(), driverUser);

    expect(res.data.codCollected).toBe(0);
    expect(res.data.codSettlementStatus).toBe(CodSettlementStatus.NONE);
    expect(res.data.shortfallAmount).toBe(0);
    expect(mockManager.increment).not.toHaveBeenCalled();
  });

  it('rejects codCollected exceeding driverCollectAmount with BadRequestException before S3 upload', async () => {
    const order = makeOrder({
      feePayer: FeePayer.SENDER,
      codAmount: 300000,
      driverCollectAmount: 300000,
    });
    const stop = makeStop(order);
    mockStopRepo.findOne.mockResolvedValue(stop);
    mockRouteRepo.findOne.mockResolvedValue(makeRoute());

    await expect(
      service.submitPod(stop.id, { codCollected: 350000 }, makeMulterFile(), driverUser),
    ).rejects.toThrow(BadRequestException);

    expect(mockS3Service.uploadFile).not.toHaveBeenCalled();
  });

  it('rolls back transaction and cleans up S3 photo if an error occurs mid-transaction', async () => {
    const order = makeOrder();
    const stop = makeStop(order);
    const route = makeRoute();
    const shift = makeShift();

    mockStopRepo.findOne.mockResolvedValue(stop);
    mockRouteRepo.findOne.mockResolvedValue(route);
    setupTxLocks(shift, order, stop);

    mockManager.increment.mockRejectedValueOnce(new Error('Simulated DB write failure'));

    await expect(
      service.submitPod(stop.id, { codCollected: 300000 }, makeMulterFile(), driverUser),
    ).rejects.toThrow('Simulated DB write failure');

    expect(mockQueryRunner.rollbackTransaction).toHaveBeenCalledTimes(1);
    expect(mockQueryRunner.commitTransaction).not.toHaveBeenCalled();
    expect(mockS3Service.deleteFileWithRetry).toHaveBeenCalledWith('pod/pod-test.png');
    expect(mockQueryRunner.release).toHaveBeenCalledTimes(1);
  });

  it('rejects double-POD submission when locked stop is already COMPLETED', async () => {
    const order = makeOrder();
    const stop = makeStop(order, { status: 'ARRIVED' });
    const lockedCompletedStop = makeStop(order, { status: 'COMPLETED' });
    const route = makeRoute();
    const shift = makeShift();

    mockStopRepo.findOne.mockResolvedValue(stop);
    mockRouteRepo.findOne.mockResolvedValue(route);
    setupTxLocks(shift, order, lockedCompletedStop);

    await expect(
      service.submitPod(stop.id, { codCollected: 300000 }, makeMulterFile(), driverUser),
    ).rejects.toThrow(ConflictException);

    expect(mockQueryRunner.rollbackTransaction).toHaveBeenCalledTimes(1);
    expect(mockS3Service.deleteFileWithRetry).toHaveBeenCalledWith('pod/pod-test.png');
  });
});
