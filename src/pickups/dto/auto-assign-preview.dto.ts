import { IsArray, IsOptional, IsString, MaxLength } from 'class-validator';

export class AutoAssignPreviewDto {
  @IsOptional()
  @IsString()
  @MaxLength(36)
  depotId?: string;

  @IsOptional()
  @IsArray()
  @IsString({ each: true })
  @MaxLength(36, { each: true })
  orderIds?: string[];
}
