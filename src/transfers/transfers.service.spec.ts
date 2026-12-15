import { BadRequestException, ConflictException } from '@nestjs/common';
import { DataSource, Repository } from 'typeorm';
import { TransfersService } from './transfers.service';
import {
  HubTransfer,
  HubTransferDirection,
  HubTransferStatus,
} from '../entities/hub-transfer.entity';
import { HubTransferItem } from '../entities/hub-transfer-item.entity';
import { Order, OrderStatus } from '../entities/order.entity';
import { Depot } from '../entities/depot.entity';
import { UserRole } from '../entities/user.entity';
import type { JwtPayload } from '../auth/interfaces/jwt-payload.interface';

describe('TransfersService (Unit)', () => {
  let service: TransfersService;
  let mockManager: {
    findOne: jest.Mock;
    find: jest.Mock;
    create: jest.Mock;
    save: jest.Mock;
  };
  let transferRepo: { findOne: jest.Mock };
  let itemRepo: { find: jest.Mock };
  let orderRepo: { find: jest.Mock };

  const dispatcher: JwtPayload = {
    sub: 'dispatcher-1',
    email: 'dispatcher@smartexpress.vn',
    role: UserRole.DISPATCHER,
  };

  const hubHcm = {
    id: 'hub-hcm',
    name: 'Hub 01 - Gò Vấp',
    regionId: 'region-south',
    address: 'TP.HCM',
  } as Depot;

  const hubHn = {
    id: 'hub-hn',
    name: 'Hub Hà Nội - Cầu Giấy',
    regionId: 'region-north',
    address: 'Hà Nội',
  } as Depot;

  beforeEach(() => {
    mockManager = {
      findOne: jest.fn(),
      find: jest.fn(),
      create: jest.fn((_entity: unknown, dto: unknown) => dto),
      save: jest.fn((_entity: unknown, obj: unknown) => Promise.resolve(obj)),
    };

    const dataSource = {
      transaction: jest.fn(async (cb: (mgr: typeof mockManager) => Promise<unknown>) =>
        cb(mockManager),
      ),
    } as unknown as DataSource;

    transferRepo = { findOne: jest.fn() };
    itemRepo = { find: jest.fn() };
    orderRepo = { find: jest.fn() };

    service = new TransfersService(
      dataSource,
      transferRepo as unknown as Repository<HubTransfer>,
      itemRepo as unknown as Repository<HubTransferItem>,
      orderRepo as unknown as Repository<Order>,
      {} as Repository<Depot>,
    );
  });

  it('getPendingGroups groups unscheduled READY_FOR_TRANSFER orders by (fromDepot -> toDepot)', async () => {
    itemRepo.find.mockResolvedValue([{ activeOrderId: 'ord-busy' }]);
    orderRepo.find.mockResolvedValue([
      {
        id: 'ord-1',
        code: 'SE-01',
        status: OrderStatus.READY_FOR_TRANSFER,
        weightKg: 2.5,
        volumeM3: 0.02,
        codAmount: 500000,
        receiverName: 'Anh A',
        receiverPhone: '0901111222',
        deliveryAddress: 'Cầu Giấy, Hà Nội',
        senderName: 'Shop 1',
        currentDepot: hubHcm,
        pickupDepot: hubHcm,
        depot: hubHn,
        createdAt: new Date(),
      },
      {
        id: 'ord-busy',
        code: 'SE-BUSY',
        status: OrderStatus.READY_FOR_TRANSFER,
        weightKg: 1.0,
        volumeM3: 0.01,
        codAmount: 0,
        receiverName: 'Chị B',
        receiverPhone: '0901111333',
        deliveryAddress: 'Ba Đình, Hà Nội',
        senderName: 'Shop 1',
        currentDepot: hubHcm,
        pickupDepot: hubHcm,
        depot: hubHn,
        createdAt: new Date(),
      },
    ]);

    const res = await service.getPendingGroups();
    expect(res.summary.totalGroups).toBe(1);
    expect(res.summary.totalOrders).toBe(1);
    expect(res.groups[0].orders.map((o) => o.id)).toEqual(['ord-1']);
    expect(res.groups[0].fromDepot.id).toBe('hub-hcm');
    expect(res.groups[0].toDepot.id).toBe('hub-hn');
  });

  it('create rejects identical fromDepotId and toDepotId', async () => {
    await expect(
      service.create(
        {
          fromDepotId: 'hub-hcm',
          toDepotId: 'hub-hcm',
          orderIds: ['ord-1'],
        },
        dispatcher,
      ),
    ).rejects.toThrow(BadRequestException);
  });

  it('create rejects order already assigned to another active transfer (409)', async () => {
    mockManager.findOne.mockResolvedValueOnce(hubHcm).mockResolvedValueOnce(hubHn);
    mockManager.find
      .mockResolvedValueOnce([
        {
          id: 'ord-1',
          code: 'SE-01',
          status: OrderStatus.READY_FOR_TRANSFER,
          currentDepotId: 'hub-hcm',
          depotId: 'hub-hn',
        },
      ])
      .mockResolvedValueOnce([{ id: 'item-1', orderId: 'ord-1', activeOrderId: 'ord-1' }]);

    await expect(
      service.create(
        {
          fromDepotId: 'hub-hcm',
          toDepotId: 'hub-hn',
          orderIds: ['ord-1'],
        },
        dispatcher,
      ),
    ).rejects.toThrow(ConflictException);
  });

  it('dispatch transitions CREATED -> IN_TRANSIT and orders -> IN_TRANSFER', async () => {
    const transfer = {
      id: 'trf-1',
      code: 'TRF-20261207-TEST01',
      fromDepotId: 'hub-hcm',
      toDepotId: 'hub-hn',
      direction: HubTransferDirection.FORWARD,
      vehiclePlate: '51C-889.12',
      status: HubTransferStatus.CREATED,
      note: null,
      departedAt: null,
      arrivedAt: null,
    };
    const order = {
      id: 'ord-1',
      code: 'SE-01',
      status: OrderStatus.READY_FOR_TRANSFER,
      currentDepotId: 'hub-hcm',
      depotId: 'hub-hn',
    };

    mockManager.findOne
      .mockResolvedValueOnce(transfer)
      .mockResolvedValueOnce(hubHcm)
      .mockResolvedValueOnce(hubHn);
    mockManager.find
      .mockResolvedValueOnce([{ id: 'it-1', orderId: 'ord-1', activeOrderId: 'ord-1' }])
      .mockResolvedValueOnce([order]);

    transferRepo.findOne.mockResolvedValue({
      ...transfer,
      status: HubTransferStatus.IN_TRANSIT,
      fromDepot: hubHcm,
      toDepot: hubHn,
      items: [{ id: 'it-1', orderId: 'ord-1', activeOrderId: 'ord-1', order }],
    });

    const res = await service.dispatch('trf-1', {});
    expect(transfer.status).toBe(HubTransferStatus.IN_TRANSIT);
    expect(transfer.departedAt).toBeInstanceOf(Date);
    expect(order.status).toBe(OrderStatus.IN_TRANSFER);
    expect(res.status).toBe(HubTransferStatus.IN_TRANSIT);
  });

  it('arrive updates physical currentDepotId -> toDepotId, sets orders -> AT_HUB, and clears activeOrderId', async () => {
    const transfer = {
      id: 'trf-1',
      code: 'TRF-20261207-TEST01',
      fromDepotId: 'hub-hcm',
      toDepotId: 'hub-hn',
      direction: HubTransferDirection.FORWARD,
      status: HubTransferStatus.IN_TRANSIT,
      note: null,
      departedAt: new Date(),
      arrivedAt: null,
    };
    const item = { id: 'it-1', orderId: 'ord-1', activeOrderId: 'ord-1' as string | null };
    const order = {
      id: 'ord-1',
      code: 'SE-01',
      status: OrderStatus.IN_TRANSFER,
      currentDepotId: 'hub-hcm',
      depotId: 'hub-hn',
    };

    mockManager.findOne.mockResolvedValueOnce(transfer).mockResolvedValueOnce(hubHn);
    mockManager.find.mockResolvedValueOnce([item]).mockResolvedValueOnce([order]);

    transferRepo.findOne.mockResolvedValue({
      ...transfer,
      status: HubTransferStatus.ARRIVED,
      fromDepot: hubHcm,
      toDepot: hubHn,
      items: [{ ...item, activeOrderId: null, order }],
    });

    const res = await service.arrive('trf-1', { note: 'Đủ kiện' });
    expect(transfer.status).toBe(HubTransferStatus.ARRIVED);
    expect(transfer.arrivedAt).toBeInstanceOf(Date);
    expect(item.activeOrderId).toBeNull();
    expect(order.currentDepotId).toBe('hub-hn');
    expect(order.status).toBe(OrderStatus.AT_HUB);
    expect(res.status).toBe(HubTransferStatus.ARRIVED);
  });

  it('cancel transitions CREATED -> CANCELLED and clears activeOrderId', async () => {
    const transfer = {
      id: 'trf-1',
      code: 'TRF-20261207-TEST01',
      fromDepotId: 'hub-hcm',
      toDepotId: 'hub-hn',
      direction: HubTransferDirection.FORWARD,
      status: HubTransferStatus.CREATED,
      note: null,
    };
    const item = { id: 'it-1', orderId: 'ord-1', activeOrderId: 'ord-1' as string | null };

    mockManager.findOne.mockResolvedValueOnce(transfer);
    mockManager.find.mockResolvedValueOnce([item]);
    transferRepo.findOne.mockResolvedValue({
      ...transfer,
      status: HubTransferStatus.CANCELLED,
      fromDepot: hubHcm,
      toDepot: hubHn,
      items: [{ ...item, activeOrderId: null, order: null }],
    });

    const res = await service.cancel('trf-1', { note: 'Đổi xe' });
    expect(transfer.status).toBe(HubTransferStatus.CANCELLED);
    expect(item.activeOrderId).toBeNull();
    expect(res.status).toBe(HubTransferStatus.CANCELLED);
  });

  it('getPendingGroups puts groups with newest orders first even if older group has more orders', async () => {
    const hubDn = {
      id: 'hub-dn',
      name: 'Hub Đà Nẵng',
      regionId: 'region-central',
      address: 'Đà Nẵng',
    } as Depot;

    itemRepo.find.mockResolvedValue([]);
    orderRepo.find.mockResolvedValue([
      {
        id: 'ord-new',
        code: 'SE-NEW',
        status: OrderStatus.READY_FOR_TRANSFER,
        weightKg: 1,
        volumeM3: 0.01,
        codAmount: 0,
        receiverName: 'Mới',
        receiverPhone: '0901111000',
        deliveryAddress: 'Đà Nẵng',
        currentDepot: hubHcm,
        pickupDepot: hubHcm,
        depot: hubDn,
        createdAt: new Date('2026-12-16T00:50:00Z'),
        updatedAt: new Date('2026-12-16T00:50:00Z'),
      },
      {
        id: 'ord-old-1',
        code: 'SE-OLD-1',
        status: OrderStatus.READY_FOR_TRANSFER,
        weightKg: 1,
        volumeM3: 0.01,
        codAmount: 0,
        receiverName: 'Cũ 1',
        receiverPhone: '0901111001',
        deliveryAddress: 'Hà Nội',
        currentDepot: hubHcm,
        pickupDepot: hubHcm,
        depot: hubHn,
        createdAt: new Date('2026-12-15T10:00:00Z'),
        updatedAt: new Date('2026-12-15T10:00:00Z'),
      },
      {
        id: 'ord-old-2',
        code: 'SE-OLD-2',
        status: OrderStatus.READY_FOR_TRANSFER,
        weightKg: 1,
        volumeM3: 0.01,
        codAmount: 0,
        receiverName: 'Cũ 2',
        receiverPhone: '0901111002',
        deliveryAddress: 'Hà Nội',
        currentDepot: hubHcm,
        pickupDepot: hubHcm,
        depot: hubHn,
        createdAt: new Date('2026-12-15T09:00:00Z'),
        updatedAt: new Date('2026-12-15T09:00:00Z'),
      },
    ]);

    const res = await service.getPendingGroups();
    expect(orderRepo.find).toHaveBeenCalledWith(
      expect.objectContaining({
        order: { updatedAt: 'DESC', createdAt: 'DESC', id: 'DESC' },
      }),
    );
    expect(res.groups.map((g) => g.toDepot.id)).toEqual(['hub-dn', 'hub-hn']);
    expect(res.groups[1].orders.map((o) => o.id)).toEqual(['ord-old-1', 'ord-old-2']);
  });
});
