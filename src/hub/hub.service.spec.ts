import { BadRequestException, ConflictException } from '@nestjs/common';
import { DataSource, Repository } from 'typeorm';
import { HubService } from './hub.service';
import { Order, OrderStatus, PickupMethod } from '../entities/order.entity';
import { PickupTask, PickupTaskStatus } from '../entities/pickup-task.entity';
import { OrderStatusHistory } from '../entities/order-status-history.entity';
import { Depot } from '../entities/depot.entity';
import { Zone } from '../entities/zone.entity';
import { User, UserRole } from '../entities/user.entity';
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

describe('HubService (Unit)', () => {
  let service: HubService;
  let queryRunner: ReturnType<typeof createMockQueryRunner>;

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

    service = new HubService(
      dataSource,
      {} as Repository<Order>,
      {} as Repository<PickupTask>,
      {} as Repository<OrderStatusHistory>,
      {} as Repository<Depot>,
      {} as Repository<Zone>,
      { find: jest.fn().mockResolvedValue([]) } as unknown as Repository<User>,
    );
  });

  it('scanInbound atomically sets PickupTask -> COMPLETED (activeOrderId=NULL) & Order -> AT_HUB', async () => {
    const hub = { id: 'hub-1', name: 'Hub Gò Vấp', regionId: 'reg-hcm' };
    const order = {
      id: 'ord-1',
      code: 'SE-100',
      status: OrderStatus.PICKED_UP,
      pickupMethod: PickupMethod.DOOR_PICKUP,
      pickupDepotId: 'hub-1',
    };
    const task = {
      id: 'task-1',
      orderId: 'ord-1',
      activeOrderId: 'ord-1',
      targetHubId: 'hub-1',
      status: PickupTaskStatus.HANDOVER_PENDING,
    };

    queryRunner.manager.findOne
      .mockResolvedValueOnce(hub)
      .mockResolvedValueOnce(order)
      .mockResolvedValueOnce(task);

    const res = await service.scanInbound({ orderCode: 'SE-100', hubId: 'hub-1' }, dispatcher);

    expect(res.success).toBe(true);
    expect(task.status).toBe(PickupTaskStatus.COMPLETED);
    expect(task.activeOrderId).toBeNull();
    expect(order.status).toBe(OrderStatus.AT_HUB);
    expect(queryRunner.commitTransaction).toHaveBeenCalledTimes(1);
  });

  it('scanInbound rejects when task is still PICKED_UP (not HANDOVER_PENDING)', async () => {
    queryRunner.manager.findOne
      .mockResolvedValueOnce({ id: 'hub-1', name: 'Hub Gò Vấp' })
      .mockResolvedValueOnce({
        id: 'ord-1',
        code: 'SE-100',
        status: OrderStatus.PICKED_UP,
        pickupMethod: PickupMethod.DOOR_PICKUP,
      })
      .mockResolvedValueOnce({
        id: 'task-1',
        activeOrderId: 'ord-1',
        targetHubId: 'hub-1',
        status: PickupTaskStatus.PICKED_UP,
      });

    await expect(
      service.scanInbound({ orderCode: 'SE-100', hubId: 'hub-1' }, dispatcher),
    ).rejects.toThrow(ConflictException);
  });

  it('scanInbound rejects wrong target Hub with BadRequestException', async () => {
    queryRunner.manager.findOne
      .mockResolvedValueOnce({ id: 'hub-2', name: 'Hub Bình Thạnh' })
      .mockResolvedValueOnce({
        id: 'ord-1',
        code: 'SE-100',
        status: OrderStatus.PICKED_UP,
        pickupMethod: PickupMethod.DOOR_PICKUP,
      })
      .mockResolvedValueOnce({
        id: 'task-1',
        activeOrderId: 'ord-1',
        targetHubId: 'hub-1',
        status: PickupTaskStatus.HANDOVER_PENDING,
      })
      .mockResolvedValueOnce({ id: 'hub-1', name: 'Hub Gò Vấp' });

    await expect(
      service.scanInbound({ orderCode: 'SE-100', hubId: 'hub-2' }, dispatcher),
    ).rejects.toThrow(BadRequestException);
  });

  it('sortReady transitions AT_HUB -> NEW when physical Hub equals deliveryDepot', async () => {
    const order = {
      id: 'ord-1',
      code: 'SE-100',
      status: OrderStatus.AT_HUB,
      pickupDepotId: 'hub-1',
      currentDepotId: 'hub-1',
      depotId: 'hub-1',
      zoneId: null,
    };
    const deliveryDepot = { id: 'hub-1', name: 'Hub Gò Vấp', regionId: 'reg-hcm' };

    queryRunner.manager.findOne
      .mockResolvedValueOnce(order)
      .mockResolvedValueOnce(null)
      .mockResolvedValueOnce(deliveryDepot);

    const res = await service.sortReady(
      { orderId: 'ord-1', deliveryDepotId: 'hub-1' },
      { ...dispatcher, depotId: 'hub-1' },
    );

    expect(res.success).toBe(true);
    expect(res.requiresTransfer).toBe(false);
    expect(order.status).toBe(OrderStatus.NEW);
    expect(order.depotId).toBe('hub-1');
    expect(order.currentDepotId).toBe('hub-1');
    expect(queryRunner.commitTransaction).toHaveBeenCalledTimes(1);
  });

  it('sortReady transitions AT_HUB -> READY_FOR_TRANSFER when deliveryDepot differs from physical Hub (including cross-region)', async () => {
    const order = {
      id: 'ord-2',
      code: 'SE-200',
      status: OrderStatus.AT_HUB,
      pickupDepotId: 'hub-hcm',
      currentDepotId: 'hub-hcm',
      depotId: 'hub-hn',
      zoneId: null,
    };
    const deliveryDepot = { id: 'hub-hn', name: 'Hub Hà Nội', regionId: 'reg-north' };
    const currentHub = { id: 'hub-hcm', name: 'Hub Gò Vấp', regionId: 'reg-south' };

    queryRunner.manager.findOne
      .mockResolvedValueOnce(order)
      .mockResolvedValueOnce(null)
      .mockResolvedValueOnce(deliveryDepot)
      .mockResolvedValueOnce(currentHub);

    const res = await service.sortReady(
      { orderId: 'ord-2', deliveryDepotId: 'hub-hn' },
      { ...dispatcher, depotId: 'hub-hcm' },
    );

    expect(res.success).toBe(true);
    expect(res.requiresTransfer).toBe(true);
    expect(order.status).toBe(OrderStatus.READY_FOR_TRANSFER);
    expect(order.depotId).toBe('hub-hn');
    expect(order.currentDepotId).toBe('hub-hcm');
    expect(queryRunner.commitTransaction).toHaveBeenCalledTimes(1);
  });
});
