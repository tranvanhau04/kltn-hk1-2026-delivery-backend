import { Transform, Type } from 'class-transformer';
import {
  ArrayMaxSize,
  ArrayMinSize,
  IsArray,
  IsInt,
  IsNotEmpty,
  IsNumber,
  IsOptional,
  IsString,
  Max,
  MaxLength,
  Min,
  ValidateNested,
} from 'class-validator';

export const MAX_ROUTES_PAGE_LIMIT = 100;

export class ConfirmStopDto {
  @IsString()
  @IsNotEmpty()
  @MaxLength(64)
  orderId: string;

  @Type(() => Number)
  @IsInt()
  @Min(1)
  sequenceNo: number;

  @IsOptional()
  @IsNumber()
  estimatedArrivalMin?: number | null;

  @IsOptional()
  @IsNumber()
  latitude?: number;

  @IsOptional()
  @IsNumber()
  longitude?: number;
}

export class ConfirmRouteDto {
  @IsString()
  @IsNotEmpty()
  @MaxLength(64)
  depotId: string;

  @IsString()
  @IsNotEmpty()
  @MaxLength(64)
  driverId: string;

  @IsArray()
  @ArrayMinSize(1)
  @ArrayMaxSize(200)
  @ValidateNested({ each: true })
  @Type(() => ConfirmStopDto)
  stops: ConfirmStopDto[];

  @Type(() => Number)
  @IsNumber()
  @Min(0)
  totalDistanceKm: number;

  @Type(() => Number)
  @IsNumber()
  @Min(0)
  totalEstimatedTimeMin: number;

  @IsOptional()
  @Type(() => Number)
  @IsNumber()
  @Min(0)
  totalWeightKg?: number;

  @IsOptional()
  @Type(() => Number)
  @IsNumber()
  @Min(0)
  totalVolumeM3?: number;

  @IsOptional()
  @IsArray()
  @ArrayMaxSize(5000)
  polyline: [number, number][];
}

export class ConfirmRoutesDto {
  @IsArray()
  @ArrayMinSize(1)
  @ArrayMaxSize(50)
  @ValidateNested({ each: true })
  @Type(() => ConfirmRouteDto)
  routes: ConfirmRouteDto[];
}

export class QueryRoutesDto {
  @IsOptional()
  @IsString()
  @MaxLength(64)
  depotId?: string;

  @IsOptional()
  @IsString()
  @MaxLength(64)
  driverId?: string;

  @IsOptional()
  @IsString()
  @MaxLength(32)
  status?: string;

  @IsOptional()
  @IsString()
  @MaxLength(32)
  date?: string;

  @IsOptional()
  @Type(() => Number)
  @IsInt()
  @Min(1)
  page?: number = 1;

  @IsOptional()
  @Transform(({ value }) => {
    const n = Number(value);
    if (!Number.isFinite(n)) return 20;
    return Math.min(MAX_ROUTES_PAGE_LIMIT, Math.max(1, Math.trunc(n)));
  })
  @IsInt()
  @Min(1)
  @Max(MAX_ROUTES_PAGE_LIMIT)
  limit?: number = 20;
}
