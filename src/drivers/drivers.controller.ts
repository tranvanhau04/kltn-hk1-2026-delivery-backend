import {
  Body,
  Controller,
  Delete,
  ForbiddenException,
  Get,
  HttpCode,
  HttpStatus,
  Inject,
  Optional,
  Param,
  Patch,
  Post,
  Query,
  Res,
  UploadedFile,
  UseInterceptors,
} from '@nestjs/common';
import { CACHE_MANAGER } from '@nestjs/cache-manager';
import type { Cache } from 'cache-manager';
import { FileInterceptor } from '@nestjs/platform-express';
import type { Response } from 'express';
import { DriversService } from './drivers.service';
import { Driver } from '../entities/driver.entity';
import {
  CreateDriverDto,
  CreateDriverAccountDto,
  UpdateDriverDto,
  UpdateShiftStatusDto,
  QueryDriverDto,
} from './dto';
import { Roles } from '../auth/decorators/roles.decorator';
import { CurrentUser } from '../auth/decorators/current-user.decorator';
import { UserRole } from '../entities/user.entity';
import type { JwtPayload } from '../auth/interfaces/jwt-payload.interface';
import { resolveEffectiveDepotId } from '../common/utils/hub-scope.util';

@Controller('drivers')
@Roles(UserRole.ADMIN, UserRole.DISPATCHER, UserRole.DRIVER)
export class DriversController {
  constructor(
    private readonly driversService: DriversService,
    @Optional()
    @Inject(CACHE_MANAGER)
    private readonly cacheManager?: Cache,
  ) {}

  private async invalidateDashboardCache(): Promise<void> {
    if (this.cacheManager) {
      await this.cacheManager.del('dashboard_stats').catch(() => undefined);
    }
  }

  @Get('all')
  @Roles(UserRole.ADMIN, UserRole.DISPATCHER)
  async findAllUnpaginated(@CurrentUser() currentUser: JwtPayload): Promise<Driver[]> {
    const drivers = await this.driversService.findAllUnpaginated();
    if (currentUser.role === UserRole.DISPATCHER) {
      const effectiveHubId = resolveEffectiveDepotId(currentUser);
      return drivers.filter((d) => d.depotId === effectiveHubId);
    }
    return drivers;
  }

  /**
   * GET /api/drivers/import/template
   * Generates and streams a sample .xlsx file for bulk driver import.
   * Access: ADMIN, DISPATCHER.
   */
  @Get('import/template')
  @Roles(UserRole.ADMIN, UserRole.DISPATCHER)
  async downloadImportTemplate(@Res() res: Response) {
    const workbook = await this.driversService.generateImportTemplate();
    res.setHeader(
      'Content-Type',
      'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet',
    );
    res.setHeader('Content-Disposition', 'attachment; filename="mau_nhap_tai_xe.xlsx"');
    await workbook.xlsx.write(res);
    res.end();
  }

  /**
   * POST /api/drivers/import
   * Bulk import drivers (User + Driver atomically per row) from an uploaded .xlsx / .xls file.
   * Access: ADMIN, DISPATCHER.
   */
  @Post('import')
  @Roles(UserRole.ADMIN, UserRole.DISPATCHER)
  @HttpCode(HttpStatus.OK)
  @UseInterceptors(
    FileInterceptor('file', {
      limits: { fileSize: 10 * 1024 * 1024 },
    }),
  )
  async importDrivers(@UploadedFile() file: Express.Multer.File) {
    const res = await this.driversService.importExcel(file);
    await this.invalidateDashboardCache();
    return res;
  }

  /**
   * GET /api/drivers/me/earnings
   * View driver earnings & 15% platform commission breakdown (day, week, month).
   * Access: ADMIN, DISPATCHER, DRIVER.
   */
  @Get('me/earnings')
  @Roles(UserRole.ADMIN, UserRole.DISPATCHER, UserRole.DRIVER)
  getMyEarnings(@CurrentUser() currentUser: JwtPayload) {
    return this.driversService.getEarnings(currentUser.sub);
  }

  /**
   * GET /api/drivers/me/account-summary
   * View driver account summary, depot, assigned zones, and monthly performance stats.
   * Access: ADMIN, DISPATCHER, DRIVER.
   */
  @Get('me/account-summary')
  @Roles(UserRole.ADMIN, UserRole.DISPATCHER, UserRole.DRIVER)
  getMyAccountSummary(@CurrentUser() currentUser: JwtPayload) {
    return this.driversService.getAccountSummary(currentUser.sub);
  }

  /**
   * GET /api/drivers/me/shift-history
   * View shift and COD reconciliation history.
   * Access: ADMIN, DISPATCHER, DRIVER.
   */
  @Get('me/shift-history')
  @Roles(UserRole.ADMIN, UserRole.DISPATCHER, UserRole.DRIVER)
  getMyShiftHistory(@CurrentUser() currentUser: JwtPayload) {
    return this.driversService.getShiftHistory(currentUser.sub);
  }

  /**
   * GET /api/drivers/:userId/account-summary
   */
  @Get(':userId/account-summary')
  @Roles(UserRole.ADMIN, UserRole.DISPATCHER, UserRole.DRIVER)
  getAccountSummaryByUserId(
    @Param('userId') userId: string,
    @CurrentUser() currentUser: JwtPayload,
  ) {
    if (currentUser.role === UserRole.DRIVER && currentUser.sub !== userId) {
      throw new ForbiddenException('Drivers are only allowed to view their own account summary');
    }
    return this.driversService.getAccountSummary(userId);
  }

  /**
   * GET /api/drivers/:userId/shift-history
   */
  @Get(':userId/shift-history')
  @Roles(UserRole.ADMIN, UserRole.DISPATCHER, UserRole.DRIVER)
  getShiftHistoryByUserId(@Param('userId') userId: string, @CurrentUser() currentUser: JwtPayload) {
    if (currentUser.role === UserRole.DRIVER && currentUser.sub !== userId) {
      throw new ForbiddenException('Drivers are only allowed to view their own shift history');
    }
    return this.driversService.getShiftHistory(userId);
  }

  /**
   * GET /api/drivers/:userId/earnings
   * View earnings & commission breakdown for a specific driver.
   * Access: ADMIN, DISPATCHER, DRIVER (self only).
   */
  @Get(':userId/earnings')
  @Roles(UserRole.ADMIN, UserRole.DISPATCHER, UserRole.DRIVER)
  getEarningsByUserId(@Param('userId') userId: string, @CurrentUser() currentUser: JwtPayload) {
    if (currentUser.role === UserRole.DRIVER && currentUser.sub !== userId) {
      throw new ForbiddenException('Drivers are only allowed to view their own earnings');
    }
    return this.driversService.getEarnings(userId);
  }

  /**
   * GET /api/drivers/me/fleet-info
   * View vehicle specifications, assigned depot, operational zones, and shift load metrics for authenticated driver.
   * Access: ADMIN, DISPATCHER, DRIVER.
   */
  @Get('me/fleet-info')
  @Roles(UserRole.ADMIN, UserRole.DISPATCHER, UserRole.DRIVER)
  getMyFleetInfo(@CurrentUser() currentUser: JwtPayload) {
    return this.driversService.getFleetInfo(currentUser.sub);
  }

  /**
   * GET /api/drivers/:userId/fleet-info
   * View vehicle specifications, assigned depot, operational zones, and shift load metrics for a specific driver.
   * Access: ADMIN, DISPATCHER, DRIVER (self only).
   */
  @Get(':userId/fleet-info')
  @Roles(UserRole.ADMIN, UserRole.DISPATCHER, UserRole.DRIVER)
  getFleetInfoByUserId(@Param('userId') userId: string, @CurrentUser() currentUser: JwtPayload) {
    if (currentUser.role === UserRole.DRIVER && currentUser.sub !== userId) {
      throw new ForbiddenException('Drivers are only allowed to view their own fleet info');
    }
    return this.driversService.getFleetInfo(userId);
  }

  /**
   * GET /api/drivers
   * Paginated list of drivers with vehicle specs and joined user info.
   * Access: ADMIN, DISPATCHER.
   */
  @Get()
  @Roles(UserRole.ADMIN, UserRole.DISPATCHER)
  findAll(@Query() query: QueryDriverDto, @CurrentUser() currentUser: JwtPayload) {
    const hubId = resolveEffectiveDepotId(currentUser, query.hubId);
    return this.driversService.findAll({ ...query, hubId });
  }

  /**
   * GET /api/drivers/:userId
   * View vehicle specifications of a driver.
   * Access: ADMIN, DISPATCHER, DRIVER (self only).
   */
  @Get(':userId')
  @Roles(UserRole.ADMIN, UserRole.DISPATCHER, UserRole.DRIVER)
  findByUserId(@Param('userId') userId: string, @CurrentUser() currentUser: JwtPayload) {
    return this.driversService.findByUserId(userId, currentUser);
  }

  /**
   * POST /api/drivers
   * Atomically create a User (strictly role = DRIVER) and Driver vehicle profile in one transaction.
   * Access: ADMIN, DISPATCHER.
   */
  @Post()
  @Roles(UserRole.ADMIN, UserRole.DISPATCHER)
  @HttpCode(HttpStatus.CREATED)
  async createDriverAccount(@Body() dto: CreateDriverAccountDto) {
    const res = await this.driversService.createDriverAccount(dto);
    await this.invalidateDashboardCache();
    return res;
  }

  /**
   * POST /api/drivers/:userId
   * Configure vehicle specifications for a driver.
   * Access: ADMIN, DISPATCHER.
   */
  @Post(':userId')
  @Roles(UserRole.ADMIN, UserRole.DISPATCHER)
  @HttpCode(HttpStatus.CREATED)
  async create(@Param('userId') userId: string, @Body() dto: CreateDriverDto) {
    const res = await this.driversService.create(userId, dto);
    await this.invalidateDashboardCache();
    return res;
  }

  /**
   * PATCH /api/drivers/:userId
   * Update vehicle specifications (license plate, vehicle type, max weight, max volume).
   * Access: ADMIN, DISPATCHER.
   */
  @Patch(':userId')
  @Roles(UserRole.ADMIN, UserRole.DISPATCHER)
  update(@Param('userId') userId: string, @Body() dto: UpdateDriverDto) {
    return this.driversService.update(userId, dto);
  }

  /**
   * PATCH /api/drivers/:userId/shift-status
   * Update driver shift status (OFFLINE, ONLINE_READY, BUSY).
   * Access: ADMIN, DISPATCHER, DRIVER (self only).
   */
  @Patch(':userId/shift-status')
  @Roles(UserRole.ADMIN, UserRole.DISPATCHER, UserRole.DRIVER)
  async updateShiftStatus(
    @Param('userId') userId: string,
    @Body() dto: UpdateShiftStatusDto,
    @CurrentUser() currentUser: JwtPayload,
  ) {
    const res = await this.driversService.updateShiftStatus(userId, dto, currentUser);
    await this.invalidateDashboardCache();
    return res;
  }

  /**
   * DELETE /api/drivers/:userId
   * Remove vehicle profile of a driver.
   * Access: ADMIN only.
   */
  @Delete(':userId')
  @Roles(UserRole.ADMIN)
  async remove(@Param('userId') userId: string) {
    const res = await this.driversService.remove(userId);
    await this.invalidateDashboardCache();
    return res;
  }
}
