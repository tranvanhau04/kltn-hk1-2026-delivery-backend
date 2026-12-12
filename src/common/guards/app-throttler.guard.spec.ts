import { ExecutionContext } from '@nestjs/common';
import { Reflector } from '@nestjs/core';
import { Test } from '@nestjs/testing';
import { ThrottlerException, ThrottlerModule } from '@nestjs/throttler';
import { AppThrottlerGuard } from './app-throttler.guard';

describe('AppThrottlerGuard (Anti-Spam Rate Limiter)', () => {
  const originalEnv = process.env;

  beforeEach(() => {
    process.env = { ...originalEnv };
  });

  afterAll(() => {
    process.env = originalEnv;
  });

  function createMockHttpContext(ip = '127.0.0.1'): ExecutionContext {
    const req = {
      ip,
      headers: {},
      method: 'GET',
      url: '/api/tracking/public/TEST-01',
    };
    const res = {
      header: jest.fn(),
      setHeader: jest.fn(),
    };
    return {
      getType: () => 'http',
      getHandler: () => function mockHandler() {},
      getClass: () => class MockController {},
      switchToHttp: () => ({
        getRequest: () => req,
        getResponse: () => res,
        getNext: () => jest.fn(),
      }),
    } as unknown as ExecutionContext;
  }

  it('bypasses throttling in NODE_ENV=test by default to keep E2E suites deterministic', async () => {
    process.env.NODE_ENV = 'test';
    delete process.env.THROTTLE_FORCE_ENABLE;

    const moduleRef = await Test.createTestingModule({
      imports: [ThrottlerModule.forRoot([{ ttl: 60000, limit: 2 }])],
      providers: [AppThrottlerGuard, Reflector],
    }).compile();
    await moduleRef.init();

    const guard = moduleRef.get(AppThrottlerGuard);
    const ctx = createMockHttpContext('10.0.0.1');

    for (let i = 0; i < 5; i++) {
      await expect(guard.canActivate(ctx)).resolves.toBe(true);
    }
    await moduleRef.close();
  });

  it('enforces 429 Too Many Requests (ThrottlerException) once limit is exceeded when enabled', async () => {
    process.env.NODE_ENV = 'test';
    process.env.THROTTLE_FORCE_ENABLE = 'true';

    const moduleRef = await Test.createTestingModule({
      imports: [ThrottlerModule.forRoot([{ ttl: 60000, limit: 2 }])],
      providers: [AppThrottlerGuard, Reflector],
    }).compile();
    await moduleRef.init();

    const guard = moduleRef.get(AppThrottlerGuard);
    const ctx = createMockHttpContext('10.0.0.2');

    await expect(guard.canActivate(ctx)).resolves.toBe(true);
    await expect(guard.canActivate(ctx)).resolves.toBe(true);
    await expect(guard.canActivate(ctx)).rejects.toThrow(ThrottlerException);
    await moduleRef.close();
  });
});
