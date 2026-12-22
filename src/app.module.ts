import { Logger, Module } from '@nestjs/common';
import { ConfigModule, ConfigService } from '@nestjs/config';
import { APP_GUARD } from '@nestjs/core';
import { AppController } from './app.controller';
import { AppService } from './app.service';
import { DatabaseModule } from './database/database.module';
import { RegionsModule } from './regions/regions.module';
import { DepotsModule } from './depots/depots.module';
import { OrdersModule } from './orders/orders.module';
import { VrpModule } from './vrp/vrp.module';
import { RoutesModule } from './routes/routes.module';
import { TrackingModule } from './tracking/tracking.module';
import { ZonesModule } from './zones/zones.module';
import { DriversModule } from './drivers/drivers.module';
import { AuthModule } from './auth/auth.module';
import { UsersModule } from './users/users.module';
import { ShiftsModule } from './shifts/shifts.module';
import { StopsModule } from './stops/stops.module';
import { S3Module } from './s3/s3.module';
import { JwtAuthGuard } from './auth/guards/jwt-auth.guard';
import { RolesGuard } from './auth/guards/roles.guard';
import { ThrottlerModule } from '@nestjs/throttler';
import { AppThrottlerGuard } from './common/guards/app-throttler.guard';
import { CacheModule } from '@nestjs/cache-manager';
import { redisStore } from 'cache-manager-redis-yet';
import { ReportsModule } from './reports/reports.module';
import { AiAnalystModule } from './ai-analyst/ai-analyst.module';
import { CustomerAddressesModule } from './customer-addresses/customer-addresses.module';
import { PricingModule } from './pricing/pricing.module';
import { CustomerOrdersModule } from './customer-orders/customer-orders.module';
import { PublicTrackingModule } from './public-tracking/public-tracking.module';
import { PickupsModule } from './pickups/pickups.module';
import { HubModule } from './hub/hub.module';
import { SettlementsModule } from './settlements/settlements.module';
import { TransfersModule } from './transfers/transfers.module';
import { EtaModule } from './eta/eta.module';
import { PaymentsModule } from './payments/payments.module';

@Module({
  imports: [
    ConfigModule.forRoot({
      isGlobal: true,
    }),
    ThrottlerModule.forRoot([
      {
        ttl: 60000,
        limit: 120,
      },
    ]),
    CacheModule.registerAsync({
      isGlobal: true,
      imports: [ConfigModule],
      inject: [ConfigService],
      useFactory: async (configService: ConfigService) => {
        const logger = new Logger('CacheModule');
        const redisUrl = configService.get<string>('REDIS_URL')?.trim();
        const host = configService.get<string>('REDIS_HOST')?.trim() || 'localhost';
        const port = parseInt(configService.get<string>('REDIS_PORT') || '6379', 10);
        const password = configService.get<string>('REDIS_PASSWORD')?.trim() || undefined;
        const username = configService.get<string>('REDIS_USERNAME')?.trim() || undefined;

        const baseSocketOptions = {
          connectTimeout: 2500,
          reconnectStrategy: (retries: number) =>
            retries > 5 ? false : Math.min(retries * 300, 1500),
        };

        let storeOptions: Parameters<typeof redisStore>[0];
        if (redisUrl && !configService.get<string>('REDIS_HOST')?.trim()) {
          const parsed = new URL(redisUrl);
          if (!parsed.password && password) {
            parsed.password = password;
          }
          if (!parsed.username && username) {
            parsed.username = username;
          }
          storeOptions = {
            url: parsed.toString(),
            disableOfflineQueue: true,
            socket: baseSocketOptions,
            ttl: 60 * 1000,
          };
        } else {
          storeOptions = {
            socket: {
              host,
              port,
              ...baseSocketOptions,
            },
            disableOfflineQueue: true,
            ...(username ? { username } : {}),
            ...(password ? { password } : {}),
            ttl: 60 * 1000,
          };
        }

        try {
          const store = await redisStore(storeOptions);
          if (store?.client && typeof store.client.on === 'function') {
            store.client.on('error', (err: Error) => {
              const msg = err instanceof Error ? err.message : String(err);
              logger.warn(`[RedisCache] Redis client error (non-fatal): ${msg}`);
            });
          }
          return {
            store: () => store,
          };
        } catch (err: unknown) {
          const msg = err instanceof Error ? err.message : String(err);
          logger.warn(
            `[RedisCache] Không thể kết nối Redis (${msg}). Fallback sang in-memory cache.`,
          );
          return {
            ttl: 60 * 1000,
          };
        }
      },
    }),
    AuthModule,
    UsersModule,
    DatabaseModule,
    RegionsModule,
    DepotsModule,
    OrdersModule,
    VrpModule,
    RoutesModule,
    TrackingModule,
    ZonesModule,
    DriversModule,
    ShiftsModule,
    ReportsModule,
    AiAnalystModule,
    StopsModule,
    S3Module,
    CustomerAddressesModule,
    PricingModule,
    CustomerOrdersModule,
    PublicTrackingModule,
    PickupsModule,
    HubModule,
    SettlementsModule,
    TransfersModule,
    EtaModule,
    PaymentsModule,
  ],
  controllers: [AppController],
  providers: [
    AppService,
    {
      provide: APP_GUARD,
      useClass: AppThrottlerGuard,
    },
    {
      provide: APP_GUARD,
      useClass: JwtAuthGuard,
    },
    {
      provide: APP_GUARD,
      useClass: RolesGuard,
    },
  ],
})
export class AppModule {}
