import { Type } from 'class-transformer';
import {
  ArrayMaxSize,
  ArrayMinSize,
  IsArray,
  IsNotEmpty,
  IsOptional,
  IsString,
  MaxLength,
  ValidateNested,
} from 'class-validator';

export class AutoAssignDriverItemDto {
  @IsString()
  @IsNotEmpty({ message: 'driverId không được để trống' })
  @MaxLength(36)
  driverId: string;

  @IsArray()
  @ArrayMinSize(1, { message: 'orderIds phải chứa ít nhất 1 đơn hàng' })
  @ArrayMaxSize(200, { message: 'Mỗi tài xế chỉ nhận tối đa 200 đơn hàng mỗi lần phân công' })
  @IsString({ each: true })
  @MaxLength(36, { each: true })
  orderIds: string[];

  @IsOptional()
  @IsString()
  @MaxLength(36)
  targetHubId?: string;

  @IsOptional()
  @IsString()
  @MaxLength(500)
  note?: string;
}

export class AutoAssignCommitDto {
  @IsOptional()
  @IsString()
  @MaxLength(36)
  depotId?: string;

  @IsArray()
  @ArrayMinSize(1, { message: 'assignments phải chứa ít nhất 1 phân công' })
  @ArrayMaxSize(100, { message: 'Tối đa 100 tài xế mỗi lần xác nhận tự động điều phối' })
  @ValidateNested({ each: true })
  @Type(() => AutoAssignDriverItemDto)
  assignments: AutoAssignDriverItemDto[];
}
