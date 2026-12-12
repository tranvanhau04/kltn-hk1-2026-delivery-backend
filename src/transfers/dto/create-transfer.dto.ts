import {
  ArrayMaxSize,
  ArrayMinSize,
  ArrayUnique,
  IsArray,
  IsEnum,
  IsNotEmpty,
  IsOptional,
  IsString,
  MaxLength,
} from 'class-validator';
import { Transform } from 'class-transformer';
import { HubTransferDirection } from '../../entities/hub-transfer.entity';

export class CreateTransferDto {
  @IsNotEmpty({ message: 'Vui lòng chọn kho xuất phát (fromDepotId)' })
  @IsString()
  @MaxLength(36)
  fromDepotId: string;

  @IsNotEmpty({ message: 'Vui lòng chọn kho đích (toDepotId)' })
  @IsString()
  @MaxLength(36)
  toDepotId: string;

  @IsArray({ message: 'orderIds phải là mảng mã đơn hàng' })
  @ArrayMinSize(1, { message: 'Vui lòng chọn ít nhất 1 đơn hàng để xếp chuyến trung chuyển' })
  @ArrayMaxSize(200, { message: 'Mỗi chuyến trung chuyển tối đa 200 đơn hàng' })
  @ArrayUnique({ message: 'Danh sách đơn hàng không được trùng lặp' })
  @IsString({ each: true })
  @MaxLength(36, { each: true })
  orderIds: string[];

  @IsOptional()
  @IsEnum(HubTransferDirection, { message: 'direction phải là FORWARD hoặc RETURN' })
  direction?: HubTransferDirection;

  @IsOptional()
  @Transform(({ value }: { value: unknown }) => (typeof value === 'string' ? value.trim() : value))
  @IsString()
  @MaxLength(30)
  vehiclePlate?: string;

  @IsOptional()
  @Transform(({ value }: { value: unknown }) => (typeof value === 'string' ? value.trim() : value))
  @IsString()
  @MaxLength(100)
  driverName?: string;

  @IsOptional()
  @Transform(({ value }: { value: unknown }) =>
    typeof value === 'string' ? value.replace(/[\s.-]/g, '').trim() : value,
  )
  @IsString()
  @MaxLength(20)
  driverPhone?: string;

  @IsOptional()
  @Transform(({ value }: { value: unknown }) => (typeof value === 'string' ? value.trim() : value))
  @IsString()
  @MaxLength(1000)
  note?: string;
}
