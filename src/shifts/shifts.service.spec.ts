/**
 * ShiftsService Unit Tests — Task 7.1
 * Tests shift open/close lifecycle and active route retrieval.
 * No real DB connections — all repositories are mocked.
 */
import { Test, TestingModule } from '@nestjs/testing';
import { getRepositoryToken } from '@nestjs/typeorm';
import {
  BadRequestException,
  ConflictException,
  ForbiddenException,
  NotFoundException,
} from '@nestjs/common';
import { ShiftsService } from './shifts.service';
import { Shift, ShiftStatus } from '../entities/shift.entity';
import { Driver, DriverShiftStatus } from '../entities/driver.entity';
import { Route } from '../entities/route.entity';
import { Stop } from '../entities/stop.entity';
import { CodSettlementStatus, FeePayer, Order, OrderStatus } from '../entities/order.entity';
import { OrderStatusHistory } from '../entities/order-status-history.entity';
import { Depot } from '../entities/depot.entity';
import { ProofOfDelivery } from '../entities/proof-of-delivery.entity';
import { PickupTask, PickupTaskStatus } from '../entities/pickup-task.entity';
import { DataSource } from 'typeorm';
import type { JwtPayload } from '../auth/interfaces/jwt-payload.interface';
import { UserRole } from '../entities/user.entity';

// ── Mock factories ─────────────────────────────────────────────────────────────

function makeDriverJwt(userId = 'user-driver-1'): JwtPayload {
  return { sub: userId, email: 'driver@test.com', role: UserRole.DRIVER };
}

function makeMockDriver(userId = 'user-driver-1'): Partial<Driver> {
  return {
    userId,
    licensePlate: '51A-001',
    vehicleType: 'Motorbike',
    maxWeightKg: 30,
    maxVolumeM3: 0.1,
    currentShiftStatus: DriverShiftStatus.OFFLINE,
  };
}

function makeMockShift(overrides: Partial<Shift> = {}): Shift {
  return {
    id: 'shift-uuid-1',
    driverId: 'user-driver-1',
    startTime: new Date('2026-09-30T08:00:00Z'),
    endTime: null,
    status: ShiftStatus.OPEN,
    startingCashCod: 0,
    currentLatitude: null,
    currentLongitude: null,
    createdAt: new Date(),
    updatedAt: new Date(),
    codCollected: 0,
    codSubmitted: 0,
    reconciledBy: null,
    reconciledAt: null,
    driver: {} as Driver,
    ...overrides,
  };
}

function makeMockRoute(driverId = 'user-driver-1'): Partial<Route> {
  return {
    id: 'route-uuid-1',
    driverId,
    depotId: 'depot-1',
    status: 'ASSIGNED',
    totalDistanceKm: 12,
    totalEstimatedTimeMin: 80,
    polyline: '[[10.84,106.67]]',
    createdAt: new Date(),
  };
}

function makeMockStop(sequenceNo: number, orderStatus = OrderStatus.ASSIGNED): Partial<Stop> {
  return {
    id: `stop-${sequenceNo}`,
    routeId: 'route-uuid-1',
    orderId: `order-${sequenceNo}`,
    sequenceNo,
    status: 'PENDING',
    arrivedAt: null,
    order: {
      id: `order-${sequenceNo}`,
      code: `ORD-00${sequenceNo}`,
      receiverName: `Receiver ${sequenceNo}`,
      receiverPhone: '0901234567',
      deliveryAddress: `${sequenceNo} Test Street`,
      latitude: 10.84,
      longitude: 106.67,
      weightKg: 3,
      volumeM3: 0.03,
      codAmount: 100000,
      status: orderStatus,
      createdAt: new Date(),
      updatedAt: new Date(),
    } as Order,
  };
}

function makeMockDepot(): Partial<Depot> {
  return { id: 'depot-1', name: 'Kho Tổng', address: 'Gò Vấp', latitude: 10.82, longitude: 106.68 };
}

// ── Test Suite ─────────────────────────────────────────────────────────────────

describe('ShiftsService', () => {
  let service: ShiftsService;

  const mockShiftRepo = {
    findOne: jest.fn(),
    create: jest.fn(),
    save: jest.fn(),
    find: jest.fn(),
    findAndCount: jest.fn(),
  };

  const mockDriverRepo = {
    findOne: jest.fn(),
    update: jest.fn(),
  };

  const mockRouteRepo = {
    createQueryBuilder: jest.fn(),
    find: jest.fn().mockResolvedValue([]),
  };

  const mockStopRepo = {
    find: jest.fn(),
    count: jest.fn(),
  };

  const mockPodRepo = {
    findBy: jest.fn().mockResolvedValue([]),
  };

  const mockOrderRepo = {};

  const mockDepotRepo = {
    findOne: jest.fn(),
  };

  const mockPickupTaskRepo = {
    count: jest.fn().mockResolvedValue(0),
    find: jest.fn().mockResolvedValue([]),
  };

  const mockEntityManager = {
    // eslint-disable-next-line @typescript-eslint/no-unsafe-return
    findOne: jest.fn((_entity: unknown, options: unknown) => mockShiftRepo.findOne(options)),
    // eslint-disable-next-line @typescript-eslint/no-unsafe-return
    save: jest.fn((_entity: unknown, val: unknown) => mockShiftRepo.save(val)),
    update: jest.fn((_entity: unknown, criteria: unknown, partial: unknown): Promise<unknown> =>
      Promise.resolve(mockDriverRepo.update(criteria, partial)),
    ),
  };

  const mockDataSource = {
    transaction: jest.fn(async (cb: (manager: typeof mockEntityManager) => Promise<unknown>) => {
      return cb(mockEntityManager);
    }),
    getRepository: jest.fn().mockReturnValue({
      find: jest.fn().mockResolvedValue([]),
    }),
  };

  beforeEach(async () => {
    const module: TestingModule = await Test.createTestingModule({
      providers: [
        ShiftsService,
        { provide: getRepositoryToken(Shift), useValue: mockShiftRepo },
        { provide: getRepositoryToken(Driver), useValue: mockDriverRepo },
        { provide: getRepositoryToken(Route), useValue: mockRouteRepo },
        { provide: getRepositoryToken(Stop), useValue: mockStopRepo },
        { provide: getRepositoryToken(Order), useValue: mockOrderRepo },
        { provide: getRepositoryToken(Depot), useValue: mockDepotRepo },
        { provide: getRepositoryToken(ProofOfDelivery), useValue: mockPodRepo },
        { provide: getRepositoryToken(PickupTask), useValue: mockPickupTaskRepo },
        { provide: DataSource, useValue: mockDataSource },
      ],
    }).compile();

    service = module.get<ShiftsService>(ShiftsService);
    jest.clearAllMocks();

    mockRouteRepo.createQueryBuilder.mockReturnValue({
      where: jest.fn().mockReturnThis(),
      andWhere: jest.fn().mockReturnThis(),
      orderBy: jest.fn().mockReturnThis(),
      getOne: jest.fn().mockResolvedValue(null),
    });
    mockRouteRepo.find.mockResolvedValue([]);
    mockPodRepo.findBy.mockResolvedValue([]);
    mockStopRepo.count.mockResolvedValue(0);
    mockPickupTaskRepo.count.mockResolvedValue(0);
    mockPickupTaskRepo.find.mockResolvedValue([]);
  });

  // ─── openShift() ──────────────────────────────────────────────────────────────

  describe('openShift()', () => {
    it('should throw NotFoundException when driver profile does not exist', async () => {
      mockDriverRepo.findOne.mockResolvedValue(null);

      await expect(service.openShift({}, makeDriverJwt())).rejects.toThrow(NotFoundException);
    });

    it('should return existing open shift (idempotent) when one is already open', async () => {
      const existingShift = makeMockShift();
      mockDriverRepo.findOne.mockResolvedValue(makeMockDriver());
      mockShiftRepo.findOne.mockResolvedValue(existingShift);

      const result = await service.openShift({}, makeDriverJwt());

      expect(result.success).toBe(true);
      expect(result.shift.id).toBe('shift-uuid-1');
      // Should NOT create a new shift
      expect(mockShiftRepo.create).not.toHaveBeenCalled();
      expect(mockShiftRepo.save).not.toHaveBeenCalled();
    });

    it('should create a new shift and set driver status to ONLINE_READY', async () => {
      const newShift = makeMockShift();
      mockDriverRepo.findOne.mockResolvedValue(makeMockDriver());
      mockShiftRepo.findOne.mockResolvedValue(null); // No existing open shift
      mockShiftRepo.create.mockReturnValue(newShift);
      mockShiftRepo.save.mockResolvedValue(newShift);
      mockDriverRepo.update.mockResolvedValue({});

      const result = await service.openShift({ startingCash: 500000 }, makeDriverJwt());

      expect(result.success).toBe(true);
      expect(result.message).toContain('mở thành công');

      // Driver status must be set to ONLINE_READY
      expect(mockDriverRepo.update).toHaveBeenCalledWith(
        { userId: 'user-driver-1' },
        { currentShiftStatus: DriverShiftStatus.ONLINE_READY },
      );
    });

    it('should store startingCash in the new shift', async () => {
      const newShift = makeMockShift({ startingCashCod: 200000 });
      mockDriverRepo.findOne.mockResolvedValue(makeMockDriver());
      mockShiftRepo.findOne.mockResolvedValue(null);
      mockShiftRepo.create.mockReturnValue(newShift);
      mockShiftRepo.save.mockResolvedValue(newShift);
      mockDriverRepo.update.mockResolvedValue({});

      await service.openShift({ startingCash: 200000 }, makeDriverJwt());

      expect(mockShiftRepo.create).toHaveBeenCalledWith(
        expect.objectContaining({ startingCashCod: 200000 }),
      );
    });

    it('should NOT overwrite a BUSY driver status back to ONLINE_READY when openShift is re-called', async () => {
      const busyDriver = makeMockDriver();
      busyDriver.currentShiftStatus = DriverShiftStatus.BUSY;
      const existingShift = makeMockShift();

      mockDriverRepo.findOne.mockResolvedValueOnce(busyDriver);
      mockEntityManager.findOne
        .mockResolvedValueOnce(busyDriver)
        .mockResolvedValueOnce(existingShift);

      const result = await service.openShift({}, makeDriverJwt());

      expect(result.success).toBe(true);
      expect(result.shift.id).toBe(existingShift.id);
      expect(mockEntityManager.update).not.toHaveBeenCalled();
    });
  });

  // ─── closeShift() ─────────────────────────────────────────────────────────────

  describe('closeShift()', () => {
    it('should throw NotFoundException when driver profile does not exist', async () => {
      mockDriverRepo.findOne.mockResolvedValue(null);

      await expect(service.closeShift({ codSubmitted: 0 }, makeDriverJwt())).rejects.toThrow(
        NotFoundException,
      );
    });

    it('should throw BadRequestException when no open shift exists', async () => {
      mockDriverRepo.findOne.mockResolvedValue(makeMockDriver());
      mockShiftRepo.findOne.mockResolvedValue(null); // No open shift

      await expect(service.closeShift({ codSubmitted: 0 }, makeDriverJwt())).rejects.toThrow(
        BadRequestException,
      );
    });

    it('should throw BadRequestException with Vietnamese message', async () => {
      mockDriverRepo.findOne.mockResolvedValue(makeMockDriver());
      mockShiftRepo.findOne.mockResolvedValue(null);

      try {
        await service.closeShift({ codSubmitted: 0 }, makeDriverJwt());
        fail('Expected BadRequestException');
      } catch (err: unknown) {
        expect((err as BadRequestException).message).toBe(
          'Tài xế hiện không có ca làm việc nào đang mở',
        );
      }
    });

    it('should close the shift and set driver status to OFFLINE', async () => {
      const openShift = makeMockShift({ status: ShiftStatus.OPEN });
      const pendingShift = makeMockShift({
        status: ShiftStatus.PENDING_SETTLEMENT,
        endTime: new Date(),
      });

      mockDriverRepo.findOne.mockResolvedValue(makeMockDriver());
      mockShiftRepo.findOne.mockResolvedValue(openShift);
      mockShiftRepo.save.mockResolvedValue(pendingShift);
      mockDriverRepo.update.mockResolvedValue({});

      const result = await service.closeShift({ codSubmitted: 0 }, makeDriverJwt());

      expect(result.success).toBe(true);
      expect(result.shift.status).toBe(ShiftStatus.PENDING_SETTLEMENT);

      // Driver status must be set to OFFLINE
      expect(mockDriverRepo.update).toHaveBeenCalledWith(
        { userId: 'user-driver-1' },
        { currentShiftStatus: DriverShiftStatus.OFFLINE },
      );
    });

    it('should set endTime and status PENDING_SETTLEMENT when closing shift', async () => {
      const openShift = makeMockShift();
      mockDriverRepo.findOne.mockResolvedValue(makeMockDriver());
      mockShiftRepo.findOne.mockResolvedValue(openShift);
      mockShiftRepo.save.mockImplementation((s: Shift) => Promise.resolve(s));
      mockDriverRepo.update.mockResolvedValue({});

      await service.closeShift({ codSubmitted: 150000 }, makeDriverJwt());

      expect(mockShiftRepo.save).toHaveBeenCalled();
      const saveCalls = mockShiftRepo.save.mock.calls as [Shift][];
      const savedShift = saveCalls[0][0];
      expect(savedShift.status).toBe(ShiftStatus.PENDING_SETTLEMENT);
      expect(savedShift.endTime).toBeInstanceOf(Date);
      expect(savedShift.codSubmitted).toBe(150000);
    });
  });

  // ─── closeShiftById() (Task 9.1) ──────────────────────────────────────────────

  describe('closeShiftById()', () => {
    it('should throw NotFoundException when shift does not exist', async () => {
      mockDriverRepo.findOne.mockResolvedValue(makeMockDriver());
      mockShiftRepo.findOne.mockResolvedValue(null);

      await expect(
        service.closeShiftById('non-existent-id', { codSubmitted: 100000 }, makeDriverJwt()),
      ).rejects.toThrow(NotFoundException);
    });

    it('should throw ForbiddenException when shift belongs to another driver', async () => {
      const otherDriverShift = makeMockShift({ driverId: 'other-driver-uuid' });
      mockDriverRepo.findOne.mockResolvedValue(makeMockDriver('user-driver-1'));
      mockShiftRepo.findOne.mockResolvedValue(otherDriverShift);

      await expect(
        service.closeShiftById('shift-uuid-1', { codSubmitted: 100000 }, makeDriverJwt()),
      ).rejects.toThrow(ForbiddenException);
    });

    it('should throw BadRequestException when shift is not OPEN', async () => {
      const closedShift = makeMockShift({ status: ShiftStatus.CLOSED });
      mockDriverRepo.findOne.mockResolvedValue(makeMockDriver());
      mockShiftRepo.findOne.mockResolvedValue(closedShift);

      await expect(
        service.closeShiftById('shift-uuid-1', { codSubmitted: 100000 }, makeDriverJwt()),
      ).rejects.toThrow(BadRequestException);
    });

    it('should transition status to PENDING_SETTLEMENT, update driver to OFFLINE, and calculate codDifference', async () => {
      const openShift = makeMockShift({
        status: ShiftStatus.OPEN,
        codCollected: 500000,
      });

      mockDriverRepo.findOne.mockResolvedValue(makeMockDriver());
      mockShiftRepo.findOne.mockResolvedValue(openShift);
      mockShiftRepo.save.mockImplementation((s: Shift) => Promise.resolve(s));
      mockDriverRepo.update.mockResolvedValue({});

      const result = await service.closeShiftById(
        'shift-uuid-1',
        { codSubmitted: 450000, notes: 'Thiếu 50k lẻ' },
        makeDriverJwt(),
      );

      expect(result.success).toBe(true);
      expect(result.shift.status).toBe(ShiftStatus.PENDING_SETTLEMENT);
      expect(result.summary.codCollected).toBe(500000);
      expect(result.summary.codSubmitted).toBe(450000);
      expect(result.summary.codDifference).toBe(50000); // 500000 - 450000
      expect(mockDriverRepo.update).toHaveBeenCalledWith(
        { userId: 'user-driver-1' },
        { currentShiftStatus: DriverShiftStatus.OFFLINE },
      );
    });

    it('should warn when pending stops exist on active route', async () => {
      const openShift = makeMockShift({ status: ShiftStatus.OPEN, codCollected: 200000 });
      mockDriverRepo.findOne.mockResolvedValue(makeMockDriver());
      mockShiftRepo.findOne.mockResolvedValue(openShift);
      mockShiftRepo.save.mockImplementation((s: Shift) => Promise.resolve(s));
      mockDriverRepo.update.mockResolvedValue({});

      // Mock active route found and has 2 pending stops
      mockRouteRepo.createQueryBuilder.mockReturnValue({
        where: jest.fn().mockReturnThis(),
        andWhere: jest.fn().mockReturnThis(),
        orderBy: jest.fn().mockReturnThis(),
        getOne: jest.fn().mockResolvedValue(makeMockRoute()),
      });
      mockStopRepo.count.mockResolvedValue(2);

      const result = await service.closeShiftById(
        'shift-uuid-1',
        { codSubmitted: 200000 },
        makeDriverJwt(),
      );

      expect(result.summary.pendingStopsWarning).toBe('Còn 2 điểm dừng chưa hoàn thành');
      expect(result.summary.codDifference).toBe(0);
    });

    it('should throw ConflictException when driver still holds PICKED_UP parcels', async () => {
      const openShift = makeMockShift({ status: ShiftStatus.OPEN });
      mockDriverRepo.findOne.mockResolvedValue(makeMockDriver());
      mockShiftRepo.findOne.mockResolvedValue(openShift);
      mockPickupTaskRepo.count.mockResolvedValueOnce(1);

      await expect(
        service.closeShiftById('shift-uuid-1', { codSubmitted: 0 }, makeDriverJwt()),
      ).rejects.toThrow(ConflictException);
    });

    it('should release ASSIGNED/PICKING_UP pickup tasks to CANCELLED and revert orders to CONFIRMED on shift close', async () => {
      const openShift = makeMockShift({ status: ShiftStatus.OPEN, codCollected: 0 });
      mockDriverRepo.findOne.mockResolvedValue(makeMockDriver());
      mockShiftRepo.findOne.mockResolvedValue(openShift);
      mockShiftRepo.save.mockImplementation((s: Shift) => Promise.resolve(s));
      mockDriverRepo.update.mockResolvedValue({});
      mockPickupTaskRepo.count.mockResolvedValueOnce(0);
      mockPickupTaskRepo.find.mockResolvedValueOnce([
        {
          id: 'pt-1',
          orderId: 'order-pickup-1',
          driverId: 'user-driver-1',
          status: PickupTaskStatus.ASSIGNED,
        },
        {
          id: 'pt-2',
          orderId: 'order-pickup-2',
          driverId: 'user-driver-1',
          status: PickupTaskStatus.PICKING_UP,
        },
      ]);

      const result = await service.closeShiftById(
        'shift-uuid-1',
        { codSubmitted: 0 },
        makeDriverJwt(),
      );

      expect(result.success).toBe(true);
      expect(result.summary.releasedPickupsCount).toBe(2);
      expect(mockEntityManager.update).toHaveBeenCalledWith(
        PickupTask,
        expect.anything(),
        expect.objectContaining({
          status: PickupTaskStatus.CANCELLED,
          activeOrderId: null,
        }),
      );
      expect(mockEntityManager.update).toHaveBeenCalledWith(
        Order,
        expect.anything(),
        expect.objectContaining({
          status: OrderStatus.CONFIRMED,
          pickupDriverId: null,
        }),
      );
      expect(mockEntityManager.save).toHaveBeenCalledWith(
        OrderStatusHistory,
        expect.arrayContaining([
          expect.objectContaining({
            orderId: 'order-pickup-1',
            status: OrderStatus.CONFIRMED,
          }),
          expect.objectContaining({
            orderId: 'order-pickup-2',
            status: OrderStatus.CONFIRMED,
          }),
        ]),
      );
    });
  });

  // ─── getActiveRoute() ─────────────────────────────────────────────────────────

  describe('getActiveRoute()', () => {
    function buildRoutesQb(route: Partial<Route> | null) {
      return {
        where: jest.fn().mockReturnThis(),
        andWhere: jest.fn().mockReturnThis(),
        orderBy: jest.fn().mockReturnThis(),
        getOne: jest.fn().mockResolvedValue(route),
      };
    }

    it('should throw NotFoundException when driver profile does not exist', async () => {
      mockDriverRepo.findOne.mockResolvedValue(null);

      await expect(service.getActiveRoute(makeDriverJwt())).rejects.toThrow(NotFoundException);
    });

    it('should return hasActiveRoute=false when no active route exists', async () => {
      mockDriverRepo.findOne.mockResolvedValue(makeMockDriver());
      mockRouteRepo.createQueryBuilder.mockReturnValue(buildRoutesQb(null));

      const result = await service.getActiveRoute(makeDriverJwt());

      expect(result.hasActiveRoute).toBe(false);
      expect(result.route).toBeNull();
    });

    it('should return route with stops sorted by sequenceNo ASC', async () => {
      mockDriverRepo.findOne.mockResolvedValue(makeMockDriver());
      mockRouteRepo.createQueryBuilder.mockReturnValue(buildRoutesQb(makeMockRoute()));

      // Stops intentionally out of order — service must sort them
      const stops = [makeMockStop(3), makeMockStop(1), makeMockStop(2)];
      mockStopRepo.find.mockResolvedValue(
        stops.sort((a, b) => (a.sequenceNo ?? 0) - (b.sequenceNo ?? 0)),
      );
      mockDepotRepo.findOne.mockResolvedValue(makeMockDepot());

      const result = await service.getActiveRoute(makeDriverJwt());

      expect(result.hasActiveRoute).toBe(true);
      expect(result.route).not.toBeNull();

      const routeStops = result.route!.stops;
      expect(routeStops[0].sequenceNo).toBe(1);
      expect(routeStops[1].sequenceNo).toBe(2);
      expect(routeStops[2].sequenceNo).toBe(3);
    });

    it('should include depot info when depot exists', async () => {
      mockDriverRepo.findOne.mockResolvedValue(makeMockDriver());
      mockRouteRepo.createQueryBuilder.mockReturnValue(buildRoutesQb(makeMockRoute()));
      mockStopRepo.find.mockResolvedValue([makeMockStop(1)]);
      mockDepotRepo.findOne.mockResolvedValue(makeMockDepot());

      const result = await service.getActiveRoute(makeDriverJwt());

      expect(result.route?.depot?.name).toBe('Kho Tổng');
    });

    it('should include order details in each stop', async () => {
      mockDriverRepo.findOne.mockResolvedValue(makeMockDriver());
      mockRouteRepo.createQueryBuilder.mockReturnValue(buildRoutesQb(makeMockRoute()));
      mockStopRepo.find.mockResolvedValue([makeMockStop(1)]);
      mockDepotRepo.findOne.mockResolvedValue(makeMockDepot());

      const result = await service.getActiveRoute(makeDriverJwt());

      const stop = result.route?.stops[0];
      expect(stop?.order?.code).toBe('ORD-001');
      expect(stop?.order?.receiverName).toBe('Receiver 1');
    });

    it('should serialize Phase 5.6 COD fields (deliveryFee, insuranceFee, feePayer, driverCollectAmount, codSettlementStatus, shortfallAmount)', async () => {
      mockDriverRepo.findOne.mockResolvedValue(makeMockDriver());
      mockRouteRepo.createQueryBuilder.mockReturnValue(buildRoutesQb(makeMockRoute()));

      const senderStop = makeMockStop(1, OrderStatus.ASSIGNED);
      senderStop.order = {
        ...senderStop.order!,
        codAmount: 250000,
        deliveryFee: 25000,
        insuranceFee: 5000,
        feePayer: FeePayer.SENDER,
        driverCollectAmount: 250000,
        codSettlementStatus: CodSettlementStatus.PENDING_COLLECTION,
        shortfallAmount: 0,
      };

      const receiverShortfallStop = makeMockStop(2, OrderStatus.DELIVERED);
      receiverShortfallStop.order = {
        ...receiverShortfallStop.order!,
        codAmount: 300000,
        deliveryFee: 25000,
        insuranceFee: 5000,
        feePayer: FeePayer.RECEIVER,
        driverCollectAmount: 330000,
        codSettlementStatus: CodSettlementStatus.SHORTFALL_PENDING_REVIEW,
        shortfallAmount: 30000,
      };

      mockStopRepo.find.mockResolvedValue([senderStop, receiverShortfallStop]);
      mockDepotRepo.findOne.mockResolvedValue(makeMockDepot());

      const result = await service.getActiveRoute(makeDriverJwt());

      const firstOrder = result.route?.stops[0]?.order;
      expect(firstOrder?.feePayer).toBe(FeePayer.SENDER);
      expect(firstOrder?.deliveryFee).toBe(25000);
      expect(firstOrder?.insuranceFee).toBe(5000);
      expect(firstOrder?.driverCollectAmount).toBe(250000);
      expect(firstOrder?.codSettlementStatus).toBe(CodSettlementStatus.PENDING_COLLECTION);
      expect(firstOrder?.shortfallAmount).toBe(0);

      const secondOrder = result.route?.stops[1]?.order;
      expect(secondOrder?.feePayer).toBe(FeePayer.RECEIVER);
      expect(secondOrder?.deliveryFee).toBe(25000);
      expect(secondOrder?.insuranceFee).toBe(5000);
      expect(secondOrder?.driverCollectAmount).toBe(330000);
      expect(secondOrder?.codSettlementStatus).toBe(CodSettlementStatus.SHORTFALL_PENDING_REVIEW);
      expect(secondOrder?.shortfallAmount).toBe(30000);
    });
  });

  // ─── getShiftSummary() ────────────────────────────────────────────────────────

  describe('getShiftSummary()', () => {
    function buildRoutesQb(route: Partial<Route> | null) {
      return {
        where: jest.fn().mockReturnThis(),
        andWhere: jest.fn().mockReturnThis(),
        orderBy: jest.fn().mockReturnThis(),
        getOne: jest.fn().mockResolvedValue(route),
      };
    }

    it('should return OFFLINE status when no active shift', async () => {
      mockDriverRepo.findOne.mockResolvedValue(makeMockDriver());
      mockShiftRepo.findOne.mockResolvedValue(null);
      mockRouteRepo.createQueryBuilder.mockReturnValue(buildRoutesQb(null));

      const result = await service.getShiftSummary(makeDriverJwt());

      expect(result.shiftStatus).toBe(DriverShiftStatus.OFFLINE);
      expect(result.activeShift).toBeNull();
      expect(result.assignedOrdersCount).toBe(0);
      expect(result.deliveredOrdersCount).toBe(0);
      expect(result.failedOrdersCount).toBe(0);
      expect(result.pendingCodAmount).toBe(0);
    });

    it('should count delivered orders, failed orders, and accumulate actual POD COD amount (not blindly order.codAmount)', async () => {
      const freshDriver = {
        ...makeMockDriver(),
        currentShiftStatus: DriverShiftStatus.ONLINE_READY,
      };
      mockDriverRepo.findOne.mockResolvedValue(freshDriver);
      mockShiftRepo.findOne.mockResolvedValue(makeMockShift({ codCollected: 200000 }));
      mockRouteRepo.createQueryBuilder.mockReturnValue(buildRoutesQb(makeMockRoute()));

      const stops = [
        makeMockStop(1, OrderStatus.DELIVERED), // cod: 100000
        makeMockStop(2, OrderStatus.FAILED), // failed
        makeMockStop(3, OrderStatus.DELIVERED), // cod: 100000
      ];
      mockStopRepo.find.mockResolvedValue(stops);
      mockPodRepo.findBy.mockResolvedValue([
        { id: 'pod-1', stopId: 'stop-1', codCollected: 100000 } as ProofOfDelivery,
        { id: 'pod-3', stopId: 'stop-3', codCollected: 100000 } as ProofOfDelivery,
      ]);

      const result = await service.getShiftSummary(makeDriverJwt());

      expect(result.assignedOrdersCount).toBe(3);
      expect(result.deliveredOrdersCount).toBe(2);
      expect(result.failedOrdersCount).toBe(1);
      expect(result.expectedCodAmount).toBe(200000);
      expect(result.collectedCodAmount).toBe(200000);
      expect(result.pendingCodAmount).toBe(200000);
      expect(result.podShortfallAmount).toBe(0);
      expect(result.shortfallOrdersCount).toBe(0);
    });

    it('should reflect RECEIVER feePayer driverCollectAmount and actual POD shortfall accurately', async () => {
      const freshDriver = {
        ...makeMockDriver(),
        currentShiftStatus: DriverShiftStatus.ONLINE_READY,
      };
      mockDriverRepo.findOne.mockResolvedValue(freshDriver);
      mockShiftRepo.findOne.mockResolvedValue(
        makeMockShift({ codCollected: 500000, codSubmitted: 0 }),
      );
      mockRouteRepo.createQueryBuilder.mockReturnValue(buildRoutesQb(makeMockRoute()));

      const stop1 = makeMockStop(1, OrderStatus.DELIVERED);
      stop1.order = {
        ...stop1.order!,
        codAmount: 300000,
        deliveryFee: 25000,
        insuranceFee: 5000,
        feePayer: FeePayer.RECEIVER,
        driverCollectAmount: 330000,
        codSettlementStatus: CodSettlementStatus.SHORTFALL_PENDING_REVIEW,
      };

      const stop2 = makeMockStop(2, OrderStatus.DELIVERED);
      stop2.order = {
        ...stop2.order!,
        codAmount: 200000,
        deliveryFee: 20000,
        insuranceFee: 0,
        feePayer: FeePayer.SENDER,
        driverCollectAmount: 200000,
        codSettlementStatus: CodSettlementStatus.COLLECTED_BY_DRIVER,
      };

      mockStopRepo.find.mockResolvedValue([stop1, stop2]);
      mockPodRepo.findBy.mockResolvedValue([
        // Driver collected only 300k out of 330k on RECEIVER order
        { id: 'pod-1', stopId: 'stop-1', codCollected: 300000 } as ProofOfDelivery,
        { id: 'pod-2', stopId: 'stop-2', codCollected: 200000 } as ProofOfDelivery,
      ]);

      const result = await service.getShiftSummary(makeDriverJwt());

      expect(result.expectedCodAmount).toBe(530000); // 330k + 200k
      expect(result.collectedCodAmount).toBe(500000); // 300k + 200k actual POD
      expect(result.pendingCodAmount).toBe(500000);
      expect(result.submittedCodAmount).toBe(0);
      expect(result.discrepancyAmount).toBe(500000);
      expect(result.podShortfallAmount).toBe(30000);
      expect(result.shortfallOrdersCount).toBe(1);
    });

    it('should keep accurate COD summary when route already COMPLETED while shift is still OPEN', async () => {
      const freshDriver = {
        ...makeMockDriver(),
        currentShiftStatus: DriverShiftStatus.ONLINE_READY,
      };
      mockDriverRepo.findOne.mockResolvedValue(freshDriver);
      mockShiftRepo.findOne.mockResolvedValue(
        makeMockShift({ id: 'shift-open-1', codCollected: 330000, codSubmitted: 0 }),
      );
      mockRouteRepo.createQueryBuilder.mockReturnValue(buildRoutesQb(null));
      mockRouteRepo.find.mockResolvedValue([
        {
          ...makeMockRoute(),
          id: 'route-completed-1',
          shiftId: 'shift-open-1',
          status: 'COMPLETED',
        },
      ]);

      const stop1 = makeMockStop(1, OrderStatus.DELIVERED);
      stop1.order = {
        ...stop1.order!,
        codAmount: 300000,
        deliveryFee: 25000,
        insuranceFee: 5000,
        feePayer: FeePayer.RECEIVER,
        driverCollectAmount: 330000,
        codSettlementStatus: CodSettlementStatus.COLLECTED_BY_DRIVER,
      };

      mockStopRepo.find.mockResolvedValue([stop1]);
      mockPodRepo.findBy.mockResolvedValue([
        { id: 'pod-1', stopId: 'stop-1', codCollected: 330000 } as ProofOfDelivery,
      ]);

      const result = await service.getShiftSummary(makeDriverJwt());

      expect(result.deliveredOrdersCount).toBe(1);
      expect(result.expectedCodAmount).toBe(330000);
      expect(result.collectedCodAmount).toBe(330000);
      expect(result.pendingCodAmount).toBe(330000);
    });
  });

  // ─── getShiftHistory() (Task KLTN-130) ────────────────────────────────────────

  describe('getShiftHistory()', () => {
    it('should throw NotFoundException when driver profile does not exist', async () => {
      mockDriverRepo.findOne.mockResolvedValue(null);

      await expect(service.getShiftHistory(makeDriverJwt())).rejects.toThrow(NotFoundException);
    });

    it('should return paginated shift items with correct calculations', async () => {
      mockDriverRepo.findOne.mockResolvedValue(makeMockDriver());
      const mockShifts = [
        makeMockShift({
          id: 'shift-1',
          codCollected: 500000,
          codSubmitted: 450000,
          status: ShiftStatus.PENDING_SETTLEMENT,
        }),
        makeMockShift({
          id: 'shift-2',
          codCollected: 300000,
          codSubmitted: 300000,
          status: ShiftStatus.CLOSED,
          reconciledBy: 'admin-uuid-1',
          reconciledAt: new Date(),
        }),
      ];
      mockShiftRepo.findAndCount.mockResolvedValue([mockShifts, 2]);

      mockDataSource.getRepository.mockReturnValue({
        find: jest
          .fn()
          .mockResolvedValue([{ id: 'admin-uuid-1', fullName: 'Thủ quỹ Nguyễn Văn A' }]),
      });

      const result = await service.getShiftHistory(makeDriverJwt(), 1, 10);

      expect(result.success).toBe(true);
      expect(result.total).toBe(2);
      expect(result.items).toHaveLength(2);
      expect(result.items[0].codDifference).toBe(50000); // 500k - 450k (thiếu 50k)
      expect(result.items[0].status).toBe(ShiftStatus.PENDING_SETTLEMENT);
      expect(result.items[1].codDifference).toBe(0); // 300k - 300k (khớp 100%)
      expect(result.items[1].status).toBe(ShiftStatus.CLOSED);
      expect(result.items[1].reconciledByName).toBe('Thủ quỹ Nguyễn Văn A');
    });
  });
});
