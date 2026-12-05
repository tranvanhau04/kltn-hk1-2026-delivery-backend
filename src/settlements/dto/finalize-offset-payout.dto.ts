import { IsOptional, IsString, MaxLength } from 'class-validator';

export class FinalizeOffsetPayoutDto {
  @IsOptional()
  @IsString()
  @MaxLength(500)
  note?: string;
}
