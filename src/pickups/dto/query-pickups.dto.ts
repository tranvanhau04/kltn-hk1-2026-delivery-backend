import { Type } from 'class-transformer';
import { IsEnum, IsInt, IsOptional, IsString, Max, MaxLength, Min } from 'class-validator';
import { PickupTaskStatus } from '../../entities/pickup-task.entity';
import { OrderStatus, PickupMethod } from '../../entities/order.entity';

export class QueryPickupsDto {
  @IsOptional()
  @IsEnum(PickupTaskStatus)
  status?: PickupTaskStatus;

  @IsOptional()
  @IsString()
  @MaxLength(36)
  hubId?: string;

  @IsOptional()
  @IsString()
  @MaxLength(36)
  driverId?: string;

  @IsOptional()
  @IsString()
  @MaxLength(100)
  search?: string;

  @IsOptional()
  @Type(() => Number)
  @IsInt()
  @Min(1)
  page?: number = 1;

  @IsOptional()
  @Type(() => Number)
  @IsInt()
  @Min(1)
  @Max(100)
  limit?: number = 20;
}

export class QueryPendingOrdersDto {
  @IsOptional()
  @IsEnum([OrderStatus.CREATED, OrderStatus.CONFIRMED], {
    message: 'status chỉ hỗ trợ CREATED hoặc CONFIRMED',
  })
  status?: OrderStatus.CREATED | OrderStatus.CONFIRMED;

  @IsOptional()
  @IsEnum(PickupMethod)
  pickupMethod?: PickupMethod;

  @IsOptional()
  @IsString()
  @MaxLength(36)
  hubId?: string;

  @IsOptional()
  @IsString()
  @MaxLength(100)
  search?: string;

  @IsOptional()
  @Type(() => Number)
  @IsInt()
  @Min(1)
  page?: number = 1;

  @IsOptional()
  @Type(() => Number)
  @IsInt()
  @Min(1)
  @Max(100)
  limit?: number = 20;
}

export class QueryDriverPickupsDto {
  @IsOptional()
  @IsEnum(PickupTaskStatus)
  status?: PickupTaskStatus;

  @IsOptional()
  @IsString()
  scope?: 'active' | 'history' | 'all';
}
