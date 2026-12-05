import { IsNotEmpty, IsOptional, IsString, MaxLength } from 'class-validator';

export class ScanInboundDto {
  @IsNotEmpty({ message: 'Vui lòng nhập mã vận đơn (orderCode)' })
  @IsString()
  @MaxLength(50)
  orderCode: string;

  @IsNotEmpty({ message: 'Vui lòng chọn Hub nhập kho (hubId)' })
  @IsString()
  @MaxLength(36)
  hubId: string;

  @IsOptional()
  @IsString()
  @MaxLength(500)
  note?: string;
}
