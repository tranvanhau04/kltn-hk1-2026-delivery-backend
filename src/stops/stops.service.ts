import {
  BadRequestException,
  ConflictException,
  ForbiddenException,
  Inject,
  Injectable,
  Logger,
  NotFoundException,
  Optional,
} from '@nestjs/common';
import { CACHE_MANAGER } from '@nestjs/cache-manager';
import type { Cache } from 'cache-manager';
import { InjectRepository } from '@nestjs/typeorm';
import { DataSource, In, Repository } from 'typeorm';
import * as fs from 'fs';
import { v4 as uuidv4 } from 'uuid';

import { Stop } from '../entities/stop.entity';
import { CodSettlementStatus, FeePayer, Order, OrderStatus } from '../entities/order.entity';
import { Route } from '../entities/route.entity';
import { Shift, ShiftStatus } from '../entities/shift.entity';
import { Driver, DriverShiftStatus } from '../entities/driver.entity';
import { ProofOfDelivery } from '../entities/proof-of-delivery.entity';
import { OrderStatusHistory } from '../entities/order-status-history.entity';
import { UserRole } from '../entities/user.entity';
import type { JwtPayload } from '../auth/interfaces/jwt-payload.interface';
import { SubmitPodDto } from './dto/submit-pod.dto';
import { FailStopDto } from './dto/fail-stop.dto';
import { validateImageDetailed } from './utils/validate-image-magic';
import { S3Service } from '../s3/s3.service';
import {
  evaluatePodCodCollection,
  getExpectedDriverCollectAmount,
  roundMoney,
} from '../common/utils/cod-accounting.util';

@Injectable()
export class StopsService {
  private readonly logger = new Logger(StopsService.name);

  constructor(
    private readonly dataSource: DataSource,

    @InjectRepository(Stop)
    private readonly stopRepo: Repository<Stop>,

    @InjectRepository(Route)
    private readonly routeRepo: Repository<Route>,

    @InjectRepository(Order)
    private readonly orderRepo: Repository<Order>,

    @InjectRepository(Shift)
    private readonly shiftRepo: Repository<Shift>,

    @InjectRepository(ProofOfDelivery)
    private readonly podRepo: Repository<ProofOfDelivery>,

    @InjectRepository(OrderStatusHistory)
    private readonly historyRepo: Repository<OrderStatusHistory>,

    private readonly s3Service: S3Service,

    @Optional()
    @Inject(CACHE_MANAGER)
    private readonly cacheManager?: Cache,
  ) {}

  private async invalidateDashboardCache(): Promise<void> {
    if (this.cacheManager) {
      await this.cacheManager.del('dashboard_stats').catch(() => undefined);
    }
  }

  // ─────────────────────────────────────────────────────────────────────────────
  // Helper: Safely delete uploaded file from filesystem
  // ─────────────────────────────────────────────────────────────────────────────
  private async safeDeleteFile(filePath?: string) {
    if (!filePath) return;
    try {
      if (fs.existsSync(filePath)) {
        await fs.promises.unlink(filePath);
      }
    } catch (err: unknown) {
      const message = err instanceof Error ? err.message : String(err);
      this.logger.error(`Không thể xóa file rác: ${filePath}`, message);
    }
  }

  // ─────────────────────────────────────────────────────────────────────────────
  // KLTN-84: PATCH /stops/:id/arrived
  // ─────────────────────────────────────────────────────────────────────────────
  async markArrived(stopId: string, user: JwtPayload) {
    const stop = await this.stopRepo.findOne({
      where: { id: stopId },
      relations: ['order'],
    });

    if (!stop) {
      throw new NotFoundException(`Không tìm thấy điểm dừng với id=${stopId}`);
    }

    const route = await this.routeRepo.findOne({ where: { id: stop.routeId } });
    if (!route) {
      throw new NotFoundException(`Không tìm thấy lộ trình của điểm dừng này`);
    }

    if (user.role === UserRole.DRIVER && route.driverId !== user.sub) {
      throw new ForbiddenException(`Bạn không được phân công lộ trình này`);
    }

    if (stop.order?.status === OrderStatus.CANCELLED) {
      throw new ConflictException('Đơn hàng đã bị hủy, không thể thực hiện giao nhận.');
    }

    // Terminal state COMPLETED cannot be marked ARRIVED
    if (stop.status === 'COMPLETED') {
      throw new BadRequestException(
        `Điểm dừng đã ở trạng thái COMPLETED, không thể chuyển sang ARRIVED`,
      );
    }

    // If already ARRIVED, return existing timestamp idempotently
    if (stop.status === 'ARRIVED') {
      return {
        success: true,
        data: {
          stopId: stop.id,
          status: stop.status,
          arrivedAt: stop.arrivedAt,
        },
      };
    }

    stop.status = 'ARRIVED';
    stop.arrivedAt = new Date();
    await this.stopRepo.save(stop);

    // Transition parent route from PLANNED -> IN_PROGRESS upon first stop arrival
    if (route.status === 'PLANNED') {
      route.status = 'IN_PROGRESS';
      await this.routeRepo.save(route);
    }

    // KLTN: Nếu đơn hàng trước đó đang ở trạng thái RESCHEDULED, FAILED hoặc ASSIGNED,
    // khi tài xế đã đến nơi giao lại, cập nhật đơn hàng sang IN_TRANSIT để tiếp tục quy trình giao
    if (
      stop.order &&
      [OrderStatus.RESCHEDULED, OrderStatus.FAILED, OrderStatus.ASSIGNED].includes(
        stop.order.status,
      )
    ) {
      stop.order.status = OrderStatus.IN_TRANSIT;
      stop.order.updatedAt = new Date();
      await this.orderRepo.save(stop.order);

      const history = this.historyRepo.create({
        id: uuidv4(),
        orderId: stop.order.id,
        status: OrderStatus.IN_TRANSIT,
        note: 'Tài xế đã có mặt tại điểm giao hàng (đang giao lại)',
        createdAt: new Date(),
      });
      await this.historyRepo.save(history);
    }

    return {
      success: true,
      data: {
        stopId: stop.id,
        status: stop.status,
        arrivedAt: stop.arrivedAt,
      },
    };
  }

  // ─────────────────────────────────────────────────────────────────────────────
  // KLTN-85: POST /stops/:id/pod
  // ─────────────────────────────────────────────────────────────────────────────
  async submitPod(
    stopId: string,
    dto: SubmitPodDto,
    file: Express.Multer.File | undefined,
    user: JwtPayload,
  ) {
    // 1. Validate file existence
    if (!file) {
      throw new BadRequestException('Vui lòng tải lên ảnh chụp kiện hàng (field "file")');
    }

    // 1b. Validate ảnh đa tầng (Magic Bytes + Sharp deep decode + pixel limits)
    const validation = await validateImageDetailed(file.buffer);
    if (!validation.isValid) {
      throw new BadRequestException(validation.errorMessage || 'Ảnh tải lên không hợp lệ.');
    }

    // 2. Fetch stop & relations
    const stop = await this.stopRepo.findOne({
      where: { id: stopId },
      relations: ['order'],
    });

    if (!stop) {
      throw new NotFoundException(`Không tìm thấy điểm dừng với id=${stopId}`);
    }

    const route = await this.routeRepo.findOne({ where: { id: stop.routeId } });
    if (!route) {
      throw new NotFoundException(`Không tìm thấy lộ trình của điểm dừng này`);
    }

    if (user.role === UserRole.DRIVER && route.driverId !== user.sub) {
      throw new ForbiddenException(`Bạn không có quyền cập nhật điểm dừng này`);
    }

    // 3. State & Idempotency protection (Prevent double-COD and double-completion)
    if (stop.status === 'COMPLETED') {
      throw new ConflictException(
        'Điểm dừng này đã được giao hàng thành công trước đó (tránh ghi nhận 2 lần).',
      );
    }

    const existingPod = await this.podRepo.findOne({ where: { stopId } });

    // 4. Validate order and COD amount
    const order = stop.order;
    if (!order) {
      throw new BadRequestException('Điểm dừng không gắn với đơn hàng nào hợp lệ');
    }

    if (order.status === OrderStatus.CANCELLED) {
      throw new ConflictException('Đơn hàng đã bị hủy, không thể thực hiện giao nhận.');
    }

    const expectedCod = getExpectedDriverCollectAmount(order);

    if (dto.codCollected !== undefined && dto.codCollected !== null) {
      const collected = roundMoney(Number(dto.codCollected));
      if (isNaN(collected) || collected < 0 || collected > expectedCod) {
        throw new BadRequestException(
          `Số tiền COD thực thu (${collected}) không hợp lệ (phải từ 0 đến ${expectedCod})`,
        );
      }
    }

    // Upload ảnh lên S3 Private Bucket trước khi mở DB Transaction (sử dụng format đã xác thực)
    const { key: photoKey } = await this.s3Service.uploadFile(file, 'pod', validation.format);

    // 5. Execute Database Transaction with Canonical Lock Order: shifts -> orders -> stops
    const queryRunner = this.dataSource.createQueryRunner();
    await queryRunner.connect();
    await queryRunner.startTransaction();

    try {
      // 5.1. Lock active OPEN shift first (Canonical Lock Order: shifts -> orders -> stops)
      // Require an OPEN shift so collected COD cash is never orphaned from shift reconciliation
      const activeShift = await queryRunner.manager.findOne(Shift, {
        where: { driverId: route.driverId, status: ShiftStatus.OPEN },
        order: { startTime: 'DESC' },
        lock: { mode: 'pessimistic_write' },
      });

      if (!activeShift) {
        throw new BadRequestException(
          'Vui lòng mở ca làm việc trước khi xác nhận giao hàng và thu COD.',
        );
      }

      // 5.2. Lock Order (pessimistic_write) and re-validate status & COD bounds
      const lockedOrder = await queryRunner.manager.findOne(Order, {
        where: { id: order.id },
        lock: { mode: 'pessimistic_write' },
      });

      if (!lockedOrder) {
        throw new NotFoundException(`Không tìm thấy đơn hàng với id=${order.id}`);
      }

      if (lockedOrder.status === OrderStatus.CANCELLED) {
        throw new ConflictException('Đơn hàng đã bị hủy, không thể thực hiện giao nhận.');
      }

      // 5.3. Lock Stop (pessimistic_write) and re-verify idempotency inside transaction
      const lockedStop = await queryRunner.manager.findOne(Stop, {
        where: { id: stopId },
        lock: { mode: 'pessimistic_write' },
      });

      if (!lockedStop) {
        throw new NotFoundException(`Không tìm thấy điểm dừng với id=${stopId}`);
      }

      if (lockedStop.status === 'COMPLETED') {
        throw new ConflictException(
          'Điểm dừng này đã được giao hàng thành công trước đó (tránh ghi nhận 2 lần).',
        );
      }

      const lockedExpectedCod = getExpectedDriverCollectAmount(lockedOrder);
      let finalCod = lockedExpectedCod;

      if (dto.codCollected !== undefined && dto.codCollected !== null) {
        const collected = roundMoney(Number(dto.codCollected));
        if (isNaN(collected) || collected < 0 || collected > lockedExpectedCod) {
          throw new BadRequestException(
            `Số tiền COD thực thu (${collected}) không hợp lệ (phải từ 0 đến ${lockedExpectedCod})`,
          );
        }
        finalCod = collected;
      }

      const codEvaluation = evaluatePodCodCollection(lockedExpectedCod, finalCod);
      const totalShippingFee = roundMoney(
        (Number(lockedOrder.deliveryFee) || 0) + (Number(lockedOrder.insuranceFee) || 0),
      );
      const isZeroCodSenderShopOrder =
        Boolean(lockedOrder.customerId) &&
        lockedOrder.feePayer === FeePayer.SENDER &&
        lockedExpectedCod <= 0 &&
        totalShippingFee > 0;
      const now = new Date();

      // 5.4. Create or Update ProofOfDelivery record (Lưu Object Key: pod/pod-xxx.jpg)
      const txExistingPod =
        (await queryRunner.manager.findOne(ProofOfDelivery, {
          where: { stopId: lockedStop.id },
        })) ?? existingPod;

      let pod: ProofOfDelivery;
      if (txExistingPod) {
        txExistingPod.photoUrl = photoKey;
        txExistingPod.codCollected = finalCod;
        txExistingPod.failureReason = null;
        txExistingPod.rescheduledDate = null;
        txExistingPod.confirmedAt = now;
        pod = await queryRunner.manager.save(txExistingPod);
      } else {
        pod = queryRunner.manager.create(ProofOfDelivery, {
          id: uuidv4(),
          stopId: lockedStop.id,
          photoUrl: photoKey,
          codCollected: finalCod,
          failureReason: null,
          rescheduledDate: null,
          confirmedAt: now,
        });
        await queryRunner.manager.save(pod);
      }

      // 5.5. Update Stop: status = 'COMPLETED'
      lockedStop.status = 'COMPLETED';
      if (!lockedStop.arrivedAt) {
        lockedStop.arrivedAt = now;
      }
      await queryRunner.manager.save(lockedStop);

      // 5.6. Update Order: status = DELIVERED + COD settlement & shortfall evaluation
      lockedOrder.status = OrderStatus.DELIVERED;
      if (isZeroCodSenderShopOrder) {
        // Zero-COD SENDER-paid Shop order has no driver cash to reconcile at Hub,
        // so mark RECONCILED_AT_HUB with settledShopCodAmount=0 to ensure shipping fee is billed in CodPayoutsService.
        lockedOrder.codSettlementStatus = CodSettlementStatus.RECONCILED_AT_HUB;
        lockedOrder.shortfallAmount = 0;
        lockedOrder.settledShopCodAmount = 0;
        lockedOrder.platformFeeCollected = 0;
      } else {
        lockedOrder.codSettlementStatus = codEvaluation.codSettlementStatus;
        lockedOrder.shortfallAmount = codEvaluation.shortfallAmount;
        lockedOrder.settledShopCodAmount = codEvaluation.settledShopCodAmount;
        lockedOrder.platformFeeCollected = codEvaluation.platformFeeCollected;
      }
      lockedOrder.updatedAt = now;
      await queryRunner.manager.save(lockedOrder);

      // 5.7. Append OrderStatusHistory
      const baseNote = dto.notes?.trim()
        ? `Giao thành công: ${dto.notes.trim()}`
        : 'Giao hàng thành công';
      const noteText =
        codEvaluation.codSettlementStatus === CodSettlementStatus.SHORTFALL_PENDING_REVIEW
          ? `${baseNote} — Thu thiếu COD: thực thu ${finalCod.toLocaleString('vi-VN')} / phải thu ${lockedExpectedCod.toLocaleString('vi-VN')} VNĐ (chờ duyệt đối soát)`
          : baseNote;
      const history = queryRunner.manager.create(OrderStatusHistory, {
        id: uuidv4(),
        orderId: lockedOrder.id,
        status: OrderStatus.DELIVERED,
        note: noteText,
        createdAt: now,
      });
      await queryRunner.manager.save(history);

      // 5.8. Accumulate ACTUAL collected COD (finalCod) into locked activeShift
      if (finalCod > 0) {
        await queryRunner.manager.increment(
          Shift,
          { id: activeShift.id },
          'codCollected',
          finalCod,
        );
        activeShift.codCollected = roundMoney(Number(activeShift.codCollected || 0) + finalCod);
      }
      const shiftCodTotal = roundMoney(Number(activeShift.codCollected));

      // 5.9. Ensure route is linked to activeShift so reconciliation can trace every delivered POD
      let routeDirty = false;
      if (!route.shiftId) {
        route.shiftId = activeShift.id;
        routeDirty = true;
      }

      // 5.10. Transition route status (PLANNED -> IN_PROGRESS, or COMPLETED when all stops done)
      const pendingStopsCount = await queryRunner.manager.count(Stop, {
        where: {
          routeId: route.id,
          status: In(['PENDING', 'ARRIVED']),
        },
      });

      if (pendingStopsCount === 0) {
        route.status = 'COMPLETED';
        routeDirty = true;
        // Reset driver back to ONLINE_READY since activeShift is still OPEN
        await queryRunner.manager.update(
          Driver,
          { userId: route.driverId },
          { currentShiftStatus: DriverShiftStatus.ONLINE_READY },
        );
      } else if (route.status === 'PLANNED') {
        route.status = 'IN_PROGRESS';
        routeDirty = true;
      }

      if (routeDirty) {
        await queryRunner.manager.save(route);
      }

      await queryRunner.commitTransaction();
      await this.invalidateDashboardCache();

      // Sinh Presigned URL tạm thời để client xem lại ngay
      const presignedUrl = await this.s3Service.getPresignedUrl(photoKey);

      return {
        success: true,
        data: {
          stopId: lockedStop.id,
          stopStatus: lockedStop.status,
          orderStatus: lockedOrder.status,
          codCollected: finalCod,
          expectedCollectAmount: lockedExpectedCod,
          shortfallAmount: codEvaluation.shortfallAmount,
          codSettlementStatus: lockedOrder.codSettlementStatus,
          shiftCodCollected: shiftCodTotal,
          photoUrl: presignedUrl,
        },
      };
    } catch (err) {
      await queryRunner.rollbackTransaction();
      // Rollback: Xóa file rác trên S3 kèm retry & orphan logging
      await this.s3Service.deleteFileWithRetry(photoKey);
      this.logger.error(`Lỗi khi lưu POD điểm dừng ${stopId}:`, err);
      throw err;
    } finally {
      await queryRunner.release();
    }
  }

  // ─────────────────────────────────────────────────────────────────────────────
  // KLTN-86: POST /stops/:id/fail
  // ─────────────────────────────────────────────────────────────────────────────
  async failStop(
    stopId: string,
    dto: FailStopDto,
    file: Express.Multer.File | undefined,
    user: JwtPayload,
  ) {
    // 0. Validate ảnh nếu có file đính kèm
    let verifiedFormat = 'jpg';
    if (file) {
      const validation = await validateImageDetailed(file.buffer);
      if (!validation.isValid) {
        throw new BadRequestException(validation.errorMessage || 'Ảnh tải lên không hợp lệ.');
      }
      if (validation.format) {
        verifiedFormat = validation.format;
      }
    }

    // 1. Business validations for action vs rescheduledDate
    if (dto.action === 'RESCHEDULED') {
      if (!dto.rescheduledDate) {
        throw new BadRequestException('rescheduledDate là bắt buộc khi action là RESCHEDULED');
      }
      const rescheduleTime = new Date(dto.rescheduledDate).getTime();
      if (isNaN(rescheduleTime) || rescheduleTime <= Date.now()) {
        throw new BadRequestException(
          'rescheduledDate phải là một mốc thời gian hợp lệ trong tương lai',
        );
      }
    } else if (dto.action === 'FAILED') {
      if (dto.rescheduledDate) {
        throw new BadRequestException('rescheduledDate không được truyền khi action là FAILED');
      }
    }

    // 2. Fetch stop & relations
    const stop = await this.stopRepo.findOne({
      where: { id: stopId },
      relations: ['order'],
    });

    if (!stop) {
      throw new NotFoundException(`Không tìm thấy điểm dừng với id=${stopId}`);
    }

    const route = await this.routeRepo.findOne({ where: { id: stop.routeId } });
    if (!route) {
      throw new NotFoundException(`Không tìm thấy lộ trình của điểm dừng này`);
    }

    if (user.role === UserRole.DRIVER && route.driverId !== user.sub) {
      throw new ForbiddenException(`Bạn không có quyền cập nhật điểm dừng này`);
    }

    // 3. State & Idempotency protection: Điểm dừng đã hoàn thành không thể chuyển trạng thái
    if (stop.status === 'COMPLETED') {
      await this.safeDeleteFile(file?.path);
      throw new ConflictException(
        `Điểm dừng đã hoàn thành thành công, không thể chuyển sang ${dto.action}`,
      );
    }

    const order = stop.order;
    if (!order) {
      throw new BadRequestException('Điểm dừng không gắn với đơn hàng nào hợp lệ');
    }

    if (order.status === OrderStatus.CANCELLED) {
      await this.safeDeleteFile(file?.path);
      throw new ConflictException('Đơn hàng đã bị hủy, không thể thực hiện giao nhận.');
    }

    // Upload ảnh minh chứng thất bại lên S3 (nếu có)
    let photoKey: string | null = null;
    if (file) {
      const uploadResult = await this.s3Service.uploadFile(file, 'pod', verifiedFormat);
      photoKey = uploadResult.key;
    }

    const rescheduledDate = dto.action === 'RESCHEDULED' ? new Date(dto.rescheduledDate!) : null;

    // 4. Execute Database Transaction with Pessimistic Write Locks (prevent race with submitPod)
    const queryRunner = this.dataSource.createQueryRunner();
    await queryRunner.connect();
    await queryRunner.startTransaction();

    try {
      // Canonical lock order matching submitPod: Order -> Stop -> Route
      const lockedOrder = await queryRunner.manager.findOne(Order, {
        where: { id: order.id },
        lock: { mode: 'pessimistic_write' },
      });
      if (!lockedOrder) {
        throw new BadRequestException('Điểm dừng không gắn với đơn hàng nào hợp lệ');
      }

      const lockedStop = await queryRunner.manager.findOne(Stop, {
        where: { id: stopId },
        lock: { mode: 'pessimistic_write' },
      });
      if (!lockedStop) {
        throw new NotFoundException(`Không tìm thấy điểm dừng với id=${stopId}`);
      }

      const lockedRoute = await queryRunner.manager.findOne(Route, {
        where: { id: lockedStop.routeId },
        lock: { mode: 'pessimistic_write' },
      });
      if (!lockedRoute) {
        throw new NotFoundException(`Không tìm thấy lộ trình của điểm dừng này`);
      }

      // Re-verify terminal state inside lock to prevent overwriting a concurrently delivered POD/COD
      if (lockedStop.status === 'COMPLETED' || lockedOrder.status === OrderStatus.DELIVERED) {
        throw new ConflictException(
          `Điểm dừng/đơn hàng đã hoàn thành giao thành công, không thể chuyển sang ${dto.action}`,
        );
      }
      if (lockedOrder.status === OrderStatus.CANCELLED) {
        throw new ConflictException('Đơn hàng đã bị hủy, không thể thực hiện giao nhận.');
      }

      const lockedPod = await queryRunner.manager.findOne(ProofOfDelivery, {
        where: { stopId: lockedStop.id },
        lock: { mode: 'pessimistic_write' },
      });

      // 4.1. Create or Update ProofOfDelivery record (Failure Evidence - Lưu Object Key)
      let pod: ProofOfDelivery;
      if (lockedPod) {
        if (photoKey) lockedPod.photoUrl = photoKey;
        lockedPod.codCollected = 0;
        lockedPod.failureReason = dto.failureReason;
        lockedPod.rescheduledDate = rescheduledDate;
        lockedPod.confirmedAt = new Date();
        pod = await queryRunner.manager.save(lockedPod);
      } else {
        pod = queryRunner.manager.create(ProofOfDelivery, {
          id: uuidv4(),
          stopId: lockedStop.id,
          photoUrl: photoKey,
          codCollected: 0,
          failureReason: dto.failureReason,
          rescheduledDate,
          confirmedAt: new Date(),
        });
        await queryRunner.manager.save(pod);
      }

      // 4.2. Update Stop status
      const newStopStatus = dto.action === 'RESCHEDULED' ? 'SKIPPED' : 'FAILED';
      lockedStop.status = newStopStatus;
      if (!lockedStop.arrivedAt) {
        lockedStop.arrivedAt = new Date();
      }
      await queryRunner.manager.save(lockedStop);

      // 4.3. Update Order status
      const newOrderStatus =
        dto.action === 'RESCHEDULED' ? OrderStatus.RESCHEDULED : OrderStatus.FAILED;
      lockedOrder.status = newOrderStatus;
      lockedOrder.updatedAt = new Date();
      await queryRunner.manager.save(lockedOrder);

      // 4.4. Append OrderStatusHistory
      const noteText =
        dto.action === 'RESCHEDULED'
          ? `Hẹn giao lại: ${dto.rescheduledDate}. Lý do: ${dto.failureReason}`
          : `Giao thất bại: ${dto.failureReason}`;
      const history = queryRunner.manager.create(OrderStatusHistory, {
        id: uuidv4(),
        orderId: lockedOrder.id,
        status: newOrderStatus,
        note: noteText,
        createdAt: new Date(),
      });
      await queryRunner.manager.save(history);

      // 4.5. Check route auto-completion
      const pendingStopsCount = await queryRunner.manager.count(Stop, {
        where: {
          routeId: lockedRoute.id,
          status: In(['PENDING', 'ARRIVED']),
        },
      });

      if (pendingStopsCount === 0) {
        lockedRoute.status = 'COMPLETED';
        await queryRunner.manager.save(lockedRoute);

        // Reset driver back to ONLINE_READY if their shift is still OPEN
        const openShift = await queryRunner.manager.findOne(Shift, {
          where: { driverId: lockedRoute.driverId, status: ShiftStatus.OPEN },
        });
        if (openShift) {
          await queryRunner.manager.update(
            Driver,
            { userId: lockedRoute.driverId },
            { currentShiftStatus: DriverShiftStatus.ONLINE_READY },
          );
        }
      }

      await queryRunner.commitTransaction();
      await this.invalidateDashboardCache();

      const presignedUrl = photoKey ? await this.s3Service.getPresignedUrl(photoKey) : null;

      return {
        success: true,
        data: {
          stopId: lockedStop.id,
          stopStatus: lockedStop.status,
          orderStatus: lockedOrder.status,
          action: dto.action,
          failureReason: dto.failureReason,
          rescheduledDate: rescheduledDate,
          photoUrl: presignedUrl,
        },
      };
    } catch (err) {
      await queryRunner.rollbackTransaction();
      if (photoKey) {
        await this.s3Service.deleteFileWithRetry(photoKey);
      }
      this.logger.error(`Lỗi khi xử lý thất bại cho điểm dừng ${stopId}:`, err);
      throw err;
    } finally {
      await queryRunner.release();
    }
  }

  /**
   * GET /api/stops/:id
   * Chi tiết điểm dừng kèm đơn hàng và ProofOfDelivery (nếu có).
   */
  async getStopDetail(stopId: string, user?: JwtPayload) {
    const stop = await this.stopRepo.findOne({
      where: { id: stopId },
      relations: ['order', 'order.customer'],
    });

    if (!stop) {
      throw new NotFoundException(`Không tìm thấy điểm dừng với id=${stopId}`);
    }

    if (user?.role === UserRole.DRIVER) {
      const route = await this.routeRepo.findOne({ where: { id: stop.routeId } });
      if (!route || route.driverId !== user.sub) {
        throw new ForbiddenException(`Bạn không được phân công lộ trình của điểm dừng này`);
      }
    }

    const pod = await this.podRepo.findOne({ where: { stopId } });
    const resolvedPhotoUrl = pod?.photoUrl
      ? await this.s3Service.getPresignedUrl(pod.photoUrl)
      : null;
    const rescheduledDate = pod?.rescheduledDate ?? null;
    const failureReason = pod?.failureReason ?? null;
    const confirmedAt = pod?.confirmedAt ?? null;

    return {
      success: true,
      data: {
        id: stop.id,
        routeId: stop.routeId,
        orderId: stop.orderId,
        sequenceNo: stop.sequenceNo,
        status: stop.status,
        arrivedAt: stop.arrivedAt,
        rescheduledDate,
        failureReason,
        confirmedAt,
        pod: pod
          ? {
              id: pod.id,
              stopId: pod.stopId,
              failureReason: pod.failureReason,
              rescheduledDate: pod.rescheduledDate,
              confirmedAt: pod.confirmedAt,
              photoUrl: resolvedPhotoUrl,
              codCollected: Number(pod.codCollected) || 0,
            }
          : null,
        order: stop.order
          ? {
              id: stop.order.id,
              code: stop.order.code,
              receiverName: stop.order.receiverName,
              receiverPhone: stop.order.receiverPhone,
              deliveryAddress: stop.order.deliveryAddress,
              latitude: Number(stop.order.latitude),
              longitude: Number(stop.order.longitude),
              weightKg: Number(stop.order.weightKg),
              volumeM3: Number(stop.order.volumeM3),
              itemName: stop.order.itemName ?? null,
              senderName: stop.order.senderName || stop.order.customer?.fullName || null,
              senderPhone: stop.order.senderPhone || stop.order.customer?.phone || null,
              pickupAddress: stop.order.pickupAddress ?? null,
              serviceType: stop.order.serviceType ?? 'STANDARD',
              pickupMethod: stop.order.pickupMethod ?? 'DROP_OFF_AT_HUB',
              declaredValue: Number(stop.order.declaredValue ?? 0),
              notes: stop.order.notes ?? null,
              customer: stop.order.customer
                ? {
                    fullName: stop.order.customer.fullName,
                    phone: stop.order.customer.phone ?? null,
                  }
                : null,
              codAmount: Number(stop.order.codAmount),
              deliveryFee: Number(stop.order.deliveryFee ?? 0),
              insuranceFee: Number(stop.order.insuranceFee ?? 0),
              feePayer: stop.order.feePayer ?? 'SENDER',
              driverCollectAmount:
                stop.order.driverCollectAmount !== undefined &&
                stop.order.driverCollectAmount !== null
                  ? Number(stop.order.driverCollectAmount)
                  : Number(stop.order.codAmount ?? 0),
              codSettlementStatus: stop.order.codSettlementStatus ?? CodSettlementStatus.NONE,
              shortfallAmount: Number(stop.order.shortfallAmount ?? 0),
              status: stop.order.status,
              rescheduledDate,
              failureReason,
              confirmedAt,
            }
          : null,
      },
    };
  }
}
