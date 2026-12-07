import { BadRequestException, ConflictException } from '@nestjs/common';
import type { Cache } from 'cache-manager';
import { DataSource, Repository } from 'typeorm';
import { PickupsService } from './pickups.service';
import { PickupTask } from '../entities/pickup-task.entity';
import { Order, OrderStatus, PickupMethod } from '../entities/order.entity';
import { OrderStatusHistory } from '../entities/order-status-history.entity';
import { Driver, DriverShiftStatus } from '../entities/driver.entity';
import { Depot } from '../entities/depot.entity';
import { User, UserRole, UserStatus } from '../entities/user.entity';
import { Zone } from '../entities/zone.entity';
import { ZoneDriver } from '../entities/zone-driver.entity';
import { S3Service } from '../s3/s3.service';
import { PureCvrpSolver } from '../vrp/pure-cvrp.solver';
import type { JwtPayload } from '../auth/interfaces/jwt-payload.interface';

// Force deterministic Haversine fallback in unit tests (no live OSRM HTTP calls)
global.fetch = jest.fn().mockRejectedValue(new Error('OSRM mocked offline'));

const DISPATCHER: JwtPayload = {
  sub: 'disp-1',
  email: 'disp@smartexpress.vn',
  role: UserRole.DISPATCHER,
};

const HUB_GO_VAP = {
  id: 'hub-gv',
  name: 'Hub 01 - Gò Vấp',
  address: '12 Nguyễn Văn Bảo, Gò Vấp',
  regionId: 'reg-hcm',
  latitude: 10.8222,
  longitude: 106.6875,
} as Depot;

// Simple GeoJSON Polygon covering Gò Vấp (lat 10.80..10.86, lng 106.64..106.71)
const ZONE_GO_VAP_GEOJSON = JSON.stringify({
  type: 'Polygon',
  coordinates: [
    [
      [106.64, 10.8],
      [106.71, 10.8],
      [106.71, 10.86],
      [106.64, 10.86],
      [106.64, 10.8],
    ],
  ],
});

// Simple GeoJSON Polygon covering Quận 1 (lat 10.75..10.79, lng 106.68..106.72)
const ZONE_Q1_GEOJSON = JSON.stringify({
  type: 'Polygon',
  coordinates: [
    [
      [106.68, 10.75],
      [106.72, 10.75],
      [106.72, 10.79],
      [106.68, 10.79],
      [106.68, 10.75],
    ],
  ],
});

function makeOrder(overrides: Partial<Order> = {}): Order {
  return {
    id: overrides.id ?? 'ord-1',
    code: overrides.code ?? 'SE-001',
    status: overrides.status ?? OrderStatus.CONFIRMED,
    pickupMethod: overrides.pickupMethod ?? PickupMethod.DOOR_PICKUP,
    pickupDepotId: overrides.pickupDepotId ?? HUB_GO_VAP.id,
    depotId: overrides.depotId ?? HUB_GO_VAP.id,
    customerId: overrides.customerId ?? 'shop-1',
    senderName: overrides.senderName ?? 'Shop Thời Trang A',
    senderPhone: overrides.senderPhone ?? '0909000111',
    pickupAddress: overrides.pickupAddress ?? '12 Nguyễn Văn Bảo, Gò Vấp',
    pickupLatitude: overrides.pickupLatitude !== undefined ? overrides.pickupLatitude : 10.825,
    pickupLongitude: overrides.pickupLongitude !== undefined ? overrides.pickupLongitude : 106.685,
    weightKg: overrides.weightKg !== undefined ? overrides.weightKg : 5,
    volumeM3: overrides.volumeM3 !== undefined ? overrides.volumeM3 : 0.01,
    codAmount: overrides.codAmount ?? 150000,
    itemName: overrides.itemName ?? 'Quần áo',
    ...overrides,
  } as Order;
}

function makeDriver(overrides: Partial<Driver> = {}): Driver {
  return {
    userId: overrides.userId ?? 'drv-1',
    licensePlate: overrides.licensePlate ?? '59A-11111',
    vehicleType: overrides.vehicleType ?? 'MOTORBIKE',
    maxWeightKg: overrides.maxWeightKg !== undefined ? overrides.maxWeightKg : 50,
    maxVolumeM3: overrides.maxVolumeM3 !== undefined ? overrides.maxVolumeM3 : 1.0,
    currentShiftStatus: overrides.currentShiftStatus ?? DriverShiftStatus.ONLINE_READY,
    depotId: overrides.depotId ?? HUB_GO_VAP.id,
    depot: overrides.depot ?? HUB_GO_VAP,
    ...overrides,
  } as Driver;
}

function makeUser(id: string, fullName: string, status: UserStatus = UserStatus.ACTIVE): User {
  return {
    id,
    fullName,
    phone: '0901234567',
    status,
    role: UserRole.DRIVER,
  } as User;
}

function createLoadQbMock(
  rows: Array<{
    driverId: string;
    activePickupCount: string;
    currentPickupWeightKg: string;
    currentPickupVolumeM3: string;
  }>,
) {
  const qb: Record<string, jest.Mock> = {};
  const chain = () => qb;
  qb.innerJoin = jest.fn(chain);
  qb.select = jest.fn(chain);
  qb.addSelect = jest.fn(chain);
  qb.where = jest.fn(chain);
  qb.andWhere = jest.fn(chain);
  qb.groupBy = jest.fn(chain);
  qb.getRawMany = jest.fn().mockResolvedValue(rows);
  return qb;
}

describe('PickupsService – Capacity Control & First-Mile VRP Auto-Dispatch', () => {
  const buildService = (opts: {
    orders?: Order[];
    drivers?: Driver[];
    users?: User[];
    depots?: Depot[];
    zones?: Zone[];
    zoneDrivers?: ZoneDriver[];
    activeTasks?: PickupTask[];
    loadRows?: Array<{
      driverId: string;
      activePickupCount: string;
      currentPickupWeightKg: string;
      currentPickupVolumeM3: string;
    }>;
    queryRunner?: unknown;
    cacheDel?: jest.Mock;
  }) => {
    const orders = opts.orders ?? [];
    const drivers = opts.drivers ?? [];
    const users = opts.users ?? [];
    const depots = opts.depots ?? [HUB_GO_VAP];
    const zones = opts.zones ?? [];
    const zoneDrivers = opts.zoneDrivers ?? [];
    const activeTasks = opts.activeTasks ?? [];
    const loadQb = createLoadQbMock(opts.loadRows ?? []);

    const orderQb: Record<string, jest.Mock> = {};
    orderQb.leftJoinAndSelect = jest.fn(() => orderQb);
    orderQb.where = jest.fn(() => orderQb);
    orderQb.andWhere = jest.fn(() => orderQb);
    orderQb.orderBy = jest.fn(() => orderQb);
    orderQb.getMany = jest.fn().mockResolvedValue(orders);

    const orderRepo = {
      find: jest.fn().mockResolvedValue(orders),
      createQueryBuilder: jest.fn(() => orderQb),
    } as unknown as Repository<Order>;

    const pickupTaskRepo = {
      find: jest.fn().mockResolvedValue(activeTasks),
      findOne: jest.fn().mockResolvedValue(null),
      createQueryBuilder: jest.fn(() => loadQb),
    } as unknown as Repository<PickupTask>;

    const driverRepo = {
      find: jest.fn().mockResolvedValue(drivers),
    } as unknown as Repository<Driver>;

    const depotRepo = {
      findOne: jest.fn(({ where }: { where: { id: string } }) =>
        Promise.resolve(depots.find((d) => d.id === where.id) ?? null),
      ),
    } as unknown as Repository<Depot>;

    const userRepo = {
      find: jest.fn().mockResolvedValue(users),
    } as unknown as Repository<User>;

    const zoneRepo = {
      find: jest.fn().mockResolvedValue(zones),
    } as unknown as Repository<Zone>;

    const zoneDriverRepo = {
      find: jest.fn().mockResolvedValue(zoneDrivers),
    } as unknown as Repository<ZoneDriver>;

    const dataSource = {
      createQueryRunner: jest.fn(() => opts.queryRunner),
    } as unknown as DataSource;

    const cacheManager = opts.cacheDel ? ({ del: opts.cacheDel } as unknown as Cache) : undefined;

    return new PickupsService(
      dataSource,
      pickupTaskRepo,
      orderRepo,
      {} as Repository<OrderStatusHistory>,
      driverRepo,
      depotRepo,
      userRepo,
      {
        getPresignedUrl: jest.fn(),
        uploadFile: jest.fn(),
        deleteFileWithRetry: jest.fn(),
      } as unknown as S3Service,
      cacheManager,
      zoneRepo,
      zoneDriverRepo,
      new PureCvrpSolver(),
    );
  };

  describe('assignPickup() real-time capacity enforcement', () => {
    it('throws 409 ConflictException when order weight exceeds driver remaining weight capacity', async () => {
      const order = makeOrder({ id: 'ord-heavy', code: 'SE-HEAVY', weightKg: 15 });
      const driver = makeDriver({ userId: 'drv-1', maxWeightKg: 50, maxVolumeM3: 1.0 });
      const driverUser = makeUser('drv-1', 'Nguyễn Văn Tài');

      // Driver already holds 40kg of active pickup tasks -> only 10kg remaining
      const loadQb = createLoadQbMock([
        {
          driverId: 'drv-1',
          activePickupCount: '4',
          currentPickupWeightKg: '40',
          currentPickupVolumeM3: '0.2',
        },
      ]);

      const driverLockQb = {
        setLock: jest.fn().mockReturnThis(),
        where: jest.fn().mockReturnThis(),
        getOne: jest.fn().mockResolvedValue(driver),
      };

      const queryRunner = {
        connect: jest.fn().mockResolvedValue(undefined),
        startTransaction: jest.fn().mockResolvedValue(undefined),
        commitTransaction: jest.fn().mockResolvedValue(undefined),
        rollbackTransaction: jest.fn().mockResolvedValue(undefined),
        release: jest.fn().mockResolvedValue(undefined),
        manager: {
          findOne: jest
            .fn()
            .mockResolvedValueOnce(order) // Order
            .mockResolvedValueOnce(null) // active PickupTask
            .mockResolvedValueOnce(driver) // Driver
            .mockResolvedValueOnce(driverUser) // User
            .mockResolvedValueOnce(HUB_GO_VAP), // Depot
          createQueryBuilder: jest.fn((entity: unknown) => {
            if (entity === Driver) return driverLockQb;
            return loadQb;
          }),
          create: jest.fn((_e: unknown, dto: unknown) => dto),
          save: jest.fn((obj: unknown) => Promise.resolve(obj)),
        },
      };

      const service = buildService({ queryRunner });

      await expect(
        service.assignPickup({ orderId: order.id, driverId: driver.userId }, DISPATCHER),
      ).rejects.toThrow(ConflictException);
      expect(queryRunner.rollbackTransaction).toHaveBeenCalledTimes(1);
      expect(queryRunner.commitTransaction).not.toHaveBeenCalled();
    });
  });

  describe('findAvailableDrivers()', () => {
    it('returns real-time remaining capacity, prefers matching Zone driver, and flags BUSY/overweight drivers', async () => {
      const zGoVap = {
        id: 'zone-gv',
        name: 'Zone Gò Vấp',
        boundaryGeoJson: ZONE_GO_VAP_GEOJSON,
      } as Zone;
      const dZone = makeDriver({
        userId: 'drv-zone',
        maxWeightKg: 50,
        currentShiftStatus: DriverShiftStatus.ONLINE_READY,
      });
      const dBusy = makeDriver({
        userId: 'drv-busy',
        maxWeightKg: 50,
        currentShiftStatus: DriverShiftStatus.BUSY,
      });
      const dFull = makeDriver({
        userId: 'drv-full',
        maxWeightKg: 20,
        currentShiftStatus: DriverShiftStatus.ONLINE_READY,
      });

      const service = buildService({
        drivers: [dBusy, dFull, dZone],
        users: [
          makeUser('drv-zone', 'Tài xế Gò Vấp'),
          makeUser('drv-busy', 'Tài xế Đang Bận'),
          makeUser('drv-full', 'Tài xế Đầy Tải'),
        ],
        zones: [zGoVap],
        zoneDrivers: [{ zoneId: 'zone-gv', driverId: 'drv-zone' } as ZoneDriver],
        loadRows: [
          {
            driverId: 'drv-zone',
            activePickupCount: '2',
            currentPickupWeightKg: '10',
            currentPickupVolumeM3: '0.05',
          },
          {
            driverId: 'drv-full',
            activePickupCount: '3',
            currentPickupWeightKg: '18',
            currentPickupVolumeM3: '0.1',
          },
        ],
      });

      const res = await service.findAvailableDrivers({
        depotId: HUB_GO_VAP.id,
        pickupLat: 10.825,
        pickupLng: 106.685,
        weightKg: 10,
      });

      expect(res.detectedZone?.id).toBe('zone-gv');
      expect(res.availableCount).toBe(1);
      expect(res.data[0].userId).toBe('drv-zone');
      expect(res.data[0].isPreferredZone).toBe(true);
      expect(res.data[0].remainingWeightKg).toBe(40);
      expect(res.data[0].canAccept).toBe(true);

      const busyItem = res.data.find((d) => d.userId === 'drv-busy')!;
      expect(busyItem.canAccept).toBe(false);
      expect(busyItem.unavailableReason).toContain('BUSY');

      const fullItem = res.data.find((d) => d.userId === 'drv-full')!;
      expect(fullItem.canAccept).toBe(false);
      expect(fullItem.remainingWeightKg).toBe(2);
      expect(fullItem.unavailableReason).toContain('Không đủ tải trọng');
    });
  });

  describe('autoAssignPreview()', () => {
    it('groups multiple orders from the same Shop into 1 stop and prioritizes matching Zone driver', async () => {
      const zGoVap = {
        id: 'zone-gv',
        name: 'Zone Gò Vấp',
        boundaryGeoJson: ZONE_GO_VAP_GEOJSON,
      } as Zone;
      const zQ1 = { id: 'zone-q1', name: 'Zone Quận 1', boundaryGeoJson: ZONE_Q1_GEOJSON } as Zone;

      // 3 orders at the exact same Shop in Gò Vấp (within 20m)
      const o1 = makeOrder({
        id: 'o1',
        code: 'SE-1',
        weightKg: 4,
        pickupLatitude: 10.825,
        pickupLongitude: 106.685,
      });
      const o2 = makeOrder({
        id: 'o2',
        code: 'SE-2',
        weightKg: 6,
        pickupLatitude: 10.8251,
        pickupLongitude: 106.685,
      });
      const o3 = makeOrder({
        id: 'o3',
        code: 'SE-3',
        weightKg: 5,
        pickupLatitude: 10.825,
        pickupLongitude: 106.6851,
      });

      const dGoVap = makeDriver({ userId: 'drv-gv', maxWeightKg: 50 });
      const dQ1 = makeDriver({ userId: 'drv-q1', maxWeightKg: 80 });

      const service = buildService({
        orders: [o1, o2, o3],
        drivers: [dQ1, dGoVap],
        users: [makeUser('drv-gv', 'Tài xế Gò Vấp'), makeUser('drv-q1', 'Tài xế Quận 1')],
        zones: [zGoVap, zQ1],
        zoneDrivers: [
          { zoneId: 'zone-gv', driverId: 'drv-gv' } as ZoneDriver,
          { zoneId: 'zone-q1', driverId: 'drv-q1' } as ZoneDriver,
        ],
      });

      const res = await service.autoAssignPreview({ depotId: HUB_GO_VAP.id });

      expect(res.summary.totalOrders).toBe(3);
      expect(res.summary.assignedOrdersCount).toBe(3);
      expect(res.summary.unassignedOrdersCount).toBe(0);
      expect(res.plans).toHaveLength(1);
      // Must pick Zone Gò Vấp driver even though Q1 driver has larger capacity
      expect(res.plans[0].driverId).toBe('drv-gv');
      // All 3 orders grouped into 1 Shop stop!
      expect(res.plans[0].stops).toHaveLength(1);
      expect(res.plans[0].stops[0].orders).toHaveLength(3);
      expect(res.plans[0].stops[0].totalWeightKg).toBe(15);
      expect(res.plans[0].addedWeightKg).toBe(15);
      expect(res.plans[0].matchedZoneNames).toContain('Zone Gò Vấp');
    });

    it('sub-batches an oversized Shop across multiple vehicles without dropping feasible orders', async () => {
      // Same Shop has 4 orders x 12kg = 48kg, while each of 2 drivers only has 30kg remaining
      const orders = [
        makeOrder({ id: 'b1', code: 'SE-B1', weightKg: 12 }),
        makeOrder({ id: 'b2', code: 'SE-B2', weightKg: 12 }),
        makeOrder({ id: 'b3', code: 'SE-B3', weightKg: 12 }),
        makeOrder({ id: 'b4', code: 'SE-B4', weightKg: 12 }),
      ];

      const d1 = makeDriver({ userId: 'drv-1', maxWeightKg: 30, maxVolumeM3: 2 });
      const d2 = makeDriver({ userId: 'drv-2', maxWeightKg: 30, maxVolumeM3: 2 });

      const service = buildService({
        orders,
        drivers: [d1, d2],
        users: [makeUser('drv-1', 'Tài xế 1'), makeUser('drv-2', 'Tài xế 2')],
      });

      const res = await service.autoAssignPreview({ depotId: HUB_GO_VAP.id });

      expect(res.summary.assignedOrdersCount).toBe(4);
      expect(res.summary.unassignedOrdersCount).toBe(0);
      expect(res.plans).toHaveLength(2);
      for (const plan of res.plans) {
        expect(plan.projectedWeightKg).toBeLessThanOrEqual(plan.maxWeightKg);
        expect(plan.totalOrdersCount).toBe(2);
        expect(plan.addedWeightKg).toBe(24);
      }
    });

    it('pushes orders missing coordinates or exceeding max capacity into unassignedOrders with reasons', async () => {
      const okOrder = makeOrder({ id: 'ok-1', code: 'SE-OK', weightKg: 5 });
      const noCoordOrder = makeOrder({
        id: 'no-gps',
        code: 'SE-NOGPS',
        weightKg: 3,
        pickupLatitude: null,
        pickupLongitude: null,
      });
      const tooHeavyOrder = makeOrder({
        id: 'huge-1',
        code: 'SE-HUGE',
        weightKg: 120,
      });

      const d1 = makeDriver({ userId: 'drv-1', maxWeightKg: 40 });

      const service = buildService({
        orders: [okOrder, noCoordOrder, tooHeavyOrder],
        drivers: [d1],
        users: [makeUser('drv-1', 'Tài xế 1')],
      });

      const res = await service.autoAssignPreview({ depotId: HUB_GO_VAP.id });

      expect(res.summary.assignedOrdersCount).toBe(1);
      expect(res.summary.unassignedOrdersCount).toBe(2);

      const noGpsReason = res.unassignedOrders.find((u) => u.orderId === 'no-gps');
      expect(noGpsReason?.reason).toContain('tọa độ');

      const hugeReason = res.unassignedOrders.find((u) => u.orderId === 'huge-1');
      expect(hugeReason?.reason).toContain('vượt quá tải trọng');
    });
  });

  describe('autoAssignCommit()', () => {
    const buildCommitQueryRunner = (opts: {
      lockedOrders: Order[];
      activeTasks?: PickupTask[];
      lockedDrivers: Driver[];
      driverUsers: User[];
      depots: Depot[];
      loadRows?: Array<{
        driverId: string;
        activePickupCount: string;
        currentPickupWeightKg: string;
        currentPickupVolumeM3: string;
      }>;
    }) => {
      const loadQb = createLoadQbMock(opts.loadRows ?? []);
      const makeListQb = (list: unknown[]) => ({
        setLock: jest.fn().mockReturnThis(),
        where: jest.fn().mockReturnThis(),
        orderBy: jest.fn().mockReturnThis(),
        getMany: jest.fn().mockResolvedValue(list),
      });

      let pickupTaskQbCall = 0;
      return {
        connect: jest.fn().mockResolvedValue(undefined),
        startTransaction: jest.fn().mockResolvedValue(undefined),
        commitTransaction: jest.fn().mockResolvedValue(undefined),
        rollbackTransaction: jest.fn().mockResolvedValue(undefined),
        release: jest.fn().mockResolvedValue(undefined),
        manager: {
          createQueryBuilder: jest.fn((entity: unknown) => {
            if (entity === Order) return makeListQb(opts.lockedOrders);
            if (entity === Driver) return makeListQb(opts.lockedDrivers);
            if (entity === PickupTask) {
              pickupTaskQbCall++;
              // 1st call checks existing activeOrderId tasks, 2nd call aggregates driver pickup load
              return pickupTaskQbCall === 1 ? makeListQb(opts.activeTasks ?? []) : loadQb;
            }
            return loadQb;
          }),
          find: jest.fn((entity: unknown) => {
            if (entity === User) return Promise.resolve(opts.driverUsers);
            if (entity === Depot) return Promise.resolve(opts.depots);
            return Promise.resolve([]);
          }),
          create: jest.fn((_e: unknown, dto: unknown) => dto),
          save: jest.fn((_e: unknown, objs: unknown) => Promise.resolve(objs)),
        },
      };
    };

    it('atomically creates PickupTasks, transitions Orders to PICKUP_ASSIGNED, writes histories, and invalidates cache', async () => {
      const o1 = makeOrder({ id: 'o1', code: 'SE-1', weightKg: 8 });
      const o2 = makeOrder({ id: 'o2', code: 'SE-2', weightKg: 7 });
      const d1 = makeDriver({ userId: 'drv-1', maxWeightKg: 50 });
      const u1 = makeUser('drv-1', 'Tài xế A');

      const queryRunner = buildCommitQueryRunner({
        lockedOrders: [o1, o2],
        lockedDrivers: [d1],
        driverUsers: [u1],
        depots: [HUB_GO_VAP],
      });
      const cacheDel = jest.fn().mockResolvedValue(undefined);
      const service = buildService({ queryRunner, cacheDel });

      const res = await service.autoAssignCommit(
        {
          depotId: HUB_GO_VAP.id,
          assignments: [{ driverId: 'drv-1', orderIds: ['o1', 'o2'] }],
        },
        DISPATCHER,
      );

      expect(res.success).toBe(true);
      expect(res.totalAssignedOrders).toBe(2);
      expect(res.createdTasksCount).toBe(2);
      expect(o1.status).toBe(OrderStatus.PICKUP_ASSIGNED);
      expect(o2.status).toBe(OrderStatus.PICKUP_ASSIGNED);
      expect(o1.pickupDriverId).toBe('drv-1');
      expect(queryRunner.commitTransaction).toHaveBeenCalledTimes(1);
      expect(cacheDel).toHaveBeenCalledWith('dashboard_stats');
    });

    it('rejects duplicate orderId in payload with BadRequestException', async () => {
      const service = buildService({});
      await expect(
        service.autoAssignCommit(
          {
            assignments: [
              { driverId: 'drv-1', orderIds: ['o1'] },
              { driverId: 'drv-2', orderIds: ['o1'] },
            ],
          },
          DISPATCHER,
        ),
      ).rejects.toThrow(BadRequestException);
    });

    it('throws 409 ConflictException if an order already changed from CONFIRMED before commit', async () => {
      const o1 = makeOrder({ id: 'o1', code: 'SE-1', status: OrderStatus.PICKUP_ASSIGNED });
      const d1 = makeDriver({ userId: 'drv-1', maxWeightKg: 50 });
      const queryRunner = buildCommitQueryRunner({
        lockedOrders: [o1],
        lockedDrivers: [d1],
        driverUsers: [makeUser('drv-1', 'Tài xế A')],
        depots: [HUB_GO_VAP],
      });

      const service = buildService({ queryRunner });
      await expect(
        service.autoAssignCommit(
          { assignments: [{ driverId: 'drv-1', orderIds: ['o1'] }] },
          DISPATCHER,
        ),
      ).rejects.toThrow(ConflictException);
      expect(queryRunner.rollbackTransaction).toHaveBeenCalledTimes(1);
    });

    it('throws 409 ConflictException if driver remaining capacity is exceeded at commit time', async () => {
      const o1 = makeOrder({ id: 'o1', code: 'SE-1', weightKg: 20 });
      const o2 = makeOrder({ id: 'o2', code: 'SE-2', weightKg: 15 });
      const d1 = makeDriver({ userId: 'drv-1', maxWeightKg: 40 });
      const queryRunner = buildCommitQueryRunner({
        lockedOrders: [o1, o2],
        lockedDrivers: [d1],
        driverUsers: [makeUser('drv-1', 'Tài xế A')],
        depots: [HUB_GO_VAP],
        // Driver already took 15kg -> only 25kg remaining, but commit asks for 35kg
        loadRows: [
          {
            driverId: 'drv-1',
            activePickupCount: '2',
            currentPickupWeightKg: '15',
            currentPickupVolumeM3: '0.1',
          },
        ],
      });

      const service = buildService({ queryRunner });
      await expect(
        service.autoAssignCommit(
          { assignments: [{ driverId: 'drv-1', orderIds: ['o1', 'o2'] }] },
          DISPATCHER,
        ),
      ).rejects.toThrow(ConflictException);
      expect(queryRunner.rollbackTransaction).toHaveBeenCalledTimes(1);
    });
  });
});
