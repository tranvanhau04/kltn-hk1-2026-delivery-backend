import { IsNotEmpty, IsString, MaxLength, MinLength } from 'class-validator';

export class StartReturnDto {
  @IsString()
  @IsNotEmpty({ message: 'Vui lòng nhập lý do hoàn hàng (returnReason)' })
  @MinLength(3, { message: 'Lý do hoàn hàng cần tối thiểu 3 ký tự' })
  @MaxLength(500, { message: 'Lý do hoàn hàng không quá 500 ký tự' })
  returnReason: string;
}
