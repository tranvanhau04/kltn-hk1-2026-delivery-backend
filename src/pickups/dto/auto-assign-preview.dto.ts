import { ArrayMaxSize, IsArray, IsOptional, IsString, MaxLength } from 'class-validator';

export class AutoAssignPreviewDto {
  @IsOptional()
  @IsString()
  @MaxLength(36)
  depotId?: string;

  @IsOptional()
  @IsArray()
  @ArrayMaxSize(200, { message: 'Tối đa 200 đơn hàng mỗi lần tính toán tự động điều phối' })
  @IsString({ each: true })
  @MaxLength(36, { each: true })
  orderIds?: string[];
}
