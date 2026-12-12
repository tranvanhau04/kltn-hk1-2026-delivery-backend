import { IsNotEmpty, IsOptional, IsString, MaxLength } from 'class-validator';

export class AssignPickupDto {
  @IsNotEmpty({ message: 'orderId là bắt buộc' })
  @IsString()
  @MaxLength(36)
  orderId: string;

  @IsNotEmpty({ message: 'driverId là bắt buộc' })
  @IsString()
  @MaxLength(36)
  driverId: string;

  @IsOptional()
  @IsString()
  @MaxLength(36)
  targetHubId?: string;

  @IsOptional()
  @IsString()
  @MaxLength(500)
  note?: string;
}
