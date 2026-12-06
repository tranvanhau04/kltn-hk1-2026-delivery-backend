import { IsOptional, IsString, MaxLength } from 'class-validator';

export class CompleteReturnDto {
  @IsOptional()
  @IsString()
  @MaxLength(500, { message: 'Ghi chú không quá 500 ký tự' })
  note?: string;
}
