import { Transform, Type } from 'class-transformer';
import { IsEnum, IsNumber, IsOptional, IsString, Max, MaxLength, Min } from 'class-validator';
import { FeePayer, ServiceType } from '../../entities/order.entity';

export class EstimatePricingDto {
  @IsOptional()
  @Transform(({ value }: { value: unknown }) => (typeof value === 'string' ? value.trim() : value))
  @IsString({ message: 'Địa chỉ lấy hàng phải là chuỗi ký tự' })
  @MaxLength(500, { message: 'Địa chỉ lấy hàng tối đa 500 ký tự' })
  pickupAddress?: string;

  @IsOptional()
  @Type(() => Number)
  @IsNumber({}, { message: 'pickupLatitude phải là số' })
  @Min(-90)
  @Max(90)
  pickupLatitude?: number;

  @IsOptional()
  @Type(() => Number)
  @IsNumber({}, { message: 'pickupLongitude phải là số' })
  @Min(-180)
  @Max(180)
  pickupLongitude?: number;

  @IsOptional()
  @Transform(({ value }: { value: unknown }) => (typeof value === 'string' ? value.trim() : value))
  @IsString({ message: 'Địa chỉ giao hàng phải là chuỗi ký tự' })
  @MaxLength(500, { message: 'Địa chỉ giao hàng tối đa 500 ký tự' })
  deliveryAddress?: string;

  @IsOptional()
  @Type(() => Number)
  @IsNumber({}, { message: 'deliveryLatitude phải là số' })
  @Min(-90)
  @Max(90)
  deliveryLatitude?: number;

  @IsOptional()
  @Type(() => Number)
  @IsNumber({}, { message: 'deliveryLongitude phải là số' })
  @Min(-180)
  @Max(180)
  deliveryLongitude?: number;

  @Type(() => Number)
  @IsNumber({}, { message: 'Khối lượng (weightKg) phải là số' })
  @Min(0.01, { message: 'Khối lượng phải lớn hơn 0 kg' })
  @Max(1000, { message: 'Khối lượng tối đa 1000 kg' })
  weightKg: number;

  @IsOptional()
  @Type(() => Number)
  @IsNumber({}, { message: 'Giá trị khai báo (declaredValue) phải là số' })
  @Min(0, { message: 'Giá trị khai báo không được âm' })
  declaredValue?: number;

  @IsOptional()
  @Type(() => Number)
  @IsNumber({}, { message: 'Tiền thu hộ COD (codAmount) phải là số' })
  @Min(0, { message: 'Tiền thu hộ COD không được âm' })
  codAmount?: number;

  @IsOptional()
  @IsEnum(ServiceType, { message: 'Gói dịch vụ không hợp lệ (STANDARD | EXPRESS)' })
  serviceType?: ServiceType;

  @IsOptional()
  @IsEnum(FeePayer, { message: 'Người trả phí không hợp lệ (SENDER | RECEIVER)' })
  feePayer?: FeePayer;
}
