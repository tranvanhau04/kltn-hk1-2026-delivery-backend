import { Controller, Get, HttpCode, HttpStatus, Post } from '@nestjs/common';
import { Roles } from '../auth/decorators/roles.decorator';
import { UserRole } from '../entities/user.entity';
import { EtaService } from './eta.service';

@Controller('eta')
@Roles(UserRole.ADMIN, UserRole.DISPATCHER)
export class EtaController {
  constructor(private readonly etaService: EtaService) {}

  /**
   * GET /api/eta/metrics
   * Returns active ETA model version, MAE/RMSE/MAPE vs baseline, and real-data sufficiency status.
   */
  @Get('metrics')
  getMetrics() {
    return this.etaService.getMetrics();
  }

  /**
   * POST /api/eta/train
   * ADMIN only — trains Ridge & Recency-Weighted Regression models from historical delivered stops.
   * Enforces minimum sample guard (30 samples); falls back to baseline if insufficient data.
   */
  @Post('train')
  @HttpCode(HttpStatus.OK)
  @Roles(UserRole.ADMIN)
  train() {
    return this.etaService.trainFromHistory();
  }
}
