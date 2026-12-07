import { BadRequestException, ConflictException, ForbiddenException } from '@nestjs/common';
import { DataSource, Repository } from 'typeorm';
import { PickupsService } from './pickups.service';
import { PickupTask, PickupTaskStatus } from '../entities/pickup-task.entity';
import { Order, OrderStatus, PickupMethod } from '../entities/order.entity';
import { OrderStatusHistory } from '../entities/order-status-history.entity';
import { Driver } from '../entities/driver.entity';
import { Depot } from '../entities/depot.entity';
import { User, UserRole, UserStatus } from '../entities/user.entity';
import { S3Service } from '../s3/s3.service';
import type { JwtPayload } from '../auth/interfaces/jwt-payload.interface';

function createMockQueryRunner() {
  const manager = {
    findOne: jest.fn(),
    create: jest.fn((_entity: unknown, dto: unknown) => dto),
    save: jest.fn((obj: unknown) => Promise.resolve(obj)),
  };
  return {
    connect: jest.fn().mockResolvedValue(undefined),
    startTransaction: jest.fn().mockResolvedValue(undefined),
    commitTransaction: jest.fn().mockResolvedValue(undefined),
    rollbackTransaction: jest.fn().mockResolvedValue(undefined),
    release: jest.fn().mockResolvedValue(undefined),
    manager,
  };
}

describe('PickupsService (Unit)', () => {
  let service: PickupsService;
  let queryRunner: ReturnType<typeof createMockQueryRunner>;
  let findOneTaskMock: jest.Mock;

  const dispatcher: JwtPayload = {
    sub: 'dispatcher-1',
    email: 'dispatcher@test.vn',
    role: UserRole.DISPATCHER,
  };

  beforeEach(() => {
    queryRunner = createMockQueryRunner();
    const dataSource = {
      createQueryRunner: jest.fn(() => queryRunner),
    } as unknown as DataSource;

    findOneTaskMock = jest.fn();
    const pickupTaskRepo = {
      findOne: findOneTaskMock,
    } as unknown as Repository<PickupTask>;

    const userRepo = {
      find: jest.fn().mockResolvedValue([]),
    } as unknown as Repository<User>;

    service = new PickupsService(
      dataSource,
      pickupTaskRepo,
      {} as Repository<Order>,
      {} as Repository<OrderStatusHistory>,
      {} as Repository<Driver>,
      {} as Repository<Depot>,
      userRepo,
      {
        getPresignedUrl: jest.fn(),
        uploadFile: jest.fn(),
        deleteFileWithRetry: jest.fn(),
      } as unknown as S3Service,
    );
  });

  it('confirmOrder transitions CREATED -> CONFIRMED and sets pickupDepotId', async () => {
    const order = {
      id: 'ord-1',
      code: 'SE-001',
      status: OrderStatus.CREATED,
      pickupDepotId: null,
      depotId: 'hub-1',
    };
    const hub = { id: 'hub-1', name: 'Hub Gò Vấp', regionId: 'reg-1' };

    queryRunner.manager.findOne.mockResolvedValueOnce(order).mockResolvedValueOnce(hub);

    const res = await service.confirmOrder('ord-1', { pickupDepotId: 'hub-1' }, dispatcher);

    expect(res.success).toBe(true);
    expect(order.status).toBe(OrderStatus.CONFIRMED);
    expect(order.pickupDepotId).toBe('hub-1');
    expect(queryRunner.commitTransaction).toHaveBeenCalledTimes(1);
  });

  it('assignPickup rejects DROP_OFF_AT_HUB orders with BadRequestException', async () => {
    queryRunner.manager.findOne.mockResolvedValueOnce({
      id: 'ord-drop',
      code: 'SE-DROP',
      status: OrderStatus.CONFIRMED,
      pickupMethod: PickupMethod.DROP_OFF_AT_HUB,
    });

    await expect(
      service.assignPickup({ orderId: 'ord-drop', driverId: 'drv-1' }, dispatcher),
    ).rejects.toThrow(BadRequestException);
    expect(queryRunner.rollbackTransaction).toHaveBeenCalledTimes(1);
  });

  it('assignPickup rejects duplicate active PickupTask with ConflictException', async () => {
    queryRunner.manager.findOne
      .mockResolvedValueOnce({
        id: 'ord-1',
        code: 'SE-001',
        status: OrderStatus.CONFIRMED,
        pickupMethod: PickupMethod.DOOR_PICKUP,
        pickupDepotId: 'hub-1',
      })
      .mockResolvedValueOnce({
        id: 'task-existing',
        activeOrderId: 'ord-1',
        status: PickupTaskStatus.ASSIGNED,
      });

    await expect(
      service.assignPickup({ orderId: 'ord-1', driverId: 'drv-1' }, dispatcher),
    ).rejects.toThrow(ConflictException);
    expect(queryRunner.rollbackTransaction).toHaveBeenCalledTimes(1);
  });

  it('assignPickup creates ASSIGNED task with activeOrderId = order.id and sets Order -> PICKUP_ASSIGNED', async () => {
    const order = {
      id: 'ord-1',
      code: 'SE-001',
      status: OrderStatus.CONFIRMED,
      pickupMethod: PickupMethod.DOOR_PICKUP,
      pickupDepotId: 'hub-1',
      pickupDriverId: null,
    };
    const driver = {
      userId: 'drv-1',
      licensePlate: '59A-12345',
      depotId: 'hub-1',
      depot: { id: 'hub-1', regionId: 'reg-1' },
    };
    const driverUser = { id: 'drv-1', fullName: 'Tài xế A', status: UserStatus.ACTIVE };
    const hub = { id: 'hub-1', name: 'Hub Gò Vấp', regionId: 'reg-1' };

    queryRunner.manager.findOne
      .mockResolvedValueOnce(order)
      .mockResolvedValueOnce(null)
      .mockResolvedValueOnce(null)
      .mockResolvedValueOnce(driver)
      .mockResolvedValueOnce(driverUser)
      .mockResolvedValueOnce(hub);

    findOneTaskMock.mockResolvedValueOnce({
      id: 'task-new',
      orderId: 'ord-1',
      activeOrderId: 'ord-1',
      driverId: 'drv-1',
      targetHubId: 'hub-1',
      status: PickupTaskStatus.ASSIGNED,
    });

    const res = await service.assignPickup({ orderId: 'ord-1', driverId: 'drv-1' }, dispatcher);

    expect(res.success).toBe(true);
    expect(order.status).toBe(OrderStatus.PICKUP_ASSIGNED);
    expect(order.pickupDriverId).toBe('drv-1');
    const savedTask = queryRunner.manager.save.mock.calls[0][0] as PickupTask;
    expect(savedTask.status).toBe(PickupTaskStatus.ASSIGNED);
    expect(savedTask.activeOrderId).toBe('ord-1');
    expect(queryRunner.commitTransaction).toHaveBeenCalledTimes(1);
  });

  it('driverHandoverHub transitions task to HANDOVER_PENDING while keeping Order at PICKED_UP', async () => {
    const order = { id: 'ord-1', status: OrderStatus.PICKED_UP };
    const task = {
      id: 'task-1',
      orderId: 'ord-1',
      activeOrderId: 'ord-1',
      driverId: 'drv-1',
      status: PickupTaskStatus.PICKED_UP,
      targetHub: { id: 'hub-1', name: 'Hub Gò Vấp' },
    };

    queryRunner.manager.findOne
      .mockResolvedValueOnce(task)
      .mockResolvedValueOnce(order)
      .mockResolvedValueOnce(task);

    findOneTaskMock.mockResolvedValueOnce({
      ...task,
      status: PickupTaskStatus.HANDOVER_PENDING,
    });

    const res = await service.driverHandoverHub('task-1', 'drv-1', {});

    expect(res.success).toBe(true);
    expect(task.status).toBe(PickupTaskStatus.HANDOVER_PENDING);
    expect(task.activeOrderId).toBe('ord-1');
    expect(order.status).toBe(OrderStatus.PICKED_UP);
    expect(queryRunner.commitTransaction).toHaveBeenCalledTimes(1);
  });

  it('driverFailPickup clears activeOrderId and reverts Order to CONFIRMED', async () => {
    const order = { id: 'ord-1', status: OrderStatus.PICKING_UP, pickupDriverId: 'drv-1' };
    const task = {
      id: 'task-1',
      orderId: 'ord-1',
      activeOrderId: 'ord-1',
      driverId: 'drv-1',
      status: PickupTaskStatus.PICKING_UP,
    };

    queryRunner.manager.findOne
      .mockResolvedValueOnce(task)
      .mockResolvedValueOnce(order)
      .mockResolvedValueOnce(task);

    findOneTaskMock.mockResolvedValueOnce({
      ...task,
      status: PickupTaskStatus.FAILED,
      activeOrderId: null,
      failureReason: 'Shop đóng cửa',
    });

    await service.driverFailPickup('task-1', 'drv-1', { failureReason: 'Shop đóng cửa' });

    expect(task.status).toBe(PickupTaskStatus.FAILED);
    expect(task.activeOrderId).toBeNull();
    expect(order.status).toBe(OrderStatus.CONFIRMED);
    expect(order.pickupDriverId).toBeNull();
  });

  it('driverStartPickup forbids another driver from accessing task', async () => {
    queryRunner.manager.findOne.mockResolvedValueOnce({
      id: 'task-1',
      orderId: 'ord-1',
      driverId: 'drv-other',
      status: PickupTaskStatus.ASSIGNED,
    });

    await expect(service.driverStartPickup('task-1', 'drv-1')).rejects.toThrow(ForbiddenException);
  });
});
