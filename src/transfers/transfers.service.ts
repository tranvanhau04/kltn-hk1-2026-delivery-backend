import {
  BadRequestException,
  ConflictException,
  Inject,
  Injectable,
  NotFoundException,
  Optional,
} from '@nestjs/common';
import { CACHE_MANAGER } from '@nestjs/cache-manager';
import type { Cache } from 'cache-manager';
import { InjectRepository } from '@nestjs/typeorm';
import { Brackets, DataSource, In, IsNull, Not, Repository } from 'typeorm';
import * as crypto from 'crypto';
import { v4 as uuidv4 } from 'uuid';
import {
  HubTransfer,
  HubTransferDirection,
  HubTransferStatus,
} from '../entities/hub-transfer.entity';
import { HubTransferItem } from '../entities/hub-transfer-item.entity';
import { Order, OrderStatus } from '../entities/order.entity';
import { OrderStatusHistory } from '../entities/order-status-history.entity';
import { Depot } from '../entities/depot.entity';
import type { JwtPayload } from '../auth/interfaces/jwt-payload.interface';
import { CreateTransferDto } from './dto/create-transfer.dto';
import { QueryTransfersDto } from './dto/query-transfers.dto';
import { TransferActionDto } from './dto/transfer-action.dto';

export interface PendingTransferOrderBrief {
  id: string;
  code: string;
  status: OrderStatus;
  itemName: string | null;
  weightKg: number;
  volumeM3: number;
  codAmount: number;
  receiverName: string;
  receiverPhone: string;
  deliveryAddress: string;
  senderName: string | null;
  createdAt: Date;
}

export interface PendingTransferGroup {
  groupKey: string;
  direction: HubTransferDirection;
  fromDepot: { id: string; name: string; regionId: string; address: string };
  toDepot: { id: string; name: string; regionId: string; address: string };
  orderCount: number;
  totalWeightKg: number;
  totalVolumeM3: number;
  orders: PendingTransferOrderBrief[];
}

function round2(n: number): number {
  return Math.round(n * 100) / 100;
}

function round3(n: number): number {
  return Math.round(n * 1000) / 1000;
}

@Injectable()
export class TransfersService {
  constructor(
    private readonly dataSource: DataSource,
    @InjectRepository(HubTransfer)
    private readonly transferRepo: Repository<HubTransfer>,
    @InjectRepository(HubTransferItem)
    private readonly itemRepo: Repository<HubTransferItem>,
    @InjectRepository(Order)
    private readonly orderRepo: Repository<Order>,
    @InjectRepository(Depot)
    private readonly depotRepo: Repository<Depot>,
    @Optional()
    @Inject(CACHE_MANAGER)
    private readonly cacheManager?: Cache,
  ) {}

  private async invalidateDashboardCache(): Promise<void> {
    if (this.cacheManager) {
      await this.cacheManager.del('dashboard_stats').catch(() => undefined);
    }
  }

  private generateTransferCode(): string {
    const now = new Date();
    const yyyy = now.getUTCFullYear();
    const mm = String(now.getUTCMonth() + 1).padStart(2, '0');
    const dd = String(now.getUTCDate()).padStart(2, '0');
    const rand = crypto.randomBytes(3).toString('hex').toUpperCase();
    return `TRF-${yyyy}${mm}${dd}-${rand}`;
  }

  private serializeDepot(depot?: Depot | null) {
    if (!depot) return null;
    return {
      id: depot.id,
      name: depot.name,
      regionId: depot.regionId,
      address: depot.address,
      contactPhone: depot.contactPhone ?? null,
    };
  }

  private serializeTransfer(transfer: HubTransfer) {
    const items = [...(transfer.items ?? [])].sort((a, b) => {
      const timeDiff =
        new Date(b.createdAt ?? 0).getTime() - new Date(a.createdAt ?? 0).getTime();
      if (timeDiff !== 0) return timeDiff;
      return b.id.localeCompare(a.id);
    });
    const totalWeightKg = round2(
      items.reduce((sum, it) => sum + Number(it.order?.weightKg ?? 0), 0),
    );
    const totalVolumeM3 = round3(
      items.reduce((sum, it) => sum + Number(it.order?.volumeM3 ?? 0), 0),
    );

    return {
      id: transfer.id,
      code: transfer.code,
      fromDepotId: transfer.fromDepotId,
      toDepotId: transfer.toDepotId,
      fromDepot: this.serializeDepot(transfer.fromDepot),
      toDepot: this.serializeDepot(transfer.toDepot),
      direction: transfer.direction,
      vehiclePlate: transfer.vehiclePlate ?? null,
      driverName: transfer.driverName ?? null,
      driverPhone: transfer.driverPhone ?? null,
      status: transfer.status,
      note: transfer.note ?? null,
      departedAt: transfer.departedAt ?? null,
      arrivedAt: transfer.arrivedAt ?? null,
      createdBy: transfer.createdBy ?? null,
      createdByName: transfer.createdByUser?.fullName ?? null,
      createdAt: transfer.createdAt,
      updatedAt: transfer.updatedAt,
      orderCount: items.length,
      totalWeightKg,
      totalVolumeM3,
      items: items.map((it) => ({
        id: it.id,
        orderId: it.orderId,
        activeOrderId: it.activeOrderId,
        createdAt: it.createdAt,
        order: it.order
          ? {
              id: it.order.id,
              code: it.order.code,
              status: it.order.status,
              itemName: it.order.itemName ?? null,
              weightKg: Number(it.order.weightKg ?? 0),
              volumeM3: Number(it.order.volumeM3 ?? 0),
              codAmount: Number(it.order.codAmount ?? 0),
              receiverName: it.order.receiverName,
              receiverPhone: it.order.receiverPhone,
              deliveryAddress: it.order.deliveryAddress,
              senderName: it.order.senderName ?? null,
              pickupDepotId: it.order.pickupDepotId ?? null,
              currentDepotId: it.order.currentDepotId ?? null,
              depotId: it.order.depotId ?? null,
            }
          : null,
      })),
    };
  }

  /**
   * GET /api/transfers/pending-groups
   * Groups READY_FOR_TRANSFER (FORWARD) and inter-hub RETURNING (RETURN) orders not yet in an active transfer
   * by (direction, fromDepot -> toDepot).
   */
  async getPendingGroups(
    fromDepotId?: string,
    toDepotId?: string,
  ): Promise<{
    groups: PendingTransferGroup[];
    summary: { totalGroups: number; totalOrders: number; totalWeightKg: number };
  }> {
    const activeItems = await this.itemRepo.find({
      where: { activeOrderId: Not(IsNull()) },
      select: ['activeOrderId'],
    });
    const busyOrderIds = new Set(
      activeItems.map((i) => i.activeOrderId).filter((id): id is string => Boolean(id)),
    );

    const candidateOrders = await this.orderRepo.find({
      where: [{ status: OrderStatus.READY_FOR_TRANSFER }, { status: OrderStatus.RETURNING }],
      relations: ['currentDepot', 'depot', 'pickupDepot'],
      order: { updatedAt: 'DESC', createdAt: 'DESC', id: 'DESC' },
    });

    const groupMap = new Map<string, PendingTransferGroup>();
    const latestTimestampByGroup = new Map<string, number>();

    for (const order of candidateOrders) {
      if (busyOrderIds.has(order.id)) continue;

      let direction: HubTransferDirection;
      let sourceDepot: Depot | null | undefined;
      let targetDepot: Depot | null | undefined;

      if (order.status === OrderStatus.READY_FOR_TRANSFER) {
        direction = HubTransferDirection.FORWARD;
        sourceDepot = order.currentDepot ?? order.pickupDepot;
        targetDepot = order.depot;
      } else {
        // RETURNING inter-hub reverse transfer: from currentDepot back to pickupDepot
        direction = HubTransferDirection.RETURN;
        sourceDepot = order.currentDepot ?? order.depot;
        targetDepot = order.pickupDepot;
      }

      if (!sourceDepot || !targetDepot || sourceDepot.id === targetDepot.id) {
        continue;
      }
      if (fromDepotId && sourceDepot.id !== fromDepotId) continue;
      if (toDepotId && targetDepot.id !== toDepotId) continue;

      const groupKey = `${direction}:${sourceDepot.id}->${targetDepot.id}`;
      let group = groupMap.get(groupKey);
      if (!group) {
        group = {
          groupKey,
          direction,
          fromDepot: {
            id: sourceDepot.id,
            name: sourceDepot.name,
            regionId: sourceDepot.regionId,
            address: sourceDepot.address,
          },
          toDepot: {
            id: targetDepot.id,
            name: targetDepot.name,
            regionId: targetDepot.regionId,
            address: targetDepot.address,
          },
          orderCount: 0,
          totalWeightKg: 0,
          totalVolumeM3: 0,
          orders: [],
        };
        groupMap.set(groupKey, group);
      }

      const orderTs = new Date(order.updatedAt ?? order.createdAt ?? 0).getTime();
      const prevTs = latestTimestampByGroup.get(groupKey) ?? 0;
      if (orderTs > prevTs) {
        latestTimestampByGroup.set(groupKey, orderTs);
      }

      const w = Number(order.weightKg ?? 0);
      const v = Number(order.volumeM3 ?? 0);
      group.orderCount += 1;
      group.totalWeightKg = round2(group.totalWeightKg + w);
      group.totalVolumeM3 = round3(group.totalVolumeM3 + v);
      group.orders.push({
        id: order.id,
        code: order.code,
        status: order.status,
        itemName: order.itemName ?? null,
        weightKg: w,
        volumeM3: v,
        codAmount: Number(order.codAmount ?? 0),
        receiverName: order.receiverName,
        receiverPhone: order.receiverPhone,
        deliveryAddress: order.deliveryAddress,
        senderName: order.senderName ?? null,
        createdAt: order.createdAt,
      });
    }

    const groups = Array.from(groupMap.values()).sort((a, b) => {
      const timeDiff =
        (latestTimestampByGroup.get(b.groupKey) ?? 0) -
        (latestTimestampByGroup.get(a.groupKey) ?? 0);
      if (timeDiff !== 0) return timeDiff;
      return b.orderCount - a.orderCount;
    });
    const totalOrders = groups.reduce((s, g) => s + g.orderCount, 0);
    const totalWeightKg = round2(groups.reduce((s, g) => s + g.totalWeightKg, 0));

    return {
      groups,
      summary: {
        totalGroups: groups.length,
        totalOrders,
        totalWeightKg,
      },
    };
  }

  /**
   * GET /api/transfers
   * Paginated list of hub_transfers with status counts & filters.
   */
  async findAll(query: QueryTransfersDto) {
    const page = query.page ?? 1;
    const limit = query.limit ?? 20;

    const qb = this.transferRepo
      .createQueryBuilder('t')
      .leftJoinAndSelect('t.fromDepot', 'fromDepot')
      .leftJoinAndSelect('t.toDepot', 'toDepot')
      .leftJoinAndSelect('t.createdByUser', 'createdByUser')
      .leftJoinAndSelect('t.items', 'items')
      .leftJoinAndSelect('items.order', 'order');

    if (query.status) {
      qb.andWhere('t.status = :status', { status: query.status });
    }
    if (query.direction) {
      qb.andWhere('t.direction = :direction', { direction: query.direction });
    }
    if (query.fromDepotId) {
      qb.andWhere('t.from_depot_id = :fromDepotId', { fromDepotId: query.fromDepotId });
    }
    if (query.toDepotId) {
      qb.andWhere('t.to_depot_id = :toDepotId', { toDepotId: query.toDepotId });
    }
    if (query.search?.trim()) {
      const pattern = `%${query.search.trim()}%`;
      qb.andWhere(
        new Brackets((sqb) => {
          sqb
            .where('t.code LIKE :pattern', { pattern })
            .orWhere('t.vehicle_plate LIKE :pattern', { pattern })
            .orWhere('t.driver_name LIKE :pattern', { pattern })
            .orWhere('fromDepot.name LIKE :pattern', { pattern })
            .orWhere('toDepot.name LIKE :pattern', { pattern });
        }),
      );
    }

    qb.orderBy('t.updatedAt', 'DESC')
      .addOrderBy('t.createdAt', 'DESC')
      .skip((page - 1) * limit)
      .take(limit);

    const [rows, total, countRows] = await Promise.all([
      qb.getMany(),
      qb.getCount(),
      this.transferRepo
        .createQueryBuilder('t')
        .select('t.status', 'status')
        .addSelect('COUNT(t.id)', 'count')
        .groupBy('t.status')
        .getRawMany<{ status: string; count: string }>(),
    ]);

    const statusCounts: Record<string, number> = {
      CREATED: 0,
      IN_TRANSIT: 0,
      ARRIVED: 0,
      CANCELLED: 0,
    };
    for (const c of countRows) {
      statusCounts[c.status] = Number(c.count || 0);
    }

    return {
      data: rows.map((t) => this.serializeTransfer(t)),
      meta: {
        total,
        page,
        limit,
        totalPages: Math.ceil(total / limit),
      },
      statusCounts,
    };
  }

  /**
   * GET /api/transfers/:id
   */
  async findOne(id: string) {
    const transfer = await this.transferRepo.findOne({
      where: { id },
      relations: ['fromDepot', 'toDepot', 'createdByUser', 'items', 'items.order'],
    });
    if (!transfer) {
      throw new NotFoundException(`Không tìm thấy chuyến trung chuyển với id=${id}`);
    }
    return this.serializeTransfer(transfer);
  }

  private isDuplicateEntryError(err: unknown): boolean {
    if (!err || typeof err !== 'object') return false;
    const e = err as {
      code?: string;
      errno?: number;
      driverError?: { code?: string; errno?: number };
    };
    return (
      e.code === 'ER_DUP_ENTRY' ||
      e.errno === 1062 ||
      e.driverError?.code === 'ER_DUP_ENTRY' ||
      e.driverError?.errno === 1062
    );
  }

  /**
   * POST /api/transfers
   * Creates a CREATED transfer manifest locking selected orders atomically in canonical order.
   */
  async create(dto: CreateTransferDto, user: JwtPayload) {
    if (dto.fromDepotId === dto.toDepotId) {
      throw new BadRequestException('Kho xuất phát và kho đích không được trùng nhau');
    }

    const direction = dto.direction ?? HubTransferDirection.FORWARD;
    const sortedOrderIds = [...new Set((dto.orderIds ?? []).filter(Boolean))].sort();
    if (sortedOrderIds.length === 0) {
      throw new BadRequestException('Vui lòng chọn ít nhất 1 đơn hàng để tạo chuyến trung chuyển');
    }

    let transferId: string;
    try {
      transferId = await this.dataSource.transaction(async (manager) => {
        const [fromDepot, toDepot] = await Promise.all([
          manager.findOne(Depot, { where: { id: dto.fromDepotId } }),
          manager.findOne(Depot, { where: { id: dto.toDepotId } }),
        ]);
        if (!fromDepot) {
          throw new NotFoundException(`Không tìm thấy kho xuất phát với id=${dto.fromDepotId}`);
        }
        if (!toDepot) {
          throw new NotFoundException(`Không tìm thấy kho đích với id=${dto.toDepotId}`);
        }

        // Canonical pessimistic_write lock order: orders ASC
        const lockedOrders = await manager.find(Order, {
          where: { id: In(sortedOrderIds) },
          order: { id: 'ASC' },
          lock: { mode: 'pessimistic_write' },
        });

        if (lockedOrders.length !== sortedOrderIds.length) {
          const foundSet = new Set(lockedOrders.map((o) => o.id));
          const missing = sortedOrderIds.filter((id) => !foundSet.has(id));
          throw new NotFoundException(`Không tìm thấy đơn hàng: ${missing.join(', ')}`);
        }

        // Check none of the orders are already assigned to an active transfer
        const existingActive = await manager.find(HubTransferItem, {
          where: { activeOrderId: In(sortedOrderIds) },
        });
        if (existingActive.length > 0) {
          const busyIds = existingActive.map((it) => it.orderId);
          const busyCodes = lockedOrders
            .filter((o) => busyIds.includes(o.id))
            .map((o) => o.code)
            .join(', ');
          throw new ConflictException(
            `Các đơn hàng đã nằm trong chuyến trung chuyển khác đang hoạt động: ${busyCodes}`,
          );
        }

        for (const order of lockedOrders) {
          if (direction === HubTransferDirection.FORWARD) {
            if (order.status !== OrderStatus.READY_FOR_TRANSFER) {
              throw new ConflictException(
                `Đơn ${order.code} phải ở trạng thái READY_FOR_TRANSFER để xếp chuyến chiều đi (hiện tại: ${order.status})`,
              );
            }
            const physicalHub = order.currentDepotId ?? order.pickupDepotId;
            if (physicalHub !== fromDepot.id) {
              throw new BadRequestException(
                `Đơn ${order.code} không nằm tại kho xuất phát "${fromDepot.name}"`,
              );
            }
            if (order.depotId !== toDepot.id) {
              throw new BadRequestException(
                `Đơn ${order.code} có kho giao đích khác với kho đích của chuyến ("${toDepot.name}")`,
              );
            }
          } else {
            // RETURN direction
            if (order.status !== OrderStatus.RETURNING) {
              throw new ConflictException(
                `Đơn ${order.code} phải ở trạng thái RETURNING để xếp chuyến hoàn liên kho (hiện tại: ${order.status})`,
              );
            }
            const physicalHub = order.currentDepotId ?? order.depotId;
            if (physicalHub !== fromDepot.id) {
              throw new BadRequestException(
                `Đơn hoàn ${order.code} không nằm tại kho xuất phát "${fromDepot.name}"`,
              );
            }
            if (!order.pickupDepotId || order.pickupDepotId !== toDepot.id) {
              throw new BadRequestException(
                `Đơn hoàn ${order.code} có kho lấy gốc khác với kho đích của chuyến ("${toDepot.name}")`,
              );
            }
          }
        }

        const now = new Date();
        const newTransferId = uuidv4();
        const transfer = manager.create(HubTransfer, {
          id: newTransferId,
          code: this.generateTransferCode(),
          fromDepotId: fromDepot.id,
          toDepotId: toDepot.id,
          direction,
          vehiclePlate: dto.vehiclePlate?.trim() || null,
          driverName: dto.driverName?.trim() || null,
          driverPhone: dto.driverPhone?.trim() || null,
          status: HubTransferStatus.CREATED,
          note: dto.note?.trim() || null,
          departedAt: null,
          arrivedAt: null,
          createdBy: user.sub,
          createdAt: now,
          updatedAt: now,
        });
        await manager.save(HubTransfer, transfer);

        const items = lockedOrders.map((ord) =>
          manager.create(HubTransferItem, {
            id: uuidv4(),
            transferId: transfer.id,
            orderId: ord.id,
            activeOrderId: ord.id,
            createdAt: now,
          }),
        );
        if (typeof manager.insert === 'function') {
          await manager.insert(HubTransferItem, items);
        } else {
          await manager.save(HubTransferItem, items);
        }

        return transfer.id;
      });
    } catch (err) {
      if (this.isDuplicateEntryError(err)) {
        throw new ConflictException(
          'Một hoặc nhiều đơn hàng đã được xếp vào chuyến trung chuyển khác đang hoạt động',
        );
      }
      throw err;
    }

    await this.invalidateDashboardCache();
    return this.findOne(transferId);
  }

  /**
   * POST /api/transfers/:id/dispatch
   * CREATED -> IN_TRANSIT, transitions FORWARD orders to IN_TRANSFER & records status history.
   */
  async dispatch(id: string, dto: TransferActionDto) {
    await this.dataSource.transaction(async (manager) => {
      const transfer = await manager.findOne(HubTransfer, {
        where: { id },
        lock: { mode: 'pessimistic_write' },
      });
      if (!transfer) {
        throw new NotFoundException(`Không tìm thấy chuyến trung chuyển với id=${id}`);
      }
      if (transfer.status !== HubTransferStatus.CREATED) {
        throw new ConflictException(
          `Chỉ có thể xuất bến chuyến ở trạng thái CREATED (hiện tại: ${transfer.status})`,
        );
      }

      const [fromDepot, toDepot, items] = await Promise.all([
        manager.findOne(Depot, { where: { id: transfer.fromDepotId } }),
        manager.findOne(Depot, { where: { id: transfer.toDepotId } }),
        manager.find(HubTransferItem, { where: { transferId: transfer.id } }),
      ]);

      const orderIds = items.map((it) => it.orderId).sort();
      if (orderIds.length === 0) {
        throw new ConflictException(
          `Chuyến trung chuyển ${transfer.code} không có đơn hàng nào, không thể xuất bến`,
        );
      }
      const orders = await manager.find(Order, {
        where: { id: In(orderIds) },
        order: { id: 'ASC' },
        lock: { mode: 'pessimistic_write' },
      });

      const now = new Date();
      transfer.status = HubTransferStatus.IN_TRANSIT;
      transfer.departedAt = now;
      if (dto?.note?.trim()) {
        transfer.note = transfer.note
          ? `${transfer.note} | Xuất bến: ${dto.note.trim()}`
          : dto.note.trim();
      }
      transfer.updatedAt = now;
      await manager.save(HubTransfer, transfer);

      const platePart = transfer.vehiclePlate ? ` - Xe ${transfer.vehiclePlate}` : '';
      const fromName = fromDepot?.name ?? transfer.fromDepotId;
      const toName = toDepot?.name ?? transfer.toDepotId;
      const historyNote =
        transfer.direction === HubTransferDirection.FORWARD
          ? `Đang trung chuyển từ ${fromName} đến ${toName}${platePart} (${transfer.code})`
          : `Đang trung chuyển hoàn hàng từ ${fromName} về ${toName}${platePart} (${transfer.code})`;

      const histories: OrderStatusHistory[] = [];
      for (const order of orders) {
        if (transfer.direction === HubTransferDirection.FORWARD) {
          order.status = OrderStatus.IN_TRANSFER;
        }
        order.updatedAt = now;
        histories.push(
          manager.create(OrderStatusHistory, {
            id: uuidv4(),
            orderId: order.id,
            status: order.status,
            note: historyNote,
            createdAt: now,
          }),
        );
      }

      if (orders.length > 0) {
        if (typeof manager.update === 'function' && typeof manager.insert === 'function') {
          const orderPatch: Partial<Order> =
            transfer.direction === HubTransferDirection.FORWARD
              ? { status: OrderStatus.IN_TRANSFER, updatedAt: now }
              : { updatedAt: now };
          await manager.update(Order, { id: In(orderIds) }, orderPatch);
          await manager.insert(OrderStatusHistory, histories);
        } else {
          await manager.save(Order, orders);
          await manager.save(OrderStatusHistory, histories);
        }
      }
    });

    await this.invalidateDashboardCache();
    return this.findOne(id);
  }

  /**
   * POST /api/transfers/:id/arrive
   * IN_TRANSIT -> ARRIVED, updates physical currentDepotId = toDepotId, clears activeOrderId,
   * sets FORWARD orders to AT_HUB (ready for destination Hub sort-ready -> NEW).
   */
  async arrive(id: string, dto: TransferActionDto) {
    await this.dataSource.transaction(async (manager) => {
      const transfer = await manager.findOne(HubTransfer, {
        where: { id },
        lock: { mode: 'pessimistic_write' },
      });
      if (!transfer) {
        throw new NotFoundException(`Không tìm thấy chuyến trung chuyển với id=${id}`);
      }
      if (transfer.status !== HubTransferStatus.IN_TRANSIT) {
        throw new ConflictException(
          `Chỉ có thể xác nhận cập bến khi chuyến đang IN_TRANSIT (hiện tại: ${transfer.status})`,
        );
      }

      const [toDepot, items] = await Promise.all([
        manager.findOne(Depot, { where: { id: transfer.toDepotId } }),
        manager.find(HubTransferItem, {
          where: { transferId: transfer.id },
          lock: { mode: 'pessimistic_write' },
        }),
      ]);

      const orderIds = items.map((it) => it.orderId).sort();
      const orders =
        orderIds.length > 0
          ? await manager.find(Order, {
              where: { id: In(orderIds) },
              order: { id: 'ASC' },
              lock: { mode: 'pessimistic_write' },
            })
          : [];

      const now = new Date();
      transfer.status = HubTransferStatus.ARRIVED;
      transfer.arrivedAt = now;
      if (dto?.note?.trim()) {
        transfer.note = transfer.note
          ? `${transfer.note} | Nhập kho đích: ${dto.note.trim()}`
          : dto.note.trim();
      }
      transfer.updatedAt = now;
      await manager.save(HubTransfer, transfer);

      for (const item of items) {
        item.activeOrderId = null;
      }
      if (items.length > 0) {
        if (typeof manager.update === 'function') {
          await manager.update(
            HubTransferItem,
            { transferId: transfer.id },
            { activeOrderId: null },
          );
        } else {
          await manager.save(HubTransferItem, items);
        }
      }

      const toName = toDepot?.name ?? transfer.toDepotId;
      const historyNote =
        transfer.direction === HubTransferDirection.FORWARD
          ? `Đã đến ${toName} (nhập kho đích từ chuyến ${transfer.code})`
          : `Đã đến ${toName} (hàng hoàn cập bến kho gốc từ chuyến ${transfer.code})`;

      const histories: OrderStatusHistory[] = [];
      for (const order of orders) {
        order.currentDepotId = transfer.toDepotId;
        order.hubArrivedAt = now;
        if (transfer.direction === HubTransferDirection.FORWARD) {
          order.status = OrderStatus.AT_HUB;
        }
        order.updatedAt = now;
        histories.push(
          manager.create(OrderStatusHistory, {
            id: uuidv4(),
            orderId: order.id,
            status: order.status,
            note: historyNote,
            createdAt: now,
          }),
        );
      }

      if (orders.length > 0) {
        if (typeof manager.update === 'function' && typeof manager.insert === 'function') {
          const orderPatch: Partial<Order> =
            transfer.direction === HubTransferDirection.FORWARD
              ? {
                  currentDepotId: transfer.toDepotId,
                  hubArrivedAt: now,
                  status: OrderStatus.AT_HUB,
                  updatedAt: now,
                }
              : {
                  currentDepotId: transfer.toDepotId,
                  hubArrivedAt: now,
                  updatedAt: now,
                };
          await manager.update(Order, { id: In(orderIds) }, orderPatch);
          await manager.insert(OrderStatusHistory, histories);
        } else {
          await manager.save(Order, orders);
          await manager.save(OrderStatusHistory, histories);
        }
      }
    });

    await this.invalidateDashboardCache();
    return this.findOne(id);
  }

  /**
   * POST /api/transfers/:id/cancel
   * CREATED -> CANCELLED, releases orders back into pending transfer pool.
   */
  async cancel(id: string, dto: TransferActionDto) {
    await this.dataSource.transaction(async (manager) => {
      const transfer = await manager.findOne(HubTransfer, {
        where: { id },
        lock: { mode: 'pessimistic_write' },
      });
      if (!transfer) {
        throw new NotFoundException(`Không tìm thấy chuyến trung chuyển với id=${id}`);
      }
      if (transfer.status !== HubTransferStatus.CREATED) {
        throw new ConflictException(
          `Chỉ có thể hủy chuyến trung chuyển khi đang ở trạng thái CREATED (hiện tại: ${transfer.status})`,
        );
      }

      const items = await manager.find(HubTransferItem, {
        where: { transferId: transfer.id },
        lock: { mode: 'pessimistic_write' },
      });

      const now = new Date();
      transfer.status = HubTransferStatus.CANCELLED;
      if (dto?.note?.trim()) {
        transfer.note = transfer.note
          ? `${transfer.note} | Hủy chuyến: ${dto.note.trim()}`
          : `Hủy chuyến: ${dto.note.trim()}`;
      }
      transfer.updatedAt = now;
      await manager.save(HubTransfer, transfer);

      for (const item of items) {
        item.activeOrderId = null;
      }
      if (items.length > 0) {
        if (typeof manager.update === 'function') {
          await manager.update(
            HubTransferItem,
            { transferId: transfer.id },
            { activeOrderId: null },
          );
        } else {
          await manager.save(HubTransferItem, items);
        }
      }
    });

    await this.invalidateDashboardCache();
    return this.findOne(id);
  }
}
