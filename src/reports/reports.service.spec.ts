import { Test, TestingModule } from '@nestjs/testing';
import { getRepositoryToken } from '@nestjs/typeorm';
import { BadRequestException, NotFoundException } from '@nestjs/common';
import { DataSource } from 'typeorm';
import { ReportsService } from './reports.service';
import { CodSettlementStatus, FeePayer, Order, OrderStatus } from '../entities/order.entity';
import { Shift, ShiftStatus } from '../entities/shift.entity';
import { Driver, DriverShiftStatus } from '../entities/driver.entity';
import { UserRole } from '../entities/user.entity';
import { S3Service } from '../s3/s3.service';
import * as ExcelJS from 'exceljs';
import { ReconcileShiftDto } from './dto/reconcile-shift.dto';
import { JwtPayload } from '../auth/interfaces/jwt-payload.interface';

describe('ReportsService', () => {
  let service: ReportsService;

  const mockOrderQb = {
    select: jest.fn().mockReturnThis(),
    where: jest.fn().mockReturnThis(),
    andWhere: jest.fn().mockReturnThis(),
    groupBy: jest.fn().mockReturnThis(),
    orderBy: jest.fn().mockReturnThis(),
    getRawOne: jest.fn(),
    getRawMany: jest.fn(),
    getMany: jest.fn(),
  };

  const mockShiftQb = {
    leftJoinAndSelect: jest.fn().mockReturnThis(),
    leftJoin: jest.fn().mockReturnThis(),
    addSelect: jest.fn().mockReturnThis(),
    where: jest.fn().mockReturnThis(),
    andWhere: jest.fn().mockReturnThis(),
    orderBy: jest.fn().mockReturnThis(),
    getRawAndEntities: jest.fn(),
  };

  const mockOrderRepo = {
    createQueryBuilder: jest.fn(() => mockOrderQb),
  };

  const mockShiftRepo = {
    createQueryBuilder: jest.fn(() => mockShiftQb),
    findOne: jest.fn(),
    find: jest.fn(),
    save: jest.fn(),
  };

  const mockDriverRepo = {
    save: jest.fn(),
  };

  const mockQueryBuilder = {
    update: jest.fn().mockReturnThis(),
    set: jest.fn().mockReturnThis(),
    where: jest.fn().mockReturnThis(),
    execute: jest.fn().mockResolvedValue({ affected: 1 }),
  };

  const mockEntityManager = {
    findOne: jest.fn(),
    find: jest.fn(),
    save: jest.fn(),
    query: jest.fn().mockResolvedValue([]),
    createQueryBuilder: jest.fn(() => mockQueryBuilder),
  };

  const mockDataSource = {
    transaction: jest.fn(async (cb: (manager: typeof mockEntityManager) => Promise<unknown>) => {
      return cb(mockEntityManager);
    }),
    query: jest.fn(),
  };

  const mockS3Service = {
    getPresignedUrl: jest.fn().mockResolvedValue('https://presigned.s3.url/image.jpg'),
    uploadFile: jest.fn(),
    deleteFileWithRetry: jest.fn(),
  };

  beforeEach(async () => {
    jest.clearAllMocks();
    mockEntityManager.query.mockResolvedValue([]);
    const module: TestingModule = await Test.createTestingModule({
      providers: [
        ReportsService,
        { provide: getRepositoryToken(Order), useValue: mockOrderRepo },
        { provide: getRepositoryToken(Shift), useValue: mockShiftRepo },
        { provide: getRepositoryToken(Driver), useValue: mockDriverRepo },
        { provide: DataSource, useValue: mockDataSource },
        { provide: S3Service, useValue: mockS3Service },
      ],
    }).compile();

    service = module.get<ReportsService>(ReportsService);
  });

  describe('getKpis', () => {
    it('should calculate KPIs correctly via Native SQL Aggregation', async () => {
      // Mock KPI row from SQL aggregation
      mockOrderQb.getRawOne.mockResolvedValue({
        totalOrders: '3',
        successOrders: '2',
        failedOrders: '1',
        totalCodCollected: '250000',
      });

      // Mock weekly trends (e.g. Orders on Mon and Wed)
      mockOrderQb.getRawMany.mockResolvedValue([
        { weekday: 0, count: '2' }, // T2
        { weekday: 2, count: '1' }, // T4
      ]);

      // Mock shift overview
      mockShiftQb.getRawAndEntities.mockResolvedValue({
        entities: [
          {
            id: 'shift-1',
            driverId: 'driver-uuid-1',
            driver: { licensePlate: '51F-123.45' },
            startTime: new Date(),
            endTime: new Date(),
            codCollected: 250000,
            codSubmitted: 250000,
            reconciledBy: 'admin-uuid',
            reconciledAt: new Date(),
          },
        ],
        raw: [
          {
            driverFullName: 'Nguyễn Văn Tài Xế',
          },
        ],
      });

      const result = await service.getKpis('week');

      expect(result.totalOrders).toBe(3);
      expect(result.successOrders).toBe(2);
      expect(result.failedOrders).toBe(1);
      expect(result.successRate).toBe(66.7);
      expect(result.totalCodCollected).toBe(250000);

      // Verify all 7 days are always returned
      expect(result.weeklyOrderTrends).toHaveLength(7);
      expect(result.weeklyOrderTrends.map((d) => d.label)).toEqual([
        'T2',
        'T3',
        'T4',
        'T5',
        'T6',
        'T7',
        'CN',
      ]);
      expect(result.weeklyOrderTrends.find((d) => d.label === 'T2')?.count).toBe(2);
      expect(result.weeklyOrderTrends.find((d) => d.label === 'T3')?.count).toBe(0);
      expect(result.weeklyOrderTrends.find((d) => d.label === 'T4')?.count).toBe(1);

      // Verify real driver name is populated
      expect(result.shiftOverview[0].driverName).toBe('Nguyễn Văn Tài Xế');
      expect(result.shiftOverview[0].licensePlate).toBe('51F-123.45');
    });

    it('should handle zero orders safely with all 7 days with count 0', async () => {
      mockOrderQb.getRawOne.mockResolvedValue({
        totalOrders: '0',
        successOrders: '0',
        failedOrders: '0',
        totalCodCollected: '0',
      });
      mockOrderQb.getRawMany.mockResolvedValue([]);
      mockShiftQb.getRawAndEntities.mockResolvedValue({ entities: [], raw: [] });

      const result = await service.getKpis('week');
      expect(result.totalOrders).toBe(0);
      expect(result.successRate).toBe(0);
      expect(result.totalCodCollected).toBe(0);
      expect(result.weeklyOrderTrends).toHaveLength(7);
      result.weeklyOrderTrends.forEach((item) => {
        expect(item.count).toBe(0);
      });
    });
  });

  describe('reconcileShift', () => {
    const mockUser: JwtPayload = {
      sub: 'admin-uuid',
      role: UserRole.ADMIN,
      email: 'admin@smartexpress.vn',
    };
    const mockDto: ReconcileShiftDto = { submittedAmount: 500000 };

    it('should throw NotFoundException if shift not found', async () => {
      mockEntityManager.findOne.mockResolvedValue(null);
      await expect(service.reconcileShift('uuid', mockDto, mockUser)).rejects.toThrow(
        NotFoundException,
      );
    });

    it('should throw BadRequestException if already reconciled or closed', async () => {
      mockEntityManager.findOne.mockResolvedValue({
        id: 'uuid',
        status: ShiftStatus.CLOSED,
        reconciledAt: new Date(),
      });
      await expect(service.reconcileShift('uuid', mockDto, mockUser)).rejects.toThrow(
        BadRequestException,
      );
    });

    it('should successfully reconcile with pessimistic lock inside transaction', async () => {
      const shift = {
        id: 'shift-1',
        status: ShiftStatus.PENDING_SETTLEMENT,
        codCollected: 500000,
        reconciledAt: null,
        driver: { currentShiftStatus: DriverShiftStatus.ONLINE_READY },
      } as unknown as Shift;

      mockEntityManager.findOne.mockResolvedValue(shift);
      mockEntityManager.save.mockResolvedValue(shift);

      const res = await service.reconcileShift('shift-1', mockDto, mockUser);

      // Verify transaction was called
      expect(mockDataSource.transaction).toHaveBeenCalled();

      // Verify pessimistic write lock was requested
      expect(mockEntityManager.findOne).toHaveBeenCalledWith(Shift, {
        where: { id: 'shift-1' },
        relations: ['driver'],
        lock: { mode: 'pessimistic_write' },
      });

      expect(res.success).toBe(true);
      expect(shift.codSubmitted).toBe(500000);
      expect(shift.status).toBe(ShiftStatus.CLOSED);
      expect(shift.reconciledBy).toBe(mockUser.sub);
      expect(shift.reconciledAt).not.toBeNull();
      expect(shift.driver.currentShiftStatus).toBe(DriverShiftStatus.OFFLINE);
      expect(mockEntityManager.save).toHaveBeenCalledTimes(2); // shift and driver
    });

    it('should NOT close shift or reconcile orders on deficit (Thiếu), preserving actual codSubmitted and freezing orders', async () => {
      const shift = {
        id: 'shift-1',
        status: ShiftStatus.PENDING_SETTLEMENT,
        codCollected: 600000,
        codSubmitted: 0,
        reconciledAt: null,
        reconciledBy: null,
      };
      const order1 = {
        id: 'order-1',
        status: OrderStatus.DELIVERED,
        codAmount: 600000,
        deliveryFee: 25000,
        insuranceFee: 0,
        feePayer: FeePayer.SENDER,
        driverCollectAmount: 600000,
        codSettlementStatus: CodSettlementStatus.COLLECTED_BY_DRIVER,
        shortfallAmount: 0,
        settledShopCodAmount: null,
        platformFeeCollected: null,
      } as Order;

      mockEntityManager.findOne.mockResolvedValue(shift);
      mockEntityManager.query.mockResolvedValueOnce([
        { shift_id: 'shift-1', order_id: 'order-1', pod_cod_collected: 600000 },
      ]);
      mockEntityManager.find.mockResolvedValueOnce([order1]);

      const res = await service.reconcileShift('shift-1', mockDto, mockUser);
      expect(res.reconciled).toBe(false);
      expect(res.hasDiscrepancy).toBe(true);
      expect(res.discrepancy).toBe(100000);
      expect(res.message).toContain('Thiếu 100.000 VNĐ');
      // Shift must NOT close cleanly and must preserve actual submittedAmount
      expect(shift.codSubmitted).toBe(500000);
      expect(shift.status).toBe(ShiftStatus.PENDING_SETTLEMENT);
      expect(shift.reconciledAt).toBeNull();
      expect(shift.reconciledBy).toBeNull();
      // Order must NOT be marked RECONCILED_AT_HUB; frozen to SHORTFALL_PENDING_REVIEW
      expect(order1.codSettlementStatus).toBe(CodSettlementStatus.SHORTFALL_PENDING_REVIEW);
      expect(order1.settledShopCodAmount).toBeNull();
      expect(order1.platformFeeCollected).toBeNull();
      expect(res.reconciledOrderIds).toEqual([]);
      expect(res.shortfallOrderIds).toEqual(['order-1']);
    });

    it('should NOT close shift or reconcile orders on surplus (Dư) and preserve actual codSubmitted', async () => {
      const shift = {
        id: 'shift-1',
        status: ShiftStatus.PENDING_SETTLEMENT,
        codCollected: 400000,
        codSubmitted: 0,
        reconciledAt: null,
        reconciledBy: null,
      };
      mockEntityManager.findOne.mockResolvedValue(shift);

      const res = await service.reconcileShift('shift-1', mockDto, mockUser);
      expect(res.reconciled).toBe(false);
      expect(res.hasDiscrepancy).toBe(true);
      expect(res.discrepancy).toBe(-100000);
      expect(res.message).toContain('Dư 100.000 VNĐ');
      expect(shift.codSubmitted).toBe(500000);
      expect(shift.status).toBe(ShiftStatus.PENDING_SETTLEMENT);
      expect(shift.reconciledAt).toBeNull();
    });

    it('should promote full-POD orders to RECONCILED_AT_HUB and keep POD-shortfall orders in SHORTFALL_PENDING_REVIEW when shift cash matches POD total', async () => {
      const shift = {
        id: 'shift-1',
        status: ShiftStatus.PENDING_SETTLEMENT,
        codCollected: 630000,
        codSubmitted: 630000,
        reconciledAt: null,
        reconciledBy: null,
        driver: { currentShiftStatus: DriverShiftStatus.OFFLINE },
      } as unknown as Shift;

      const fullReceiverOrder = {
        id: 'order-1',
        status: OrderStatus.DELIVERED,
        codAmount: 300000,
        deliveryFee: 25000,
        insuranceFee: 5000,
        feePayer: FeePayer.RECEIVER,
        driverCollectAmount: 330000,
        codSettlementStatus: CodSettlementStatus.COLLECTED_BY_DRIVER,
        shortfallAmount: 0,
        settledShopCodAmount: null,
        platformFeeCollected: null,
      } as Order;

      const podShortfallOrder = {
        id: 'order-2',
        status: OrderStatus.DELIVERED,
        codAmount: 300000,
        deliveryFee: 25000,
        insuranceFee: 5000,
        feePayer: FeePayer.RECEIVER,
        driverCollectAmount: 330000,
        codSettlementStatus: CodSettlementStatus.SHORTFALL_PENDING_REVIEW,
        shortfallAmount: 30000,
        settledShopCodAmount: null,
        platformFeeCollected: null,
      } as Order;

      mockEntityManager.findOne.mockResolvedValue(shift);
      mockEntityManager.query.mockResolvedValueOnce([
        { shift_id: 'shift-1', order_id: 'order-1', pod_cod_collected: 330000 },
        { shift_id: 'shift-1', order_id: 'order-2', pod_cod_collected: 300000 },
      ]);
      mockEntityManager.find.mockResolvedValueOnce([fullReceiverOrder, podShortfallOrder]);

      const res = await service.reconcileShift('shift-1', { submittedAmount: 630000 }, mockUser);

      expect(res.reconciled).toBe(true);
      expect(res.hasDiscrepancy).toBe(false);
      expect(shift.status).toBe(ShiftStatus.CLOSED);
      expect(fullReceiverOrder.codSettlementStatus).toBe(CodSettlementStatus.RECONCILED_AT_HUB);
      expect(fullReceiverOrder.settledShopCodAmount).toBe(300000);
      expect(fullReceiverOrder.platformFeeCollected).toBe(30000);
      // POD shortfall order stays frozen
      expect(podShortfallOrder.codSettlementStatus).toBe(
        CodSettlementStatus.SHORTFALL_PENDING_REVIEW,
      );
      expect(podShortfallOrder.settledShopCodAmount).toBeNull();
      expect(podShortfallOrder.platformFeeCollected).toBeNull();
      expect(res.reconciledOrderIds).toEqual(['order-1']);
      expect(res.shortfallOrderIds).toEqual(['order-2']);
    });
  });

  describe('generateExcelExport', () => {
    it('should generate a workbook with 2 sheets and real driver names', async () => {
      mockShiftQb.getRawAndEntities.mockResolvedValue({
        entities: [
          {
            id: 'shift-1',
            driverId: 'driver-1',
            startTime: new Date(),
            endTime: new Date(),
            codCollected: 1000000,
            codSubmitted: 1000000,
            reconciledAt: new Date(),
            reconciledBy: 'admin',
            driver: { licensePlate: '51F-999.99' },
          },
        ],
        raw: [{ driverFullName: 'Lê Văn Lái Xe' }],
      });
      mockOrderQb.getMany.mockResolvedValue([
        {
          id: 'order-1',
          zoneId: 'ZONE-A',
          receiverName: 'Nguyễn Thị B',
          receiverPhone: '0912345678',
          deliveryAddress: '123 CMT8, Q3, TP.HCM',
          weightKg: 2.5,
          codAmount: 500000,
          status: OrderStatus.DELIVERED,
          updatedAt: new Date(),
        },
      ]);

      const workbook = await service.generateExcelExport();
      expect(workbook).toBeInstanceOf(ExcelJS.Workbook);
      expect(workbook.worksheets.length).toBe(2);
      expect(workbook.worksheets[0].name).toBe('Tổng quan & Đối soát Ca');
      expect(workbook.worksheets[1].name).toBe('Chi tiết Đơn hàng Giao');

      // Check real driver name in Sheet 1 row 5
      const driverCell = workbook.worksheets[0].getCell('C5').value;
      expect(driverCell).toBe('Lê Văn Lái Xe');
    });
  });

  describe('getShiftDetail', () => {
    it('should throw NotFoundException if shift is not found', async () => {
      mockShiftRepo.findOne.mockResolvedValue(null);
      await expect(service.getShiftDetail('non-existent-id')).rejects.toThrow(NotFoundException);
    });

    it('should return shift details with driver, route, and stops with presigned POD URLs', async () => {
      const mockShift = {
        id: 'shift-1',
        driverId: 'driver-1',
        startTime: new Date(),
        endTime: new Date(),
        status: ShiftStatus.PENDING_SETTLEMENT,
        startingCashCod: 500000,
        codCollected: 1500000,
        codSubmitted: 1500000,
        reconciledBy: null,
        reconciledAt: null,
        driver: {
          licensePlate: '59A-123.45',
          vehicleType: 'MOTORBIKE',
        },
      };

      mockShiftRepo.findOne.mockResolvedValue(mockShift);

      // Query 1: users table for driver name
      mockDataSource.query
        .mockResolvedValueOnce([{ full_name: 'Nguyễn Văn A', phone: '0901234567' }])
        // Query 2: routes table
        .mockResolvedValueOnce([
          {
            id: 'route-1',
            total_distance_km: 25.5,
            total_estimated_time_min: 120,
            status: 'COMPLETED',
          },
        ])
        // Query 3: stops + orders + PODs
        .mockResolvedValueOnce([
          {
            stop_id: 'stop-1',
            sequence_no: 1,
            stop_status: 'COMPLETED',
            arrived_at: new Date(),
            order_id: 'order-1',
            order_code: 'ORD-001',
            receiver_name: 'Trần B',
            receiver_phone: '0912345678',
            delivery_address: '123 Test St',
            cod_amount: 500000,
            pod_id: 'pod-1',
            pod_photo_url: 'pod/sample.jpg',
            pod_cod_collected: 500000,
            pod_failure_reason: null,
            pod_confirmed_at: new Date(),
          },
        ]);

      const result = await service.getShiftDetail('shift-1');

      expect(result.shiftId).toBe('shift-1');
      expect(result.driverName).toBe('Nguyễn Văn A');
      expect(result.licensePlate).toBe('59A-123.45');
      expect(result.route?.id).toBe('route-1');
      expect(result.stops).toHaveLength(1);
      expect(result.stops[0].pod?.photoUrl).toBe('https://presigned.s3.url/image.jpg');
      expect(result.stops[0].driverCollectAmount).toBe(500000);
      expect(mockS3Service.getPresignedUrl).toHaveBeenCalledWith('pod/sample.jpg');
    });

    it('should serialize authoritative driverCollectAmount, feePayer, deliveryFee, insuranceFee, codSettlementStatus and shortfallAmount for SENDER and RECEIVER orders', async () => {
      const mockShift = {
        id: 'shift-cod-align',
        driverId: 'driver-1',
        startTime: new Date(),
        endTime: new Date(),
        status: ShiftStatus.PENDING_SETTLEMENT,
        startingCashCod: 0,
        codCollected: 600000,
        codSubmitted: 600000,
        reconciledBy: null,
        reconciledAt: null,
        driver: { licensePlate: '59A-123.45', vehicleType: 'MOTORBIKE' },
      };

      mockShiftRepo.findOne.mockResolvedValue(mockShift);
      mockDataSource.query
        .mockResolvedValueOnce([{ full_name: 'Tài xế COD', phone: '0901234567' }])
        .mockResolvedValueOnce([
          {
            id: 'route-cod',
            total_distance_km: 12,
            total_estimated_time_min: 40,
            status: 'COMPLETED',
          },
        ])
        .mockResolvedValueOnce([
          {
            stop_id: 'stop-sender',
            sequence_no: 1,
            stop_status: 'COMPLETED',
            arrived_at: new Date(),
            order_id: 'ord-sender',
            order_code: 'ORD-SENDER',
            receiver_name: 'Khách 1',
            receiver_phone: '0901111111',
            delivery_address: 'Địa chỉ 1',
            cod_amount: 300000,
            delivery_fee: 25000,
            insurance_fee: 5000,
            fee_payer: FeePayer.SENDER,
            driver_collect_amount: 300000,
            cod_settlement_status: CodSettlementStatus.COLLECTED_BY_DRIVER,
            shortfall_amount: 0,
            pod_id: 'pod-1',
            pod_photo_url: null,
            pod_cod_collected: 300000,
            pod_failure_reason: null,
            pod_confirmed_at: new Date(),
          },
          {
            stop_id: 'stop-receiver',
            sequence_no: 2,
            stop_status: 'COMPLETED',
            arrived_at: new Date(),
            order_id: 'ord-receiver',
            order_code: 'ORD-RECEIVER',
            receiver_name: 'Khách 2',
            receiver_phone: '0902222222',
            delivery_address: 'Địa chỉ 2',
            cod_amount: 300000,
            delivery_fee: 25000,
            insurance_fee: 5000,
            fee_payer: FeePayer.RECEIVER,
            driver_collect_amount: 330000,
            cod_settlement_status: CodSettlementStatus.SHORTFALL_PENDING_REVIEW,
            shortfall_amount: 30000,
            pod_id: 'pod-2',
            pod_photo_url: null,
            pod_cod_collected: 300000,
            pod_failure_reason: null,
            pod_confirmed_at: new Date(),
          },
        ]);

      const result = await service.getShiftDetail('shift-cod-align');

      expect(result.stops).toHaveLength(2);
      expect(result.stops[0]).toMatchObject({
        orderCode: 'ORD-SENDER',
        feePayer: FeePayer.SENDER,
        codAmount: 300000,
        deliveryFee: 25000,
        insuranceFee: 5000,
        driverCollectAmount: 300000,
        codSettlementStatus: CodSettlementStatus.COLLECTED_BY_DRIVER,
        shortfallAmount: 0,
      });
      expect(result.stops[1]).toMatchObject({
        orderCode: 'ORD-RECEIVER',
        feePayer: FeePayer.RECEIVER,
        codAmount: 300000,
        deliveryFee: 25000,
        insuranceFee: 5000,
        driverCollectAmount: 330000,
        codSettlementStatus: CodSettlementStatus.SHORTFALL_PENDING_REVIEW,
        shortfallAmount: 30000,
      });
    });
  });

  describe('bulkReconcileShifts', () => {
    const mockUser: JwtPayload = {
      sub: 'admin-uuid',
      role: UserRole.ADMIN,
      email: 'admin@smartexpress.vn',
    };

    it('should throw NotFoundException if no shifts are found', async () => {
      mockEntityManager.find.mockResolvedValue([]);
      await expect(service.bulkReconcileShifts({ shiftIds: ['id-1'] }, mockUser)).rejects.toThrow(
        NotFoundException,
      );
    });

    it('should throw BadRequestException if all shifts are already reconciled', async () => {
      mockEntityManager.find.mockResolvedValue([
        { id: 'id-1', reconciledAt: new Date(), status: ShiftStatus.CLOSED },
      ]);
      await expect(service.bulkReconcileShifts({ shiftIds: ['id-1'] }, mockUser)).rejects.toThrow(
        BadRequestException,
      );
    });

    it('should block bulk reconciliation when any shift has codSubmitted != codCollected and NEVER overwrite codSubmitted', async () => {
      const shift1 = {
        id: 'shift-1',
        status: ShiftStatus.PENDING_SETTLEMENT,
        codCollected: 1000000,
        codSubmitted: 0,
        reconciledAt: null,
        reconciledBy: null,
        driver: { userId: 'driver-1', currentShiftStatus: DriverShiftStatus.ONLINE_READY },
      } as unknown as Shift;
      const shift2 = {
        id: 'shift-2',
        status: ShiftStatus.PENDING_SETTLEMENT,
        codCollected: 2000000,
        codSubmitted: 2000000,
        reconciledAt: null,
        reconciledBy: null,
        driver: { userId: 'driver-2', currentShiftStatus: DriverShiftStatus.ONLINE_READY },
      } as unknown as Shift;

      mockEntityManager.find.mockResolvedValueOnce([shift1, shift2]);

      await expect(
        service.bulkReconcileShifts({ shiftIds: ['shift-1', 'shift-2'] }, mockUser),
      ).rejects.toThrow(BadRequestException);

      // Zero partial mutation & codSubmitted must NEVER be overwritten
      expect(shift1.codSubmitted).toBe(0);
      expect(shift1.status).toBe(ShiftStatus.PENDING_SETTLEMENT);
      expect(shift2.status).toBe(ShiftStatus.PENDING_SETTLEMENT);
      expect(mockEntityManager.save).not.toHaveBeenCalled();
    });

    it('should block bulk reconciliation when any shift contains a POD shortfall order', async () => {
      const shift1 = {
        id: 'shift-1',
        status: ShiftStatus.PENDING_SETTLEMENT,
        codCollected: 300000,
        codSubmitted: 300000,
        reconciledAt: null,
        reconciledBy: null,
        driver: { userId: 'driver-1', currentShiftStatus: DriverShiftStatus.OFFLINE },
      } as unknown as Shift;

      const shortfallOrder = {
        id: 'order-sf-1',
        status: OrderStatus.DELIVERED,
        codAmount: 300000,
        deliveryFee: 30000,
        insuranceFee: 0,
        feePayer: FeePayer.RECEIVER,
        driverCollectAmount: 330000,
        codSettlementStatus: CodSettlementStatus.SHORTFALL_PENDING_REVIEW,
        shortfallAmount: 30000,
      } as Order;

      mockEntityManager.find
        .mockResolvedValueOnce([shift1])
        .mockResolvedValueOnce([shortfallOrder]);
      mockEntityManager.query.mockResolvedValueOnce([
        { shift_id: 'shift-1', order_id: 'order-sf-1', pod_cod_collected: 300000 },
      ]);

      await expect(
        service.bulkReconcileShifts({ shiftIds: ['shift-1'] }, mockUser),
      ).rejects.toThrow(BadRequestException);

      expect(shift1.status).toBe(ShiftStatus.PENDING_SETTLEMENT);
      expect(mockEntityManager.save).not.toHaveBeenCalled();
    });

    it('should reconcile multiple matched pending shifts with zero shortfall and promote eligible orders to RECONCILED_AT_HUB', async () => {
      const shift1 = {
        id: 'shift-1',
        status: ShiftStatus.PENDING_SETTLEMENT,
        codCollected: 330000,
        codSubmitted: 330000,
        reconciledAt: null,
        reconciledBy: null,
        driver: { userId: 'driver-1', currentShiftStatus: DriverShiftStatus.ONLINE_READY },
      } as unknown as Shift;
      const shift2 = {
        id: 'shift-2',
        status: ShiftStatus.PENDING_SETTLEMENT,
        codCollected: 200000,
        codSubmitted: 200000,
        reconciledAt: null,
        reconciledBy: null,
        driver: { userId: 'driver-2', currentShiftStatus: DriverShiftStatus.ONLINE_READY },
      } as unknown as Shift;

      const order1 = {
        id: 'order-1',
        status: OrderStatus.DELIVERED,
        codAmount: 300000,
        deliveryFee: 25000,
        insuranceFee: 5000,
        feePayer: FeePayer.RECEIVER,
        driverCollectAmount: 330000,
        codSettlementStatus: CodSettlementStatus.COLLECTED_BY_DRIVER,
        shortfallAmount: 0,
        settledShopCodAmount: null,
        platformFeeCollected: null,
      } as Order;

      const order2 = {
        id: 'order-2',
        status: OrderStatus.DELIVERED,
        codAmount: 200000,
        deliveryFee: 20000,
        insuranceFee: 0,
        feePayer: FeePayer.SENDER,
        driverCollectAmount: 200000,
        codSettlementStatus: CodSettlementStatus.COLLECTED_BY_DRIVER,
        shortfallAmount: 0,
        settledShopCodAmount: null,
        platformFeeCollected: null,
      } as Order;

      mockEntityManager.find
        .mockResolvedValueOnce([shift1, shift2])
        .mockResolvedValueOnce([order1, order2]);
      mockEntityManager.query.mockResolvedValueOnce([
        { shift_id: 'shift-1', order_id: 'order-1', pod_cod_collected: 330000 },
        { shift_id: 'shift-2', order_id: 'order-2', pod_cod_collected: 200000 },
      ]);
      mockEntityManager.save.mockResolvedValue([shift1, shift2]);

      const result = await service.bulkReconcileShifts(
        { shiftIds: ['shift-1', 'shift-2'] },
        mockUser,
      );

      expect(result.success).toBe(true);
      expect(result.reconciledCount).toBe(2);
      expect(result.reconciledOrdersCount).toBe(2);
      expect(shift1.status).toBe(ShiftStatus.CLOSED);
      expect(shift1.codSubmitted).toBe(330000);
      expect(shift2.status).toBe(ShiftStatus.CLOSED);
      expect(shift2.codSubmitted).toBe(200000);
      expect(shift1.reconciledBy).toBe('admin-uuid');
      expect(shift1.reconciledAt).not.toBeNull();
      expect(order1.codSettlementStatus).toBe(CodSettlementStatus.RECONCILED_AT_HUB);
      expect(order1.settledShopCodAmount).toBe(300000);
      expect(order1.platformFeeCollected).toBe(30000);
      expect(order2.codSettlementStatus).toBe(CodSettlementStatus.RECONCILED_AT_HUB);
      expect(order2.settledShopCodAmount).toBe(200000);
      expect(order2.platformFeeCollected).toBe(0);
      expect(mockEntityManager.createQueryBuilder).toHaveBeenCalled();
    });
  });
});
