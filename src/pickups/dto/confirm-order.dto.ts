import { IsOptional, IsString, MaxLength } from 'class-validator';

export class ConfirmOrderDto {
  @IsOptional()
  @IsString()
  @MaxLength(36)
  pickupDepotId?: string;

  @IsOptional()
  @IsString()
  @MaxLength(500)
  note?: string;
}
