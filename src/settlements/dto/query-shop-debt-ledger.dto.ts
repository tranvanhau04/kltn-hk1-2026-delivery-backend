import { Type } from 'class-transformer';
import { IsDateString, IsEnum, IsInt, IsOptional, Max, Min } from 'class-validator';
import { ShopDebtEntryType } from '../../entities/shop-debt-ledger.entity';

export class QueryShopDebtLedgerDto {
  @IsOptional()
  @Type(() => Number)
  @IsInt()
  @Min(1)
  page?: number = 1;

  @IsOptional()
  @Type(() => Number)
  @IsInt()
  @Min(1)
  @Max(100)
  limit?: number = 20;

  @IsOptional()
  @IsEnum(ShopDebtEntryType, {
    message: 'entryType phải thuộc DEBT_ACCRUED, DEBT_DEDUCTED, DEBT_REVERSED hoặc MANUAL_PAYMENT',
  })
  entryType?: ShopDebtEntryType;

  @IsOptional()
  @IsDateString({}, { message: 'startDate phải là chuỗi ngày ISO hợp lệ' })
  startDate?: string;

  @IsOptional()
  @IsDateString({}, { message: 'endDate phải là chuỗi ngày ISO hợp lệ' })
  endDate?: string;
}
