import { IoAdapter } from '@nestjs/platform-socket.io';
import { Server, ServerOptions } from 'socket.io';
import { createAdapter } from '@socket.io/redis-adapter';
import Redis from 'ioredis';
import { INestApplicationContext, Logger } from '@nestjs/common';

export class RedisIoAdapter extends IoAdapter {
  private readonly redisLogger = new Logger(RedisIoAdapter.name);
  private adapterConstructor: ReturnType<typeof createAdapter> | null = null;
  private redisReady = false;

  constructor(app: INestApplicationContext) {
    super(app);
    const redisUrl = process.env.REDIS_URL?.trim();
    const host = process.env.REDIS_HOST?.trim() || 'localhost';
    const port = parseInt(process.env.REDIS_PORT || '6379', 10);
    const password = process.env.REDIS_PASSWORD?.trim() || undefined;
    const username = process.env.REDIS_USERNAME?.trim() || undefined;

    const commonOpts = {
      lazyConnect: false,
      connectTimeout: 2500,
      maxRetriesPerRequest: 2,
      retryStrategy: (times: number) => (times > 5 ? null : Math.min(times * 300, 1500)),
    };

    try {
      let pubClient: Redis;
      let targetDesc: string;

      if (redisUrl && !process.env.REDIS_HOST?.trim()) {
        const parsed = new URL(redisUrl);
        if (!parsed.password && password) {
          parsed.password = password;
        }
        if (!parsed.username && username) {
          parsed.username = username;
        }
        pubClient = new Redis(parsed.toString(), commonOpts);
        targetDesc = `${parsed.hostname}:${parsed.port || '6379'}`;
      } else {
        pubClient = new Redis({
          host,
          port,
          ...(username ? { username } : {}),
          ...(password ? { password } : {}),
          ...commonOpts,
        });
        targetDesc = `${host}:${port}`;
      }
      const subClient = pubClient.duplicate();

      pubClient.on('connect', () => {
        this.redisReady = true;
        this.redisLogger.log(`Redis PubClient connected to ${targetDesc}`);
      });
      subClient.on('connect', () => {
        this.redisLogger.log(`Redis SubClient connected to ${targetDesc}`);
      });
      pubClient.on('error', (err) => {
        this.redisLogger.warn(`Redis PubClient error (non-fatal): ${err.message}`);
      });
      subClient.on('error', (err) => {
        this.redisLogger.warn(`Redis SubClient error (non-fatal): ${err.message}`);
      });

      this.adapterConstructor = createAdapter(pubClient, subClient);
    } catch (err: unknown) {
      const msg = err instanceof Error ? err.message : String(err);
      this.redisLogger.warn(
        `RedisIoAdapter initialization failed (${msg}) — falling back to default in-memory Socket.IO adapter`,
      );
      this.adapterConstructor = null;
    }
  }

  async connectToRedis(): Promise<void> {
    // Connected automatically via ioredis
  }

  createIOServer(port: number, options?: ServerOptions): unknown {
    const server = super.createIOServer(port, options) as unknown as Server;
    if (this.adapterConstructor && this.redisReady) {
      server.adapter(this.adapterConstructor);
    } else if (this.adapterConstructor) {
      // Attach Redis adapter optimistically; errors are handled non-fatally above
      try {
        server.adapter(this.adapterConstructor);
      } catch {
        this.redisLogger.warn('Fallback to default in-memory Socket.IO adapter');
      }
    }
    return server;
  }
}
