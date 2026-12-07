import { IsOptional, IsString, IsInt, Min, Max } from 'class-validator';
import { Transform, Type } from 'class-transformer';
import { OrderStatus } from '../../entities/order.entity';

export const MAX_ORDER_PAGE_LIMIT = 200;

export class QueryOrderDto {
  @IsOptional()
  status?: OrderStatus | OrderStatus[];

  @IsOptional()
  @IsString()
  zoneId?: string;

  @IsOptional()
  @IsString()
  hubId?: string;

  @IsOptional()
  @IsString()
  regionId?: string;

  @IsOptional()
  @IsString()
  search?: string;

  @IsOptional()
  @Type(() => Number)
  @IsInt()
  @Min(1)
  page?: number = 1;

  @IsOptional()
  @Transform(({ value }) => {
    const n = Number(value);
    if (!Number.isFinite(n)) return 50;
    return Math.min(MAX_ORDER_PAGE_LIMIT, Math.max(1, Math.trunc(n)));
  })
  @IsInt()
  @Min(1)
  @Max(MAX_ORDER_PAGE_LIMIT)
  limit?: number = 50;
}
