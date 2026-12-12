import { ExecutionContext, ForbiddenException } from '@nestjs/common';
import { Reflector } from '@nestjs/core';
import { JwtService } from '@nestjs/jwt';
import { Repository } from 'typeorm';
import type { Socket } from 'socket.io';
import { RolesGuard } from './roles.guard';
import { User, UserRole, UserStatus } from '../../entities/user.entity';
import { OrdersController } from '../../orders/orders.controller';
import { DriversController } from '../../drivers/drivers.controller';
import { RoutesController } from '../../routes/routes.controller';
import { ShiftsController } from '../../shifts/shifts.controller';
import { StopsController } from '../../stops/stops.controller';
import { TrackingController } from '../../tracking/tracking.controller';
import { VrpController } from '../../vrp/vrp.controller';
import { ReportsController } from '../../reports/reports.controller';
import { ZonesController } from '../../zones/zones.controller';
import { DepotsController } from '../../depots/depots.controller';
import { UsersController } from '../../users/users.controller';
import { AiAnalystController } from '../../ai-analyst/ai-analyst.controller';
import { PickupsController } from '../../pickups/pickups.controller';
import { DriverPickupsController } from '../../pickups/driver-pickups.controller';
import { HubController } from '../../hub/hub.controller';
import { SettlementsController } from '../../settlements/settlements.controller';
import { TrackingGateway } from '../../tracking/tracking.gateway';
import { TrackingLog } from '../../entities/tracking-log.entity';
import { Shift } from '../../entities/shift.entity';

function createHttpContext(
  controllerClass: new (...args: never[]) => unknown,
  handlerName: string,
  role: UserRole,
): ExecutionContext {
  const proto = controllerClass.prototype as Record<string, unknown>;
  const handler = proto[handlerName] as (...args: unknown[]) => unknown;
  return {
    getClass: () => controllerClass,
    getHandler: () => handler,
    switchToHttp: () => ({
      getRequest: () => ({
        user: {
          sub: 'cust-1',
          email: null,
          phone: '0909123456',
          role,
        },
      }),
    }),
  } as unknown as ExecutionContext;
}

describe('RBAC Customer Isolation — Internal APIs & TrackingGateway (P0)', () => {
  let guard: RolesGuard;

  beforeEach(() => {
    guard = new RolesGuard(new Reflector());
  });

  const internalCases: Array<[string, new (...args: never[]) => unknown, string]> = [
    ['OrdersController.findAll', OrdersController, 'findAll'],
    ['OrdersController.startReturn', OrdersController, 'startReturn'],
    ['OrdersController.completeReturn', OrdersController, 'completeReturn'],
    ['DriversController.findAllUnpaginated', DriversController, 'findAllUnpaginated'],
    ['RoutesController.findAll', RoutesController, 'findAll'],
    ['ShiftsController.openShift', ShiftsController, 'openShift'],
    ['StopsController.markArrived', StopsController, 'markArrived'],
    ['TrackingController.liveTracking', TrackingController, 'liveTracking'],
    ['VrpController.optimize', VrpController, 'optimize'],
    ['ReportsController.getDashboard', ReportsController, 'getDashboard'],
    ['ZonesController.findAll', ZonesController, 'findAll'],
    ['DepotsController.findAll', DepotsController, 'findAll'],
    ['UsersController.findAll', UsersController, 'findAll'],
    ['AiAnalystController.getInsights', AiAnalystController, 'getInsights'],
    ['PickupsController.assignPickup', PickupsController, 'assignPickup'],
    ['HubController.scanInbound', HubController, 'scanInbound'],
    ['SettlementsController.getFinanceSummary', SettlementsController, 'getFinanceSummary'],
    ['SettlementsController.getDebtsOverview', SettlementsController, 'getDebtsOverview'],
    ['SettlementsController.listShortfalls', SettlementsController, 'listShortfalls'],
  ];

  it.each(internalCases)(
    'returns 403 Forbidden for CUSTOMER role on %s',
    (_label, controllerClass, handlerName) => {
      const ctx = createHttpContext(controllerClass, handlerName, UserRole.CUSTOMER);
      expect(() => guard.canActivate(ctx)).toThrow(ForbiddenException);
    },
  );

  it('TrackingGateway immediately rejects and disconnects CUSTOMER WebSocket connections', async () => {
    const jwtService = {
      verify: jest.fn().mockReturnValue({
        sub: 'cust-1',
        email: null,
        phone: '0909123456',
        role: UserRole.CUSTOMER,
      }),
    } as unknown as JwtService;

    const userRepo = {
      findOne: jest.fn().mockResolvedValue({ id: 'cust-1', status: UserStatus.ACTIVE }),
    } as unknown as Repository<User>;

    const gateway = new TrackingGateway(
      jwtService,
      {} as Repository<TrackingLog>,
      {} as Repository<Shift>,
      userRepo,
    );

    const emitMock = jest.fn();
    const joinMock = jest.fn();
    const disconnectMock = jest.fn();
    const mockClient = {
      id: 'sock-cust-1',
      handshake: { auth: { token: 'fake-customer-jwt' }, headers: {} },
      emit: emitMock,
      join: joinMock,
      disconnect: disconnectMock,
      rooms: new Set<string>(),
    } as unknown as Socket;

    await gateway.handleConnection(mockClient);

    expect(joinMock).not.toHaveBeenCalled();
    expect(emitMock).toHaveBeenCalledWith(
      'connection_error',
      expect.objectContaining({ message: expect.stringContaining('Forbidden') as unknown }),
    );
    expect(disconnectMock).toHaveBeenCalledWith(true);
  });

  const driverAllowedCases: Array<[string, new (...args: never[]) => unknown, string]> = [
    ['DriversController.findByUserId', DriversController, 'findByUserId'],
    ['DriversController.getMyFleetInfo', DriversController, 'getMyFleetInfo'],
    ['DriversController.getFleetInfoByUserId', DriversController, 'getFleetInfoByUserId'],
    ['DriversController.getMyAccountSummary', DriversController, 'getMyAccountSummary'],
    ['DriversController.getAccountSummaryByUserId', DriversController, 'getAccountSummaryByUserId'],
    ['DriversController.getMyShiftHistory', DriversController, 'getMyShiftHistory'],
    ['DriversController.getShiftHistoryByUserId', DriversController, 'getShiftHistoryByUserId'],
    ['DriversController.getMyEarnings', DriversController, 'getMyEarnings'],
    ['DriversController.getEarningsByUserId', DriversController, 'getEarningsByUserId'],
    ['DriversController.updateShiftStatus', DriversController, 'updateShiftStatus'],
    ['OrdersController.getDriverOrdersToday', OrdersController, 'getDriverOrdersToday'],
    ['OrdersController.getOrderPod', OrdersController, 'getOrderPod'],
    ['RoutesController.getActiveRoute', RoutesController, 'getActiveRoute'],
    ['RoutesController.getTodayRoute', RoutesController, 'getTodayRoute'],
    ['RoutesController.getDriverRoute', RoutesController, 'getDriverRoute'],
    ['RoutesController.findById', RoutesController, 'findById'],
    ['ShiftsController.openShift', ShiftsController, 'openShift'],
    ['ShiftsController.closeShiftById', ShiftsController, 'closeShiftById'],
    ['ShiftsController.closeShift', ShiftsController, 'closeShift'],
    ['ShiftsController.getActiveRoute', ShiftsController, 'getActiveRoute'],
    ['ShiftsController.getShiftSummary', ShiftsController, 'getShiftSummary'],
    ['ShiftsController.getShiftHistory', ShiftsController, 'getShiftHistory'],
    ['StopsController.markArrived', StopsController, 'markArrived'],
    ['StopsController.submitPod', StopsController, 'submitPod'],
    ['StopsController.failStop', StopsController, 'failStop'],
    ['StopsController.getStopDetail', StopsController, 'getStopDetail'],
    ['TrackingController.postLocation', TrackingController, 'postLocation'],
    ['TrackingController.getDriverRouteToday', TrackingController, 'getDriverRouteToday'],
    ['TrackingController.getDriverRouteAlias', TrackingController, 'getDriverRouteAlias'],
    ['TrackingController.startDriverShift', TrackingController, 'startDriverShift'],
    ['TrackingController.endDriverShift', TrackingController, 'endDriverShift'],
    ['DriverPickupsController.findMyPickups', DriverPickupsController, 'findMyPickups'],
    ['DriverPickupsController.findMyPickupOne', DriverPickupsController, 'findMyPickupOne'],
    ['DriverPickupsController.startPickup', DriverPickupsController, 'startPickup'],
    ['DriverPickupsController.confirmPickedUp', DriverPickupsController, 'confirmPickedUp'],
    ['DriverPickupsController.handoverHub', DriverPickupsController, 'handoverHub'],
    ['DriverPickupsController.failPickup', DriverPickupsController, 'failPickup'],
  ];

  it.each(driverAllowedCases)(
    'allows DRIVER role on mobile endpoint %s',
    (_label, controllerClass, handlerName) => {
      const ctx = createHttpContext(controllerClass, handlerName, UserRole.DRIVER);
      expect(guard.canActivate(ctx)).toBe(true);
    },
  );

  it('TrackingGateway allows active DRIVER to connect and join active_drivers + driver_<id> rooms', async () => {
    const jwtService = {
      verify: jest.fn().mockReturnValue({
        sub: 'drv-1',
        email: 'driver01@smartexpress.vn',
        role: UserRole.DRIVER,
      }),
    } as unknown as JwtService;

    const userRepo = {
      findOne: jest.fn().mockResolvedValue({ id: 'drv-1', status: UserStatus.ACTIVE }),
    } as unknown as Repository<User>;

    const gateway = new TrackingGateway(
      jwtService,
      {} as Repository<TrackingLog>,
      {} as Repository<Shift>,
      userRepo,
    );

    const emitMock = jest.fn();
    const joinMock = jest.fn().mockResolvedValue(undefined);
    const disconnectMock = jest.fn();
    const mockClient = {
      id: 'sock-drv-1',
      handshake: { auth: { token: 'valid-driver-jwt' }, headers: {} },
      emit: emitMock,
      join: joinMock,
      disconnect: disconnectMock,
      rooms: new Set<string>(['active_drivers', 'driver_drv-1']),
    } as unknown as Socket;

    await gateway.handleConnection(mockClient);

    expect(disconnectMock).not.toHaveBeenCalled();
    expect(joinMock).toHaveBeenCalledWith('active_drivers');
    expect(joinMock).toHaveBeenCalledWith('driver_drv-1');
    expect(emitMock).toHaveBeenCalledWith(
      'connected',
      expect.objectContaining({ userId: 'drv-1', role: UserRole.DRIVER }),
    );
  });
});
