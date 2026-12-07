import { ArrayMaxSize, IsArray, IsOptional, IsString, MaxLength } from 'class-validator';

export class OptimizeVrpDto {
  @IsOptional()
  @IsString()
  @MaxLength(64)
  depotId?: string;

  @IsOptional()
  @IsArray()
  @ArrayMaxSize(200, { message: 'Tối đa 200 đơn hàng mỗi lần tối ưu tuyến VRP' })
  @IsString({ each: true })
  @MaxLength(64, { each: true })
  orderIds?: string[];

  @IsOptional()
  @IsArray()
  @ArrayMaxSize(100, { message: 'Tối đa 100 tài xế mỗi lần tối ưu tuyến VRP' })
  @IsString({ each: true })
  @MaxLength(64, { each: true })
  driverIds?: string[];

  @IsOptional()
  @IsString()
  @MaxLength(64)
  zoneId?: string;
}
