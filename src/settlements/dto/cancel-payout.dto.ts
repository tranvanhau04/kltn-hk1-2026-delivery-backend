import { IsNotEmpty, IsString, MaxLength, MinLength } from 'class-validator';

export class CancelPayoutDto {
  @IsString({ message: 'reason phải là chuỗi văn bản' })
  @IsNotEmpty({ message: 'Vui lòng nhập lý do hủy phiếu chi' })
  @MinLength(5, { message: 'Lý do hủy phiếu chi phải có ít nhất 5 ký tự' })
  @MaxLength(1000, { message: 'Lý do hủy phiếu chi tối đa 1000 ký tự' })
  reason: string;
}
