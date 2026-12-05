import { Type } from 'class-transformer';
import { IsIn, IsInt, IsOptional, IsString, Max, Min } from 'class-validator';

export class QueryShortfallsDto {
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
  @IsIn(['POD_SHORTFALL', 'SHIFT_SHORTFALL'])
  shortfallType?: 'POD_SHORTFALL' | 'SHIFT_SHORTFALL';

  @IsOptional()
  @IsIn(['PENDING', 'RESOLVED', 'ALL'])
  status?: 'PENDING' | 'RESOLVED' | 'ALL' = 'ALL';

  @IsOptional()
  @IsString()
  driverId?: string;

  @IsOptional()
  @IsString()
  shiftId?: string;

  @IsOptional()
  @IsString()
  search?: string;
}
