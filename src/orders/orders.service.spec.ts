import { DataSource, Repository } from 'typeorm';
import { OrdersService } from './orders.service';
import { FeePayer, Order, OrderStatus } from '../entities/order.entity';
import { Depot } from '../entities/depot.entity';
import { OrderStatusHistory } from '../entities/order-status-history.entity';
import { Stop } from '../entities/stop.entity';
import { ProofOfDelivery } from '../entities/proof-of-delivery.entity';
import { GeocodingService } from '../geocoding/geocoding.service';
import { S3Service } from '../s3/s3.service';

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
  });
});
