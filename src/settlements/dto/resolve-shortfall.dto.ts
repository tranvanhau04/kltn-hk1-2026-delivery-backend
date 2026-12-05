import { IsEnum, IsNotEmpty, IsOptional, IsString, MaxLength, MinLength } from 'class-validator';
import { ShortfallResolution } from '../../entities/order.entity';

export class ResolveShortfallDto {
  @IsEnum(ShortfallResolution, {
    message: 'resolution phải là DRIVER_DEBT_CONFIRMED hoặc ADJUST_SHOP_COD',
  })
  resolution: ShortfallResolution;

  @IsString({ message: 'note phải là chuỗi văn bản' })
  @IsNotEmpty({ message: 'Vui lòng nhập ghi chú / lý do xử lý shortfall' })
  @MinLength(5, { message: 'Ghi chú xử lý phải có ít nhất 5 ký tự' })
  @MaxLength(1000, { message: 'Ghi chú xử lý tối đa 1000 ký tự' })
  note: string;

  @IsOptional()
  @IsString()
  @MaxLength(500)
  evidenceUrl?: string;
}
