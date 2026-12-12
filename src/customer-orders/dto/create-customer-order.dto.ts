import { Transform, Type } from 'class-transformer';
import {
  IsEnum,
  IsNotEmpty,
  IsNumber,
  IsOptional,
  IsString,
  Matches,
  Max,
  MaxLength,
  Min,
} from 'class-validator';
import { FeePayer, PickupMethod, ServiceType } from '../../entities/order.entity';

const VN_PHONE_REGEX = /^(0|\+84)[35789][0-9]{8}$/;

export class CreateCustomerOrderDto {
  // --- Pickup source: either Address Book ID or inline sender fields ---
  @IsOptional()
  @IsString({ message: 'pickupAddressId phải là chuỗi ký tự' })
  @MaxLength(36)
  pickupAddressId?: string;

  @IsOptional()
  @Transform(({ value }: { value: unknown }) => (typeof value === 'string' ? value.trim() : value))
  @IsString({ message: 'Tên người gửi phải là chuỗi ký tự' })
  @MaxLength(100)
  senderName?: string;

  @IsOptional()
  @Transform(({ value }: { value: unknown }) =>
    typeof value === 'string' ? value.replace(/[\s.-]/g, '').trim() : value,
  )
  @IsString({ message: 'Số điện thoại người gửi phải là chuỗi ký tự' })
  @Matches(VN_PHONE_REGEX, {
    message: 'Số điện thoại người gửi không hợp lệ (10 số VN bắt đầu bằng 03/05/07/08/09 hoặc +84)',
  })
  senderPhone?: string;

  @IsOptional()
  @Transform(({ value }: { value: unknown }) => (typeof value === 'string' ? value.trim() : value))
  @IsString({ message: 'Địa chỉ lấy hàng phải là chuỗi ký tự' })
  @MaxLength(500)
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

  // --- Delivery source: either Address Book ID or inline receiver fields ---
  @IsOptional()
  @IsString({ message: 'deliveryAddressId phải là chuỗi ký tự' })
  @MaxLength(36)
  deliveryAddressId?: string;

  @IsOptional()
  @Transform(({ value }: { value: unknown }) => (typeof value === 'string' ? value.trim() : value))
  @IsString({ message: 'Tên người nhận phải là chuỗi ký tự' })
  @MaxLength(100)
  receiverName?: string;

  @IsOptional()
  @Transform(({ value }: { value: unknown }) =>
    typeof value === 'string' ? value.replace(/[\s.-]/g, '').trim() : value,
  )
  @IsString({ message: 'Số điện thoại người nhận phải là chuỗi ký tự' })
  @Matches(VN_PHONE_REGEX, {
    message:
      'Số điện thoại người nhận không hợp lệ (10 số VN bắt đầu bằng 03/05/07/08/09 hoặc +84)',
  })
  receiverPhone?: string;

  @IsOptional()
  @Transform(({ value }: { value: unknown }) => (typeof value === 'string' ? value.trim() : value))
  @IsString({ message: 'Địa chỉ giao hàng phải là chuỗi ký tự' })
  @MaxLength(500)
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

  // --- Package & Service options ---
  @IsNotEmpty({ message: 'Tên hàng hóa không được để trống' })
  @Transform(({ value }: { value: unknown }) => (typeof value === 'string' ? value.trim() : value))
  @IsString({ message: 'Tên hàng hóa phải là chuỗi ký tự' })
  @MaxLength(255, { message: 'Tên hàng hóa tối đa 255 ký tự' })
  itemName: string;

  @Type(() => Number)
  @IsNumber({}, { message: 'Khối lượng (weightKg) phải là số' })
  @Min(0.01, { message: 'Khối lượng phải lớn hơn 0 kg' })
  @Max(1000, { message: 'Khối lượng tối đa 1000 kg' })
  weightKg: number;

  @IsOptional()
  @Type(() => Number)
  @IsNumber({}, { message: 'Thể tích (volumeM3) phải là số' })
  @Min(0.001, { message: 'Thể tích phải lớn hơn 0 m3' })
  @Max(100, { message: 'Thể tích tối đa 100 m3' })
  volumeM3?: number;

  @IsOptional()
  @Type(() => Number)
  @IsNumber({}, { message: 'Tiền thu hộ COD (codAmount) phải là số' })
  @Min(0, { message: 'Tiền thu hộ COD không được âm' })
  codAmount?: number;

  @IsOptional()
  @Type(() => Number)
  @IsNumber({}, { message: 'Giá trị khai báo (declaredValue) phải là số' })
  @Min(0, { message: 'Giá trị khai báo không được âm' })
  declaredValue?: number;

  @IsOptional()
  @IsEnum(PickupMethod, {
    message: 'Hình thức lấy hàng không hợp lệ (DOOR_PICKUP | DROP_OFF_AT_HUB)',
  })
  pickupMethod?: PickupMethod;

  @IsOptional()
  @IsEnum(ServiceType, { message: 'Gói dịch vụ không hợp lệ (STANDARD | EXPRESS)' })
  serviceType?: ServiceType;

  @IsOptional()
  @IsEnum(FeePayer, { message: 'Người trả phí không hợp lệ (SENDER | RECEIVER)' })
  feePayer?: FeePayer;

  @IsOptional()
  @Transform(({ value }: { value: unknown }) => (typeof value === 'string' ? value.trim() : value))
  @IsString({ message: 'Ghi chú phải là chuỗi ký tự' })
  @MaxLength(1000, { message: 'Ghi chú tối đa 1000 ký tự' })
  notes?: string;
}
