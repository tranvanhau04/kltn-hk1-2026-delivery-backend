import { Type } from 'class-transformer';
import {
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
  @ValidateNested({ each: true })
  @Type(() => AutoAssignDriverItemDto)
  assignments: AutoAssignDriverItemDto[];
}
