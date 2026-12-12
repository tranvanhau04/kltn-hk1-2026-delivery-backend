import {
  Body,
  Controller,
  Get,
  HttpCode,
  HttpStatus,
  Param,
  Patch,
  Post,
  Query,
  UploadedFile,
  UseInterceptors,
} from '@nestjs/common';
import { FileInterceptor } from '@nestjs/platform-express';
import { podMulterOptions } from '../stops/config/pod-multer.config';
import { Roles } from '../auth/decorators/roles.decorator';
import { CurrentUser } from '../auth/decorators/current-user.decorator';
import { UserRole } from '../entities/user.entity';
import type { JwtPayload } from '../auth/interfaces/jwt-payload.interface';
import { PickupsService } from './pickups.service';
import { QueryDriverPickupsDto } from './dto/query-pickups.dto';
import { FailPickupDto, HandoverHubDto, PickedUpDto } from './dto/driver-pickup-actions.dto';

@Controller('driver/pickups')
@Roles(UserRole.DRIVER)
export class DriverPickupsController {
  constructor(private readonly pickupsService: PickupsService) {}

  /**
   * GET /api/driver/pickups
   * List PickupTasks assigned to the authenticated driver.
   */
  @Get()
  findMyPickups(@CurrentUser() user: JwtPayload, @Query() query: QueryDriverPickupsDto) {
    return this.pickupsService.findDriverPickups(user.sub, query);
  }

  /**
   * GET /api/driver/pickups/:id
   * Get PickupTask detail for the authenticated driver.
   */
  @Get(':id')
  findMyPickupOne(@Param('id') id: string, @CurrentUser() user: JwtPayload) {
    return this.pickupsService.findDriverPickupOne(id, user.sub);
  }

  /**
   * PATCH /api/driver/pickups/:id/start
   * Driver starts heading to pickup address: ASSIGNED -> PICKING_UP.
   */
  @Patch(':id/start')
  startPickup(@Param('id') id: string, @CurrentUser() user: JwtPayload) {
    return this.pickupsService.driverStartPickup(id, user.sub);
  }

  /**
   * POST /api/driver/pickups/:id/picked-up
   * Driver confirms parcel collected from shop: PICKING_UP -> PICKED_UP.
   * Supports JSON or multipart/form-data with optional photo `file`.
   */
  @Post(':id/picked-up')
  @HttpCode(HttpStatus.OK)
  @UseInterceptors(FileInterceptor('file', podMulterOptions))
  confirmPickedUp(
    @Param('id') id: string,
    @Body() dto: PickedUpDto,
    @UploadedFile() file: Express.Multer.File | undefined,
    @CurrentUser() user: JwtPayload,
  ) {
    return this.pickupsService.driverConfirmPickedUp(id, user.sub, dto, file);
  }

  /**
   * POST /api/driver/pickups/:id/handover-hub
   * Driver hands over parcel to target Hub: PICKED_UP -> HANDOVER_PENDING (Order stays PICKED_UP).
   */
  @Post(':id/handover-hub')
  @HttpCode(HttpStatus.OK)
  handoverHub(
    @Param('id') id: string,
    @Body() dto: HandoverHubDto,
    @CurrentUser() user: JwtPayload,
  ) {
    return this.pickupsService.driverHandoverHub(id, user.sub, dto);
  }

  /**
   * POST /api/driver/pickups/:id/fail
   * Driver reports pickup failure: ASSIGNED/PICKING_UP -> FAILED (Order reverts to CONFIRMED).
   */
  @Post(':id/fail')
  @HttpCode(HttpStatus.OK)
  failPickup(@Param('id') id: string, @Body() dto: FailPickupDto, @CurrentUser() user: JwtPayload) {
    return this.pickupsService.driverFailPickup(id, user.sub, dto);
  }
}
