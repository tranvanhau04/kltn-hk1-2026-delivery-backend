import { Type } from 'class-transformer';
import { IsEnum, IsInt, IsOptional, IsString, Max, MaxLength, Min } from 'class-validator';
import { HubTransferDirection, HubTransferStatus } from '../../entities/hub-transfer.entity';

export class QueryTransfersDto {
  @IsOptional()
  @IsEnum(HubTransferStatus)
  status?: HubTransferStatus;

  @IsOptional()
  @IsEnum(HubTransferDirection)
  direction?: HubTransferDirection;

  @IsOptional()
  @IsString()
  @MaxLength(36)
  fromDepotId?: string;

  @IsOptional()
  @IsString()
  @MaxLength(36)
  toDepotId?: string;

  @IsOptional()
  @IsString()
  @MaxLength(100)
  search?: string;

  @IsOptional()
  @Type(() => Number)
  @IsInt()
  @Min(1)
  page?: number;

  @IsOptional()
  @Type(() => Number)
  @IsInt()
  @Min(1)
  @Max(100)
  limit?: number;
}
