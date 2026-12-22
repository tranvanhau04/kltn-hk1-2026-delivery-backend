import { NestFactory } from '@nestjs/core';
import { ValidationPipe } from '@nestjs/common';
import { NestExpressApplication } from '@nestjs/platform-express';
import { json, urlencoded } from 'express';
import type { IncomingMessage } from 'http';
import * as path from 'path';
import * as fs from 'fs';
import helmet from 'helmet';
import compression from 'compression';
import { AppModule } from './app.module';
import { RedisIoAdapter } from './adapters/redis-io.adapter';

async function bootstrap() {
  const app = await NestFactory.create<NestExpressApplication>(AppModule);

  // Security: HTTP headers protection
  app.use(helmet());

  // Performance: Response payload compression
  app.use(compression());

  // Scalability: Horizontal WebSocket scaling via Redis adapter
  app.useWebSocketAdapter(new RedisIoAdapter(app));

  // Bound request payload size to 2MB to prevent memory exhaustion / DoS while supporting VRP polylines;
  // capture rawBody buffer for exact HMAC-SHA256 webhook signature verification (SePay).
  app.use(
    json({
      limit: '2mb',
      verify: (req: IncomingMessage & { rawBody?: Buffer }, _res, buf) => {
        req.rawBody = buf;
      },
    }),
  );
  app.use(urlencoded({ extended: true, limit: '2mb' }));

  // Ensure upload directory exists
  const uploadDir = path.join(process.cwd(), 'uploads', 'pod');
  if (!fs.existsSync(uploadDir)) {
    fs.mkdirSync(uploadDir, { recursive: true });
  }

  // Serve static files from uploads directory
  app.useStaticAssets(path.join(process.cwd(), 'uploads'), {
    prefix: '/uploads/',
  });

  // Enable CORS for web dashboard and mobile app (supports '*' or comma-separated domains via CORS_ORIGIN)
  const rawCorsOrigin = process.env.CORS_ORIGIN?.trim();
  let corsOrigin: string | string[] = '*';
  if (rawCorsOrigin && rawCorsOrigin !== '*') {
    const origins = rawCorsOrigin
      .split(',')
      .map((origin) => origin.trim())
      .filter(Boolean);
    if (origins.length === 1) {
      corsOrigin = origins[0];
    } else if (origins.length > 1) {
      corsOrigin = origins;
    }
  }
  app.enableCors({
    origin: corsOrigin,
    ...(corsOrigin !== '*' ? { credentials: true } : {}),
  });

  // Global API prefix
  app.setGlobalPrefix('api');

  // Global validation pipe — enforces class-validator DTOs across all endpoints
  app.useGlobalPipes(
    new ValidationPipe({
      whitelist: true,
      forbidNonWhitelisted: true,
      transform: true,
      transformOptions: { enableImplicitConversion: true },
    }),
  );

  const port = parseInt(process.env.PORT || '3001', 10);
  await app.listen(port);
  console.log(`🚀 Backend running on port ${port} (/api)`);
}
bootstrap().catch(console.error);
