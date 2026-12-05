import { Type } from 'class-transformer';
import { IsNotEmpty, IsNumber, IsPositive, IsString, MaxLength, MinLength } from 'class-validator';

export class RecordDebtPaymentDto {
  @Type(() => Number)
  @IsNumber(
    { allowNaN: false, allowInfinity: false, maxDecimalPlaces: 2 },
    { message: 'Số tiền thanh toán phải là số hợp lệ' },
  )
  @IsPositive({ message: 'Số tiền thanh toán phải lớn hơn 0' })
  amount: number;

  @IsString({ message: 'referenceCode phải là chuỗi văn bản' })
  @IsNotEmpty({ message: 'Vui lòng nhập mã tham chiếu giao dịch (referenceCode)' })
  @MinLength(3, { message: 'Mã tham chiếu phải có ít nhất 3 ký tự' })
  @MaxLength(100, { message: 'Mã tham chiếu tối đa 100 ký tự' })
  referenceCode: string;

  @IsString({ message: 'note phải là chuỗi văn bản' })
  @IsNotEmpty({ message: 'Vui lòng nhập ghi chú thanh toán công nợ' })
  @MinLength(5, { message: 'Ghi chú phải có ít nhất 5 ký tự' })
  @MaxLength(1000, { message: 'Ghi chú tối đa 1000 ký tự' })
  note: string;
}
