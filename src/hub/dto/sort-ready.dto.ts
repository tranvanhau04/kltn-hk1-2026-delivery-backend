import { IsNotEmpty, IsOptional, IsString, MaxLength } from 'class-validator';

export class SortReadyDto {
  @IsNotEmpty({ message: 'orderId là bắt buộc' })
  @IsString()
  @MaxLength(36)
  orderId: string;

  @IsNotEmpty({ message: 'Vui lòng chọn Hub giao hàng (deliveryDepotId)' })
  @IsString()
  @MaxLength(36)
  deliveryDepotId: string;

  @IsOptional()
  @IsString()
  @MaxLength(36)
  zoneId?: string | null;

  @IsOptional()
  @IsString()
  @MaxLength(500)
  note?: string;
}
