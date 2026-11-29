import { IoAdapter } from '@nestjs/platform-socket.io';
import { Server, ServerOptions } from 'socket.io';
import { createAdapter } from '@socket.io/redis-adapter';
import Redis from 'ioredis';
import { INestApplicationContext, Logger } from '@nestjs/common';

export class RedisIoAdapter extends IoAdapter {
  private readonly redisLogger = new Logger(RedisIoAdapter.name);
  private adapterConstructor: ReturnType<typeof createAdapter>;

  constructor(app: INestApplicationContext) {
    super(app);
    const redisUrl = process.env.REDIS_URL?.trim();
    const host = process.env.REDIS_HOST?.trim() || 'localhost';
    const port = parseInt(process.env.REDIS_PORT || '6379', 10);
    const password = process.env.REDIS_PASSWORD?.trim() || undefined;
    const username = process.env.REDIS_USERNAME?.trim() || undefined;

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
      pubClient = new Redis(parsed.toString(), { lazyConnect: false });
      targetDesc = `${parsed.hostname}:${parsed.port || '6379'}`;
    } else {
      pubClient = new Redis({
        host,
        port,
        ...(username ? { username } : {}),
        ...(password ? { password } : {}),
        lazyConnect: false,
      });
      targetDesc = `${host}:${port}`;
    }
    const subClient = pubClient.duplicate();

    pubClient.on('connect', () => {
      this.redisLogger.log(`Redis PubClient connected to ${targetDesc}`);
    });
    subClient.on('connect', () => {
      this.redisLogger.log(`Redis SubClient connected to ${targetDesc}`);
    });
    pubClient.on('error', (err) => {
      this.redisLogger.error(`Redis PubClient error: ${err.message}`);
    });
    subClient.on('error', (err) => {
      this.redisLogger.error(`Redis SubClient error: ${err.message}`);
    });

    this.adapterConstructor = createAdapter(pubClient, subClient);
  }

  async connectToRedis(): Promise<void> {
    // Connected automatically via ioredis
  }

  createIOServer(port: number, options?: ServerOptions): unknown {
    const server = super.createIOServer(port, options) as unknown as Server;
    server.adapter(this.adapterConstructor);
    return server;
  }
}
