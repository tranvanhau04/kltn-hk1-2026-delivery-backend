import { Type } from 'class-transformer';
import { IsEnum, IsInt, IsOptional, IsString, Max, Min } from 'class-validator';
import { CodPayoutStatus } from '../../entities/cod-payout.entity';

export class QueryPayoutsDto {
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

  @IsOptional()
  @IsString()
  customerId?: string;

  @IsOptional()
  @IsEnum(CodPayoutStatus, { message: 'Trạng thái phiếu chi không hợp lệ' })
  status?: CodPayoutStatus;

  @IsOptional()
  @IsString()
  search?: string;
}
