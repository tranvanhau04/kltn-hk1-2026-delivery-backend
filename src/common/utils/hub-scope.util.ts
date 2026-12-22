import { ForbiddenException } from '@nestjs/common';
import type { JwtPayload } from '../../auth/interfaces/jwt-payload.interface';
import { UserRole } from '../../entities/user.entity';

/**
 * Returns true if the caller has cross-hub global visibility (ADMIN).
 */
export function isGlobalHubRole(user?: Pick<JwtPayload, 'role'> | null): boolean {
  return user?.role === UserRole.ADMIN;
}

/**
 * Resolves the authoritative depotId (Hub) for read/write operations.
 *
 * Rules (1 Dispatcher = 1 Hub):
 * - ADMIN: trusts optional `requestedDepotId` (undefined = all Hubs).
 * - DISPATCHER: MUST have an assigned `user.depotId`. Never trusts a client-supplied
 *   `requestedDepotId` from another Hub (throws 403 Forbidden). When omitted, enforces `user.depotId`.
 * - Other roles: returns `requestedDepotId` unchanged (their own endpoint guards apply).
 */
export function resolveEffectiveDepotId(
  user: Pick<JwtPayload, 'role' | 'depotId'> | undefined,
  requestedDepotId?: string | null,
): string | undefined {
  const normalizedRequested = requestedDepotId?.trim() || undefined;

  if (!user) {
    throw new ForbiddenException('Không xác định được danh tính người dùng');
  }

  if (user.role === UserRole.ADMIN) {
    return normalizedRequested;
  }

  if (user.role === UserRole.DISPATCHER) {
    const assignedDepotId = user.depotId?.trim() || null;
    if (!assignedDepotId) {
      throw new ForbiddenException(
        'Tài khoản điều phối chưa được gán Hub quản lý. Vui lòng liên hệ Quản trị viên.',
      );
    }
    if (normalizedRequested && normalizedRequested !== assignedDepotId) {
      throw new ForbiddenException(
        `Bạn chỉ có quyền thao tác trên Hub được phân công (${assignedDepotId}), không được truy cập Hub ${normalizedRequested}.`,
      );
    }
    return assignedDepotId;
  }

  return normalizedRequested;
}

/**
 * Asserts that a DISPATCHER can operate on a resource belonging to `resourceDepotId`.
 * ADMIN always passes.
 */
export function assertDepotAccess(
  user: Pick<JwtPayload, 'role' | 'depotId'> | undefined,
  resourceDepotId: string | null | undefined,
  resourceLabel = 'dữ liệu',
): void {
  if (!user) {
    throw new ForbiddenException('Không xác định được danh tính người dùng');
  }
  if (user.role === UserRole.ADMIN) {
    return;
  }
  if (user.role !== UserRole.DISPATCHER) {
    return;
  }

  const assignedDepotId = resolveEffectiveDepotId(user);
  if (!resourceDepotId || resourceDepotId !== assignedDepotId) {
    throw new ForbiddenException(
      `Bạn không có quyền thao tác ${resourceLabel} thuộc Hub khác ngoài Hub được phân công.`,
    );
  }
}

/**
 * Asserts that a DISPATCHER can access an order located at any of its hub slots.
 * Checks physical currentDepotId first, then delivery depotId / pickupDepotId.
 */
export function assertOrderHubAccess(
  user: Pick<JwtPayload, 'role' | 'depotId'> | undefined,
  order: {
    currentDepotId?: string | null;
    depotId?: string | null;
    pickupDepotId?: string | null;
  },
  mode: 'READ' | 'WRITE_PHYSICAL' = 'READ',
): void {
  if (!user || user.role !== UserRole.DISPATCHER) {
    return;
  }
  const assignedDepotId = resolveEffectiveDepotId(user)!;

  if (mode === 'WRITE_PHYSICAL') {
    const physicalDepotId = order.currentDepotId ?? order.depotId ?? order.pickupDepotId ?? null;
    if (physicalDepotId !== assignedDepotId) {
      throw new ForbiddenException('Đơn hàng hiện không nằm tại Hub bạn được phân công quản lý.');
    }
    return;
  }

  const matchesAnyHub =
    order.currentDepotId === assignedDepotId ||
    order.depotId === assignedDepotId ||
    order.pickupDepotId === assignedDepotId;

  if (!matchesAnyHub) {
    throw new ForbiddenException('Bạn chỉ có quyền xem đơn hàng liên quan đến Hub được phân công.');
  }
}

/**
 * Hub authorization helper for middle-mile inter-hub transfers.
 * - VIEW: either origin (fromDepotId) or destination (toDepotId) hub matches.
 * - ORIGIN_ACTION (create / dispatch / cancel): must match fromDepotId.
 * - DESTINATION_ACTION (arrive): must match toDepotId.
 */
export function assertTransferHubAccess(
  user: Pick<JwtPayload, 'role' | 'depotId'> | undefined,
  transfer: { fromDepotId: string; toDepotId: string },
  action: 'VIEW' | 'ORIGIN_ACTION' | 'DESTINATION_ACTION',
): void {
  if (!user || user.role !== UserRole.DISPATCHER) {
    return;
  }
  const assignedDepotId = resolveEffectiveDepotId(user)!;

  if (action === 'ORIGIN_ACTION' && transfer.fromDepotId !== assignedDepotId) {
    throw new ForbiddenException(
      'Chỉ điều phối viên tại Hub gửi mới có quyền thực hiện thao tác này.',
    );
  }
  if (action === 'DESTINATION_ACTION' && transfer.toDepotId !== assignedDepotId) {
    throw new ForbiddenException('Chỉ điều phối viên tại Hub nhận mới có quyền xác nhận hàng đến.');
  }
  if (
    action === 'VIEW' &&
    transfer.fromDepotId !== assignedDepotId &&
    transfer.toDepotId !== assignedDepotId
  ) {
    throw new ForbiddenException(
      'Bạn chỉ có quyền xem chuyến trung chuyển đi hoặc đến Hub của mình.',
    );
  }
}
