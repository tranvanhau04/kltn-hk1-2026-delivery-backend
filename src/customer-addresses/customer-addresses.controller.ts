import {
  BadRequestException,
  Body,
  Controller,
  Delete,
  Get,
  HttpCode,
  HttpStatus,
  Param,
  Patch,
  Post,
  Query,
} from '@nestjs/common';
import { Roles } from '../auth/decorators/roles.decorator';
import { CurrentUser } from '../auth/decorators/current-user.decorator';
import type { JwtPayload } from '../auth/interfaces/jwt-payload.interface';
import { UserRole } from '../entities/user.entity';
import { CustomerAddressType } from '../entities/customer-address.entity';
import { CustomerAddressesService } from './customer-addresses.service';
import { CreateCustomerAddressDto } from './dto/create-customer-address.dto';
import { UpdateCustomerAddressDto } from './dto/update-customer-address.dto';

@Controller('customer/addresses')
@Roles(UserRole.CUSTOMER)
export class CustomerAddressesController {
  constructor(private readonly addressesService: CustomerAddressesService) {}

  @Get()
  findAll(@CurrentUser() user: JwtPayload, @Query('type') type?: string) {
    let parsedType: CustomerAddressType | undefined;
    if (type !== undefined && type !== '') {
      const upper = type.toUpperCase() as CustomerAddressType;
      if (!Object.values(CustomerAddressType).includes(upper)) {
        throw new BadRequestException('Loại địa chỉ không hợp lệ (PICKUP | DELIVERY | BOTH)');
      }
      parsedType = upper;
    }
    return this.addressesService.findAll(user.sub, parsedType);
  }

  @Get(':id')
  findOne(@CurrentUser() user: JwtPayload, @Param('id') id: string) {
    return this.addressesService.findOne(user.sub, id);
  }

  @Post()
  @HttpCode(HttpStatus.CREATED)
  create(@CurrentUser() user: JwtPayload, @Body() dto: CreateCustomerAddressDto) {
    return this.addressesService.create(user.sub, dto);
  }

  @Patch(':id')
  @HttpCode(HttpStatus.OK)
  update(
    @CurrentUser() user: JwtPayload,
    @Param('id') id: string,
    @Body() dto: UpdateCustomerAddressDto,
  ) {
    return this.addressesService.update(user.sub, id, dto);
  }

  @Patch(':id/default')
  @HttpCode(HttpStatus.OK)
  setDefault(@CurrentUser() user: JwtPayload, @Param('id') id: string) {
    return this.addressesService.setDefault(user.sub, id);
  }

  @Delete(':id')
  @HttpCode(HttpStatus.OK)
  remove(@CurrentUser() user: JwtPayload, @Param('id') id: string) {
    return this.addressesService.remove(user.sub, id);
  }
}
