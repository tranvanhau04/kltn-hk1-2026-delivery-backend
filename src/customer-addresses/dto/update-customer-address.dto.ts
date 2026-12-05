import { Transform, Type } from 'class-transformer';
import {
  IsBoolean,
  IsEnum,
  IsNotEmpty,
  IsNumber,
  IsOptional,
  IsString,
  Matches,
  Max,
  MaxLength,
  Min,
  ValidateIf,
} from 'class-validator';
import { CustomerAddressType } from '../../entities/customer-address.entity';

export class UpdateCustomerAddressDto {
  @IsOptional()
  @Transform(({ value }: { value: unknown }) => (typeof value === 'string' ? value.trim() : value))
  @IsString({ message: 'Nhãn địa chỉ phải là chuỗi ký tự' })
  @IsNotEmpty({ message: 'Nhãn địa chỉ không được để trống' })
  @MaxLength(100, { message: 'Nhãn địa chỉ tối đa 100 ký tự' })
  label?: string;

  @IsOptional()
  @Transform(({ value }: { value: unknown }) => (typeof value === 'string' ? value.trim() : value))
  @IsString({ message: 'Tên người liên hệ phải là chuỗi ký tự' })
  @IsNotEmpty({ message: 'Tên người liên hệ không được để trống' })
  @MaxLength(100, { message: 'Tên người liên hệ tối đa 100 ký tự' })
  contactName?: string;

  @IsOptional()
  @Transform(({ value }: { value: unknown }) =>
    typeof value === 'string' ? value.replace(/[\s.-]/g, '').trim() : value,
  )
  @IsString({ message: 'Số điện thoại liên hệ phải là chuỗi ký tự' })
  @Matches(/^(0|\+84)[35789][0-9]{8}$/, {
    message: 'Số điện thoại Việt Nam không hợp lệ (10 số bắt đầu bằng 03, 05, 07, 08, 09 hoặc +84)',
  })
  contactPhone?: string;

  @IsOptional()
  @Transform(({ value }: { value: unknown }) => (typeof value === 'string' ? value.trim() : value))
  @IsString({ message: 'Địa chỉ chi tiết phải là chuỗi ký tự' })
  @IsNotEmpty({ message: 'Địa chỉ chi tiết không được để trống' })
  @MaxLength(500, { message: 'Địa chỉ chi tiết tối đa 500 ký tự' })
  addressLine?: string;

  @IsOptional()
  @Transform(({ value }: { value: unknown }) => {
    if (value === null) return null;
    if (typeof value !== 'string') return value;
    const trimmed = value.trim();
    return trimmed.length > 0 ? trimmed : null;
  })
  @ValidateIf((_, value: unknown) => value !== null && value !== undefined)
  @IsString({ message: 'Phường/Xã phải là chuỗi ký tự' })
  @MaxLength(100, { message: 'Phường/Xã tối đa 100 ký tự' })
  ward?: string | null;

  @IsOptional()
  @Transform(({ value }: { value: unknown }) => {
    if (value === null) return null;
    if (typeof value !== 'string') return value;
    const trimmed = value.trim();
    return trimmed.length > 0 ? trimmed : null;
  })
  @ValidateIf((_, value: unknown) => value !== null && value !== undefined)
  @IsString({ message: 'Quận/Huyện phải là chuỗi ký tự' })
  @MaxLength(100, { message: 'Quận/Huyện tối đa 100 ký tự' })
  district?: string | null;

  @IsOptional()
  @Transform(({ value }: { value: unknown }) => {
    if (value === null) return null;
    if (typeof value !== 'string') return value;
    const trimmed = value.trim();
    return trimmed.length > 0 ? trimmed : null;
  })
  @ValidateIf((_, value: unknown) => value !== null && value !== undefined)
  @IsString({ message: 'Tỉnh/Thành phố phải là chuỗi ký tự' })
  @MaxLength(100, { message: 'Tỉnh/Thành phố tối đa 100 ký tự' })
  city?: string | null;

  @IsOptional()
  @Type(() => Number)
  @IsNumber({}, { message: 'Vĩ độ (latitude) phải là số' })
  @Min(-90, { message: 'Vĩ độ phải nằm trong khoảng [-90, 90]' })
  @Max(90, { message: 'Vĩ độ phải nằm trong khoảng [-90, 90]' })
  latitude?: number;

  @IsOptional()
  @Type(() => Number)
  @IsNumber({}, { message: 'Kinh độ (longitude) phải là số' })
  @Min(-180, { message: 'Kinh độ phải nằm trong khoảng [-180, 180]' })
  @Max(180, { message: 'Kinh độ phải nằm trong khoảng [-180, 180]' })
  longitude?: number;

  @IsOptional()
  @IsEnum(CustomerAddressType, {
    message: 'Loại địa chỉ không hợp lệ (PICKUP | DELIVERY | BOTH)',
  })
  type?: CustomerAddressType;

  @IsOptional()
  @IsBoolean({ message: 'isDefault phải là boolean' })
  isDefault?: boolean;
}
