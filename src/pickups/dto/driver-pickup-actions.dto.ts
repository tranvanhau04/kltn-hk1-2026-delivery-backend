import { IsNotEmpty, IsOptional, IsString, MaxLength } from 'class-validator';

export class PickedUpDto {
  @IsOptional()
  @IsString()
  @MaxLength(1000)
  pickupPhotoUrl?: string;

  @IsOptional()
  @IsString()
  @MaxLength(500)
  note?: string;
}

export class HandoverHubDto {
  @IsOptional()
  @IsString()
  @MaxLength(500)
  note?: string;
}

export class FailPickupDto {
  @IsNotEmpty({ message: 'Vui lòng nhập lý do lấy hàng thất bại' })
  @IsString()
  @MaxLength(500)
  failureReason: string;

  @IsOptional()
  @IsString()
  @MaxLength(500)
  note?: string;
}
