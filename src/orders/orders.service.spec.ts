import { ConflictException } from '@nestjs/common';
import { DataSource, Repository } from 'typeorm';
import { OrdersService } from './orders.service';
import { CodSettlementStatus, FeePayer, Order, OrderStatus } from '../entities/order.entity';
import { Depot } from '../entities/depot.entity';
import { OrderStatusHistory } from '../entities/order-status-history.entity';
import { Stop } from '../entities/stop.entity';
import { ProofOfDelivery } from '../entities/proof-of-delivery.entity';
import { PickupTask, PickupTaskStatus } from '../entities/pickup-task.entity';
import { CodPayoutItem } from '../entities/cod-payout-item.entity';
import { GeocodingService } from '../geocoding/geocoding.service';
import { S3Service } from '../s3/s3.service';
import { UserRole } from '../entities/user.entity';

describe('OrdersService — driverCollectAmount consistency (Unit)', () => {
  let service: OrdersService;
  let orderRepo: { save: jest.Mock };

  beforeEach(() => {
    orderRepo = {
      save: jest.fn((entity: Order) => Promise.resolve(entity)),
    };

    service = new OrdersService(
      orderRepo as unknown as Repository<Order>,
      {} as Repository<Depot>,
      {} as Repository<OrderStatusHistory>,
      {} as Repository<Stop>,
      {} as Repository<ProofOfDelivery>,
      {} as GeocodingService,
      {} as DataSource,
      {} as S3Service,
    );
  });

  function stubFindById(partial: Partial<Order>) {
    const order = Object.assign(new Order(), {
      id: 'ord-1',
      code: 'ORD-TEST-01',
      status: OrderStatus.NEW,
      feePayer: FeePayer.RECEIVER,
      codAmount: 200000,
      deliveryFee: 25000,
      insuranceFee: 5000,
      driverCollectAmount: 230000,
      ...partial,
    });
    jest
      .spyOn(service, 'findById')
      .mockResolvedValueOnce(Object.assign(order, { driverName: null, driverId: null }));
    return order;
  }

  it('recomputes driverCollectAmount when updating ONLY deliveryFee on a RECEIVER order', async () => {
    stubFindById({
      feePayer: FeePayer.RECEIVER,
      codAmount: 200000,
      deliveryFee: 25000,
      insuranceFee: 5000,
      driverCollectAmount: 230000,
    });

    const updated = await service.update('ord-1', { deliveryFee: 40000 });

    expect(updated.deliveryFee).toBe(40000);
    expect(updated.driverCollectAmount).toBe(245000);
  });

  it('recomputes driverCollectAmount when updating BOTH codAmount and deliveryFee on a RECEIVER order', async () => {
    stubFindById({
      feePayer: FeePayer.RECEIVER,
      codAmount: 200000,
      deliveryFee: 25000,
      insuranceFee: 5000,
      driverCollectAmount: 230000,
    });

    const updated = await service.update('ord-1', { codAmount: 300000, deliveryFee: 35000 });

    expect(updated.codAmount).toBe(300000);
    expect(updated.deliveryFee).toBe(35000);
    expect(updated.driverCollectAmount).toBe(340000);
  });

  it('keeps driverCollectAmount equal to codAmount when updating deliveryFee on a SENDER order', async () => {
    stubFindById({
      feePayer: FeePayer.SENDER,
      codAmount: 200000,
      deliveryFee: 25000,
      insuranceFee: 5000,
      driverCollectAmount: 200000,
    });

    const updated = await service.update('ord-1', { deliveryFee: 40000 });

    expect(updated.deliveryFee).toBe(40000);
    expect(updated.driverCollectAmount).toBe(200000);
  });

  it('updates driverCollectAmount to new codAmount on a SENDER order', async () => {
    stubFindById({
      feePayer: FeePayer.SENDER,
      codAmount: 200000,
      deliveryFee: 25000,
      insuranceFee: 5000,
      driverCollectAmount: 200000,
    });

    const updated = await service.update('ord-1', { codAmount: 150000 });

    expect(updated.driverCollectAmount).toBe(150000);
    expect(updated.codSettlementStatus).toBe(CodSettlementStatus.PENDING_COLLECTION);
  });

  it('syncs codSettlementStatus from NONE -> PENDING_COLLECTION when codAmount changes 0 -> >0', async () => {
    stubFindById({
      feePayer: FeePayer.SENDER,
      codAmount: 0,
      deliveryFee: 25000,
      insuranceFee: 0,
      driverCollectAmount: 0,
      codSettlementStatus: CodSettlementStatus.NONE,
    });

    const updated = await service.update('ord-1', { codAmount: 250000 });

    expect(updated.driverCollectAmount).toBe(250000);
    expect(updated.codSettlementStatus).toBe(CodSettlementStatus.PENDING_COLLECTION);
  });

  it('syncs codSettlementStatus from PENDING_COLLECTION -> NONE when codAmount changes >0 -> 0 on SENDER order', async () => {
    stubFindById({
      feePayer: FeePayer.SENDER,
      codAmount: 250000,
      deliveryFee: 25000,
      insuranceFee: 0,
      driverCollectAmount: 250000,
      codSettlementStatus: CodSettlementStatus.PENDING_COLLECTION,
    });

    const updated = await service.update('ord-1', { codAmount: 0 });

    expect(updated.driverCollectAmount).toBe(0);
    expect(updated.codSettlementStatus).toBe(CodSettlementStatus.NONE);
  });

  it('blocks update with 409 Conflict when order has active pickup_tasks or active cod_payout_items', async () => {
    const pickupTaskRepo = {
      findOne: jest.fn().mockResolvedValue({ id: 'pt-1', status: PickupTaskStatus.PICKING_UP }),
    } as unknown as Repository<PickupTask>;
    const payoutItemRepo = {
      findOne: jest.fn().mockResolvedValue(null),
    } as unknown as Repository<CodPayoutItem>;

    const guardedService = new OrdersService(
      orderRepo as unknown as Repository<Order>,
      {} as Repository<Depot>,
      {} as Repository<OrderStatusHistory>,
      {} as Repository<Stop>,
      {} as Repository<ProofOfDelivery>,
      {} as GeocodingService,
      {} as DataSource,
      {} as S3Service,
      undefined,
      pickupTaskRepo,
      payoutItemRepo,
    );

    const order = Object.assign(new Order(), {
      id: 'ord-locked',
      code: 'ORD-LOCKED',
      status: OrderStatus.PICKING_UP,
      codSettlementStatus: CodSettlementStatus.PENDING_COLLECTION,
    });
    jest
      .spyOn(guardedService, 'findById')
      .mockResolvedValueOnce(Object.assign(order, { driverName: null, driverId: null }));

    await expect(guardedService.update('ord-locked', { codAmount: 100000 })).rejects.toThrow(
      ConflictException,
    );
  });

  it('executes return flow FAILED -> RETURNING -> RETURNED and sets RETURN_FEE_PENDING', async () => {
    const order = Object.assign(new Order(), {
      id: 'ord-ret-1',
      code: 'ORD-RET-01',
      customerId: 'shop-1',
      status: OrderStatus.FAILED,
      codSettlementStatus: CodSettlementStatus.PENDING_COLLECTION,
      returnReason: null,
    });

    const savedHistories: OrderStatusHistory[] = [];
    const manager = {
      findOne: jest.fn((entity: unknown) => {
        if (entity === Order) return Promise.resolve(order);
        return Promise.resolve(null);
      }),
      save: jest.fn((entity: unknown, payload: unknown) => {
        if (entity === OrderStatusHistory) {
          savedHistories.push(payload as OrderStatusHistory);
        }
        return Promise.resolve(payload);
      }),
    };

    const dataSource = {
      transaction: jest.fn((cb: (m: typeof manager) => Promise<unknown>) => cb(manager)),
    } as unknown as DataSource;

    const returnService = new OrdersService(
      orderRepo as unknown as Repository<Order>,
      {} as Repository<Depot>,
      {} as Repository<OrderStatusHistory>,
      {} as Repository<Stop>,
      {} as Repository<ProofOfDelivery>,
      {} as GeocodingService,
      dataSource,
      {} as S3Service,
    );

    const dispatcher = { sub: 'disp-1', email: 'd@test.vn', role: UserRole.DISPATCHER };

    // Step 1: FAILED -> RETURNING
    const returningOrder = await returnService.startReturn(
      'ord-ret-1',
      { returnReason: 'Khách từ chối nhận hàng 3 lần' },
      dispatcher,
    );
    expect(returningOrder.status).toBe(OrderStatus.RETURNING);
    expect(returningOrder.returnReason).toBe('Khách từ chối nhận hàng 3 lần');
    expect(returningOrder.codSettlementStatus).toBe(CodSettlementStatus.NONE);

    // Step 2: RETURNING -> RETURNED (must set RETURN_FEE_PENDING)
    const returnedOrder = await returnService.completeReturn(
      'ord-ret-1',
      { note: 'Shop đã ký nhận hoàn' },
      dispatcher,
    );
    expect(returnedOrder.status).toBe(OrderStatus.RETURNED);
    expect(returnedOrder.codSettlementStatus).toBe(CodSettlementStatus.RETURN_FEE_PENDING);
    expect(returnedOrder.settledShopCodAmount).toBe(0);
    expect(returnedOrder.platformFeeCollected).toBe(0);
    expect(savedHistories.map((h) => h.status)).toEqual([
      OrderStatus.RETURNING,
      OrderStatus.RETURNED,
    ]);
  });

  it('blocks completeReturn with 409 Conflict when inter-province order has not returned to pickupDepotId', async () => {
    const order = Object.assign(new Order(), {
      id: 'ord-inter-ret',
      code: 'ORD-INTER-RET',
      customerId: 'shop-hcm',
      status: OrderStatus.RETURNING,
      pickupDepotId: 'hub-hcm',
      depotId: 'hub-hn',
      currentDepotId: 'hub-hn',
    });

    const manager = {
      findOne: jest.fn((entity: unknown) => {
        if (entity === Order) return Promise.resolve(order);
        if (entity === Depot) return Promise.resolve({ id: 'hub-hcm', name: 'Hub 01 - Gò Vấp' });
        return Promise.resolve(null);
      }),
      save: jest.fn(),
    };
    const dataSource = {
      transaction: jest.fn((cb: (m: typeof manager) => Promise<unknown>) => cb(manager)),
    } as unknown as DataSource;

    const guardedService = new OrdersService(
      orderRepo as unknown as Repository<Order>,
      {} as Repository<Depot>,
      {} as Repository<OrderStatusHistory>,
      {} as Repository<Stop>,
      {} as Repository<ProofOfDelivery>,
      {} as GeocodingService,
      dataSource,
      {} as S3Service,
    );

    const dispatcher = { sub: 'disp-1', email: 'd@test.vn', role: UserRole.DISPATCHER };
    await expect(
      guardedService.completeReturn('ord-inter-ret', { note: 'Thử hoàn sớm' }, dispatcher),
    ).rejects.toThrow(/chưa trung chuyển về kho nguồn Hub 01 - Gò Vấp/i);
    expect(manager.save).not.toHaveBeenCalled();
  });

  it('blocks update, updateStatus, and assignDriver with 409 Conflict when order is READY_FOR_TRANSFER or IN_TRANSFER', async () => {
    for (const lockedStatus of [OrderStatus.READY_FOR_TRANSFER, OrderStatus.IN_TRANSFER]) {
      stubFindById({ status: lockedStatus });
      await expect(service.update('ord-1', { codAmount: 50000 })).rejects.toThrow(
        ConflictException,
      );

      stubFindById({ status: lockedStatus });
      await expect(service.updateStatus('ord-1', OrderStatus.CANCELLED)).rejects.toThrow(
        ConflictException,
      );

      stubFindById({ status: lockedStatus });
      await expect(service.assignDriver('ord-1', 'driver-1')).rejects.toThrow(ConflictException);
    }
  });
});
