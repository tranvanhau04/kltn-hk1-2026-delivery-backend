import { IsNumber, IsOptional, IsString, MaxLength, Min } from 'class-validator';
import { Type } from 'class-transformer';

/**
 * Standard SePay webhook payload format (https://docs.sepay.vn/tich-hop-webhooks.html).
 */
export class SePayWebhookDto {
  @IsOptional()
  id?: string | number;

  @IsOptional()
  @IsString()
  @MaxLength(64)
  gateway?: string;

  @IsOptional()
  @IsString()
  transactionDate?: string;

  @IsOptional()
  @IsString()
  @MaxLength(64)
  accountNumber?: string;

  @IsOptional()
  @IsString()
  @MaxLength(100)
  code?: string | null;

  @IsString()
  @MaxLength(500)
  content: string;

  @IsString()
  @MaxLength(10)
  transferType: 'in' | 'out' | 'IN' | 'OUT';

  @Type(() => Number)
  @IsNumber()
  @Min(1)
  transferAmount: number;

  @IsOptional()
  @IsString()
  @MaxLength(120)
  referenceCode?: string;

  @IsOptional()
  @IsString()
  @MaxLength(500)
  description?: string;
}

export class SimulateBankTransferDto {
  @IsString()
  @MaxLength(36)
  payoutId: string;

  @IsOptional()
  @Type(() => Number)
  @IsNumber()
  @Min(1)
  amountOverride?: number;
}
