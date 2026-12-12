import {
  ArrayMaxSize,
  ArrayUnique,
  IsArray,
  IsNotEmpty,
  IsOptional,
  IsString,
  MaxLength,
} from 'class-validator';

export class CreatePayoutDto {
  @IsString({ message: 'customerId phải là chuỗi hợp lệ' })
  @IsNotEmpty({ message: 'Vui lòng chọn Shop/Khách hàng (customerId)' })
  customerId: string;

  /**
   * Optional explicit list of order IDs to include.
   * When omitted, all currently eligible orders (RECONCILED_AT_HUB / RETURN_FEE_PENDING) of the Shop are included.
   */
  @IsOptional()
  @IsArray({ message: 'orderIds phải là mảng chuỗi' })
  @ArrayMaxSize(200, { message: 'Mỗi phiếu chi chỉ được chọn tối đa 200 đơn hàng' })
  @ArrayUnique({ message: 'Danh sách orderIds không được chứa mã đơn trùng lặp' })
  @IsString({ each: true })
  orderIds?: string[];

  @IsOptional()
  @IsString()
  @MaxLength(100)
  bankName?: string;

  @IsOptional()
  @IsString()
  @MaxLength(50)
  bankAccountNo?: string;

  @IsOptional()
  @IsString()
  @MaxLength(100)
  bankAccountHolder?: string;
}
