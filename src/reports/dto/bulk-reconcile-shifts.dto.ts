import { IsArray, IsUUID, ArrayNotEmpty, ArrayMaxSize } from 'class-validator';

export class BulkReconcileShiftsDto {
  @IsArray()
  @ArrayNotEmpty()
  @ArrayMaxSize(200)
  @IsUUID('4', { each: true })
  shiftIds: string[];
}
