import { Injectable, NotFoundException } from '@nestjs/common';
import { InjectRepository } from '@nestjs/typeorm';
import { Repository } from 'typeorm';
import { Order, OrderStatus, PickupMethod, ServiceType } from '../entities/order.entity';
import { OrderStatusHistory } from '../entities/order-status-history.entity';

export interface PublicTrackingTimelineItem {
  status: string;
  statusLabel: string;
  description: string;
  timestamp: Date;
}

export interface PublicTrackingResponse {
  code: string;
  status: OrderStatus;
  statusLabel: string;
  serviceType: ServiceType;
  pickupMethod: PickupMethod;
  itemName: string | null;
  weightKg: number;
  returnReason: string | null;
  pickupDepotName: string | null;
  currentDepotName: string | null;
  deliveryDepotName: string | null;
  sender: {
    name: string | null;
    area: string | null;
  };
  receiver: {
    name: string;
    phone: string;
    area: string;
  };
  createdAt: Date;
  updatedAt: Date;
  estimatedDeliveryAt: Date | null;
  timeline: PublicTrackingTimelineItem[];
}

const PUBLIC_STATUS_META: Record<string, { label: string; description: string }> = {
  [OrderStatus.CREATED]: {
    label: 'Đã tạo vận đơn',
    description: 'Đơn hàng đã được tạo và đang chờ xác nhận tiếp nhận.',
  },
  [OrderStatus.CONFIRMED]: {
    label: 'Đã xác nhận đơn',
    description: 'SmartExpress đã xác nhận vận đơn và đang chuẩn bị điều phối lấy hàng.',
  },
  [OrderStatus.PICKUP_ASSIGNED]: {
    label: 'Đã phân công lấy hàng',
    description: 'Tài xế lấy hàng đã được phân công đến điểm gửi.',
  },
  [OrderStatus.PICKING_UP]: {
    label: 'Đang đến lấy hàng',
    description: 'Tài xế đang trên đường đến nhận kiện hàng từ người gửi.',
  },
  [OrderStatus.PICKED_UP]: {
    label: 'Đã lấy hàng thành công',
    description: 'Tài xế đã nhận kiện hàng và đang vận chuyển về bưu cục.',
  },
  [OrderStatus.AT_HUB]: {
    label: 'Đã nhập kho bưu cục',
    description: 'Kiện hàng đã nhập kho bưu cục và đang được phân loại.',
  },
  [OrderStatus.READY_FOR_TRANSFER]: {
    label: 'Chờ trung chuyển liên kho',
    description: 'Kiện hàng đã phân loại xong và đang chờ xếp xe trung chuyển đến kho đích.',
  },
  [OrderStatus.IN_TRANSFER]: {
    label: 'Đang trung chuyển liên kho',
    description: 'Kiện hàng đang trên chuyến xe trung chuyển liên kho đến bưu cục giao.',
  },
  [OrderStatus.NEW]: {
    label: 'Sẵn sàng giao hàng',
    description: 'Đơn hàng đã phân luồng xong và sẵn sàng lên tuyến giao hàng.',
  },
  [OrderStatus.ASSIGNED]: {
    label: 'Đã phân công giao hàng',
    description: 'Đơn hàng đã được gán cho tài xế giao hàng.',
  },
  [OrderStatus.IN_TRANSIT]: {
    label: 'Đang giao hàng',
    description: 'Tài xế đang trên đường giao kiện hàng đến người nhận.',
  },
  [OrderStatus.DELIVERED]: {
    label: 'Giao hàng thành công',
    description: 'Kiện hàng đã được giao thành công đến người nhận.',
  },
  [OrderStatus.RESCHEDULED]: {
    label: 'Hẹn giao lại',
    description: 'Đơn hàng được lên lịch giao lại vào lượt giao tiếp theo.',
  },
  [OrderStatus.FAILED]: {
    label: 'Giao hàng không thành công',
    description: 'Lượt giao hàng chưa thành công, đang chờ xử lý tiếp theo.',
  },
  [OrderStatus.RETURNING]: {
    label: 'Đang hoàn hàng về người gửi',
    description: 'Kiện hàng đang được vận chuyển hoàn trả về người gửi.',
  },
  [OrderStatus.RETURNED]: {
    label: 'Đã hoàn hàng thành công',
    description: 'Kiện hàng đã được hoàn trả thành công về người gửi.',
  },
  [OrderStatus.CANCELLED]: {
    label: 'Đã hủy vận đơn',
    description: 'Vận đơn đã được hủy.',
  },
};

@Injectable()
export class PublicTrackingService {
  constructor(
    @InjectRepository(Order)
    private readonly orderRepo: Repository<Order>,
    @InjectRepository(OrderStatusHistory)
    private readonly historyRepo: Repository<OrderStatusHistory>,
  ) {}

  maskName(raw: string | null | undefined): string | null {
    if (!raw || !raw.trim()) return null;
    return raw
      .trim()
      .split(/\s+/)
      .map((word) => {
        if (word.length <= 1) return '*';
        return `${word[0]}${'*'.repeat(Math.min(word.length - 1, 5))}`;
      })
      .join(' ');
  }

  maskPhone(raw: string | null | undefined): string {
    if (!raw) return '***';
    const digits = raw.replace(/\D/g, '');
    if (digits.length < 7) {
      return `${digits.slice(0, 2)}***`;
    }
    return `${digits.slice(0, 3)}****${digits.slice(-3)}`;
  }

  /**
   * Extract only high-level district/city area so house numbers and street names are never exposed publicly.
   */
  extractPublicArea(rawAddress: string | null | undefined): string | null {
    if (!rawAddress || !rawAddress.trim()) return null;
    const segments = rawAddress
      .split(',')
      .map((s) => s.trim())
      .filter(Boolean);
    if (segments.length >= 2) {
      return segments.slice(-2).join(', ');
    }
    return 'Khu vực nội vùng';
  }

  private getStatusMeta(status: string): { label: string; description: string } {
    return (
      PUBLIC_STATUS_META[status] ?? {
        label: status,
        description: 'Đơn hàng đang được xử lý.',
      }
    );
  }

  private getStatusProgressRank(history: Pick<OrderStatusHistory, 'status' | 'note'>): number {
    // Distinguish destination-hub arrival AT_HUB from origin-hub intake AT_HUB within the same second
    if (history.status === (OrderStatus.AT_HUB as string) && history.note?.includes('Đã đến')) {
      return 9;
    }
    const rankMap: Record<string, number> = {
      [OrderStatus.CREATED]: 1,
      [OrderStatus.CONFIRMED]: 2,
      [OrderStatus.PICKUP_ASSIGNED]: 3,
      [OrderStatus.PICKING_UP]: 4,
      [OrderStatus.PICKED_UP]: 5,
      [OrderStatus.AT_HUB]: 6,
      [OrderStatus.READY_FOR_TRANSFER]: 7,
      [OrderStatus.IN_TRANSFER]: 8,
      [OrderStatus.NEW]: 10,
      [OrderStatus.ASSIGNED]: 11,
      [OrderStatus.IN_TRANSIT]: 12,
      [OrderStatus.RESCHEDULED]: 13,
      [OrderStatus.DELIVERED]: 14,
      [OrderStatus.FAILED]: 14,
      [OrderStatus.RETURNING]: 15,
      [OrderStatus.RETURNED]: 16,
      [OrderStatus.CANCELLED]: 17,
    };
    return rankMap[history.status] ?? 99;
  }

  async trackByOrderCode(orderCode: string): Promise<PublicTrackingResponse> {
    const normalizedCode = orderCode?.trim();
    if (!normalizedCode) {
      throw new NotFoundException('Không tìm thấy vận đơn');
    }

    const order = await this.orderRepo.findOne({
      where: { code: normalizedCode },
      relations: ['pickupDepot', 'currentDepot', 'depot'],
    });

    if (!order) {
      throw new NotFoundException(`Không tìm thấy vận đơn với mã ${normalizedCode}`);
    }

    const histories = await this.historyRepo.find({
      where: { orderId: order.id },
      order: { createdAt: 'ASC' },
    });

    histories.sort((a, b) => {
      const secA = Math.floor(new Date(a.createdAt).getTime() / 1000);
      const secB = Math.floor(new Date(b.createdAt).getTime() / 1000);
      if (secA !== secB) return secA - secB;
      const rankDiff = this.getStatusProgressRank(a) - this.getStatusProgressRank(b);
      if (rankDiff !== 0) return rankDiff;
      const msDiff = new Date(a.createdAt).getTime() - new Date(b.createdAt).getTime();
      if (msDiff !== 0) return msDiff;
      return a.id.localeCompare(b.id);
    });

    const currentMeta = this.getStatusMeta(order.status);
    const isReturnState =
      order.status === OrderStatus.RETURNING || order.status === OrderStatus.RETURNED;

    return {
      code: order.code,
      status: order.status,
      statusLabel: currentMeta.label,
      serviceType: order.serviceType,
      pickupMethod: order.pickupMethod,
      itemName: order.itemName ?? null,
      weightKg: Number(order.weightKg),
      returnReason: isReturnState ? (order.returnReason ?? null) : null,
      pickupDepotName: order.pickupDepot?.name ?? null,
      currentDepotName: order.currentDepot?.name ?? null,
      deliveryDepotName: order.depot?.name ?? null,
      sender: {
        name: this.maskName(order.senderName),
        area: this.extractPublicArea(order.pickupAddress),
      },
      receiver: {
        name: this.maskName(order.receiverName) ?? '***',
        phone: this.maskPhone(order.receiverPhone),
        area: this.extractPublicArea(order.deliveryAddress) ?? 'Khu vực nội vùng',
      },
      createdAt: order.createdAt,
      updatedAt: order.updatedAt,
      estimatedDeliveryAt: order.estimatedDeliveryAt ?? null,
      timeline: histories.map((h) => {
        const meta = this.getStatusMeta(h.status);
        const isTransferMilestone =
          h.status === (OrderStatus.READY_FOR_TRANSFER as string) ||
          h.status === (OrderStatus.IN_TRANSFER as string) ||
          (h.status === (OrderStatus.AT_HUB as string) && Boolean(h.note?.includes('Đã đến')));
        return {
          status: h.status,
          statusLabel: meta.label,
          description: isTransferMilestone && h.note ? h.note : meta.description,
          timestamp: h.createdAt,
        };
      }),
    };
  }
}
