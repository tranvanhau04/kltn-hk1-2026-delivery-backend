import {
  Controller,
  Get,
  Patch,
  Param,
  Body,
  Post,
  UseInterceptors,
  UploadedFile,
  Query,
  HttpException,
  InternalServerErrorException,
  ForbiddenException,
  Logger,
} from '@nestjs/common';
import { FileInterceptor } from '@nestjs/platform-express';
import { Throttle } from '@nestjs/throttler';
import { OrdersService } from './orders.service';
import { UpdateCoordinatesDto } from './dto/update-coordinates.dto';
import { QueryOrderDto } from './dto/query-order.dto';
import { CreateOrderDto } from './dto/create-order.dto';
import { UpdateOrderDto } from './dto/update-order.dto';
import { UpdateOrderStatusDto } from './dto/update-order-status.dto';
import { AssignDriverDto } from './dto/assign-driver.dto';
import { StartReturnDto } from './dto/start-return.dto';
import { CompleteReturnDto } from './dto/complete-return.dto';
import { Order } from '../entities/order.entity';
import { Roles } from '../auth/decorators/roles.decorator';
import { CurrentUser } from '../auth/decorators/current-user.decorator';
import { UserRole } from '../entities/user.entity';
import type { JwtPayload } from '../auth/interfaces/jwt-payload.interface';

const EXCEL_UPLOAD_LIMIT_BYTES = 10 * 1024 * 1024; // 10MB

@Controller('orders')
@Roles(UserRole.ADMIN, UserRole.DISPATCHER)
export class OrdersController {
  private readonly logger = new Logger(OrdersController.name);

  constructor(private readonly ordersService: OrdersService) {}

  /** POST /api/orders — create manual order */
  @Post()
  @Throttle({ default: { limit: 30, ttl: 60000 } })
  @Roles(UserRole.ADMIN, UserRole.DISPATCHER)
  create(@Body() dto: CreateOrderDto) {
    return this.ordersService.create(dto);
  }

  /** GET /api/orders — all orders */
  @Get()
  @Roles(UserRole.ADMIN, UserRole.DISPATCHER)
  findAll(@Query() query: QueryOrderDto) {
    return this.ordersService.findAll(query);
  }

  /** GET /api/orders/pool — unassigned NEW orders for VRP */
  @Get('pool')
  @Roles(UserRole.ADMIN, UserRole.DISPATCHER)
  findPool(@Query('hubId') hubId?: string, @Query('regionId') regionId?: string): Promise<Order[]> {
    return this.ordersService.findPool(hubId, regionId);
  }

  /**
   * GET /api/orders/driver/:driverId/today
   * Returns active orders assigned to the specified driver today.
   */
  @Get('driver/:driverId/today')
  @Roles(UserRole.ADMIN, UserRole.DISPATCHER, UserRole.DRIVER)
  getDriverOrdersToday(
    @Param('driverId') driverId: string,
    @CurrentUser() user: JwtPayload,
  ): Promise<Order[]> {
    if (user.role === UserRole.DRIVER && user.sub !== driverId) {
      throw new ForbiddenException('Bạn chỉ có thể xem đơn hàng của chính mình');
    }
    return this.ordersService.findOrdersByDriver(driverId);
  }

  /** GET /api/orders/stats/counts — returns order counts grouped by status */
  @Get('stats/counts')
  @Roles(UserRole.ADMIN, UserRole.DISPATCHER)
  getStatusCounts(@Query('hubId') hubId?: string, @Query('regionId') regionId?: string) {
    return this.ordersService.getStatusCounts(hubId, regionId);
  }

  /** GET /api/orders/:id — single order detail */
  @Get(':id')
  @Roles(UserRole.ADMIN, UserRole.DISPATCHER)
  findOne(@Param('id') id: string): Promise<Order> {
    return this.ordersService.findById(id);
  }

  /** GET /api/orders/:id/pod — fetch POD proof for an order */
  @Get(':id/pod')
  @Roles(UserRole.ADMIN, UserRole.DISPATCHER, UserRole.DRIVER)
  getOrderPod(@Param('id') id: string, @CurrentUser() user: JwtPayload) {
    return this.ordersService.getOrderPod(id, user);
  }

  /**
   * PATCH /api/orders/:id/coordinates
   * Allows a Dispatcher to manually adjust delivery coordinates.
   * Blocked if order status is DELIVERED.
   */
  @Patch(':id/coordinates')
  @Roles(UserRole.ADMIN, UserRole.DISPATCHER)
  updateCoordinates(@Param('id') id: string, @Body() dto: UpdateCoordinatesDto): Promise<Order> {
    return this.ordersService.updateCoordinates(id, dto);
  }

  /**
   * PATCH /api/orders/:id
   * Allows a Dispatcher or Admin to edit order details (receiver, address, COD, weight, notes).
   */
  @Patch(':id')
  @Roles(UserRole.ADMIN, UserRole.DISPATCHER)
  update(@Param('id') id: string, @Body() dto: UpdateOrderDto): Promise<Order> {
    return this.ordersService.update(id, dto);
  }

  /**
   * PATCH /api/orders/:id/status
   * Allows a Dispatcher or Admin to update an order's status directly.
   * If status is ASSIGNED, emits real-time WebSocket notification to the driver.
   */
  @Patch(':id/status')
  @Roles(UserRole.ADMIN, UserRole.DISPATCHER)
  updateStatus(@Param('id') id: string, @Body() dto: UpdateOrderStatusDto): Promise<Order> {
    return this.ordersService.updateStatus(id, dto.status, dto.note, dto.driverId);
  }

  /**
   * POST /api/orders/:id/return/start
   * Transitions a FAILED order into RETURNING with a mandatory returnReason.
   */
  @Post(':id/return/start')
  @Roles(UserRole.ADMIN, UserRole.DISPATCHER)
  startReturn(
    @Param('id') id: string,
    @Body() dto: StartReturnDto,
    @CurrentUser() user: JwtPayload,
  ): Promise<Order> {
    return this.ordersService.startReturn(id, dto, user);
  }

  /**
   * POST /api/orders/:id/return/complete
   * Transitions a RETURNING order into RETURNED and sets codSettlementStatus = RETURN_FEE_PENDING.
   */
  @Post(':id/return/complete')
  @Roles(UserRole.ADMIN, UserRole.DISPATCHER)
  completeReturn(
    @Param('id') id: string,
    @Body() dto: CompleteReturnDto,
    @CurrentUser() user: JwtPayload,
  ): Promise<Order> {
    return this.ordersService.completeReturn(id, dto, user);
  }

  /**
   * PATCH /api/orders/:id/assign
   * Assigns an order directly to a driver and emits a real-time WebSocket notification.
   */
  @Patch(':id/assign')
  @Roles(UserRole.ADMIN, UserRole.DISPATCHER)
  assignDriver(@Param('id') id: string, @Body() dto: AssignDriverDto): Promise<Order> {
    return this.ordersService.assignDriver(id, dto.driverId, dto.note);
  }

  /**
   * POST /api/orders/import-excel
   * Upload an excel file to bulk import orders.
   */
  @Post('import-excel')
  @Throttle({ default: { limit: 10, ttl: 60000 } })
  @Roles(UserRole.ADMIN, UserRole.DISPATCHER)
  @UseInterceptors(
    FileInterceptor('file', {
      limits: { fileSize: EXCEL_UPLOAD_LIMIT_BYTES },
    }),
  )
  async importExcel(@UploadedFile() file: Express.Multer.File) {
    try {
      return await this.ordersService.importExcel(file);
    } catch (error: unknown) {
      if (error instanceof HttpException) {
        throw error;
      }
      this.logger.error('Failed to process uploaded Excel file', error);
      throw new InternalServerErrorException('Không thể xử lý tệp Excel tải lên');
    }
  }
}
