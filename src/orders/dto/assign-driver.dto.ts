import { IsNotEmpty, IsOptional, IsString, MaxLength } from 'class-validator';

export class AssignDriverDto {
  @IsString()
  @IsNotEmpty()
  @MaxLength(64)
  driverId: string;

  @IsOptional()
  @IsString()
  @MaxLength(500)
  note?: string;
}
