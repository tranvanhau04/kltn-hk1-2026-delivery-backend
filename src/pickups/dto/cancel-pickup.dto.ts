import { IsOptional, IsString, MaxLength } from 'class-validator';

export class CancelPickupDto {
  @IsOptional()
  @IsString()
  @MaxLength(500)
  reason?: string;
}
