import {
  Body,
  Controller,
  Get,
  HttpCode,
  HttpStatus,
  Param,
  Patch,
  Post,
  Query,
} from '@nestjs/common';
import { Throttle } from '@nestjs/throttler';
import { Roles } from '../auth/decorators/roles.decorator';
import { CurrentUser } from '../auth/decorators/current-user.decorator';
import type { JwtPayload } from '../auth/interfaces/jwt-payload.interface';
import { UserRole } from '../entities/user.entity';
import { CustomerOrdersService } from './customer-orders.service';
import { CreateCustomerOrderDto } from './dto/create-customer-order.dto';
import { CancelCustomerOrderDto, QueryCustomerOrdersDto } from './dto/query-customer-orders.dto';

@Controller('customer/orders')
@Roles(UserRole.CUSTOMER)
export class CustomerOrdersController {
  constructor(private readonly customerOrdersService: CustomerOrdersService) {}

  @Post('estimate')
  @HttpCode(HttpStatus.OK)
  estimate(@CurrentUser() user: JwtPayload, @Body() dto: CreateCustomerOrderDto) {
    return this.customerOrdersService.estimateBeforeOrder(user.sub, dto);
  }

  @Post()
  @Throttle({ default: { limit: 25, ttl: 60000 } })
  @HttpCode(HttpStatus.CREATED)
  create(@CurrentUser() user: JwtPayload, @Body() dto: CreateCustomerOrderDto) {
    return this.customerOrdersService.createOrder(user.sub, dto);
  }

  @Get()
  findAll(@CurrentUser() user: JwtPayload, @Query() query: QueryCustomerOrdersDto) {
    return this.customerOrdersService.findAll(user.sub, query);
  }

  @Get(':id')
  findOne(@CurrentUser() user: JwtPayload, @Param('id') id: string) {
    return this.customerOrdersService.findOne(user.sub, id);
  }

  @Patch(':id/cancel')
  @HttpCode(HttpStatus.OK)
  cancel(
    @CurrentUser() user: JwtPayload,
    @Param('id') id: string,
    @Body() dto: CancelCustomerOrderDto,
  ) {
    return this.customerOrdersService.cancelOrder(user.sub, id, dto);
  }

  @Post(':id/redeliver')
  @HttpCode(HttpStatus.OK)
  requestRedelivery(@CurrentUser() user: JwtPayload, @Param('id') id: string) {
    return this.customerOrdersService.requestRedelivery(user.sub, id);
  }
}
