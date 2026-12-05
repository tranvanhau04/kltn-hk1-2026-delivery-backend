import { IsNotEmpty, IsOptional, IsString, MaxLength, MinLength } from 'class-validator';

export class MarkPayoutPaidDto {
  @IsString({ message: 'paymentReference phải là chuỗi văn bản' })
  @IsNotEmpty({ message: 'Vui lòng nhập mã giao dịch chuyển khoản (paymentReference)' })
  @MinLength(3, { message: 'Mã giao dịch chuyển khoản phải có ít nhất 3 ký tự' })
  @MaxLength(100, { message: 'Mã giao dịch chuyển khoản tối đa 100 ký tự' })
  paymentReference: string;

  @IsOptional()
  @IsString()
  @MaxLength(500)
  note?: string;
}
