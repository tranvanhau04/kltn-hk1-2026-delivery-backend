import { ExecutionContext, Injectable } from '@nestjs/common';
import { ThrottlerGuard } from '@nestjs/throttler';

/**
 * Production anti-spam / anti-brute-force rate limiter.
 * Bypasses throttling only during automated `NODE_ENV=test` runs unless
 * `THROTTLE_FORCE_ENABLE=true` is explicitly set (for dedicated 429 verification tests).
 */
@Injectable()
export class AppThrottlerGuard extends ThrottlerGuard {
  async canActivate(context: ExecutionContext): Promise<boolean> {
    if (process.env.NODE_ENV === 'test' && process.env.THROTTLE_FORCE_ENABLE !== 'true') {
      return true;
    }
    return super.canActivate(context);
  }
}
