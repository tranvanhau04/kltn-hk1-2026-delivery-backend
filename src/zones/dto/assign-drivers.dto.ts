import { IsArray, IsString, ArrayNotEmpty, ArrayMaxSize } from 'class-validator';

export class AssignDriversDto {
  @IsArray({ message: 'driverIds phải là mảng.' })
  @ArrayNotEmpty({ message: 'Danh sách tài xế không được rỗng.' })
  @ArrayMaxSize(200, { message: 'Tối đa 200 tài xế mỗi lần gán khu vực.' })
  @IsString({ each: true, message: 'Mỗi driverId phải là chuỗi.' })
  driverIds: string[];
}
