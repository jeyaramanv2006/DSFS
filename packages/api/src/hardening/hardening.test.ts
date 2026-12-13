import { describe, expect, it } from 'vitest';
import { MetadataDatabase } from '../db/database.js';
import { buildApiServer } from '../server.js';
import { MemoryBlobStore } from '../storage/memory-blob-store.js';
import { anonymizeUrl, createLoggerOptions, REDACTED_LOG_PATHS } from './logging.js';
import { UsageGuard } from './usage.js';
import { parseTrustProxy } from '../server.js';
import { RouteRateLimiter } from './rate-limit.js';

describe('API hardening controls', () => {
  it('enforces route-specific limits with a retry-after response', async () => {
    const database = new MetadataDatabase();
    const app = buildApiServer(database, new MemoryBlobStore(), {
      logger: false,
      rateLimiter: new RouteRateLimiter({ init: { max: 1, windowMs: 60_000 } }),
    });
    const payload = { authToken: 'ab'.repeat(32), totalSizeBytes: 100, chunkCount: 1, chunkSizeBytes: 1024, ttlSeconds: 600 };
    expect((await app.inject({ method: 'POST', url: '/api/transfers', payload })).statusCode).toBe(201);
    const limited = await app.inject({ method: 'POST', url: '/api/transfers', payload });
    expect(limited.statusCode).toBe(429);
    expect(limited.headers['retry-after']).toBeDefined();
    expect(limited.json()).toEqual({ error: 'RATE_LIMITED' });
    await app.close();
    database.close();
  });

  it('redacts credentials and keeps IPs and transfer ids out of request logs', () => {
    const options = createLoggerOptions();
    expect(options.redact.remove).toBe(true);
    expect(REDACTED_LOG_PATHS).toEqual(expect.arrayContaining([
      'req.headers.authorization',
      'req.body.authToken',
      'res.body.uploadToken',
    ]));
    const logged = options.serializers.req({ method: 'POST', url: `/api/transfers/${'a1'.repeat(16)}/finalize?x=1` });
    expect(logged).toEqual({ method: 'POST', url: '/api/transfers/:id/finalize' });
    expect(anonymizeUrl('/api/health')).toBe('/api/health');
  });

  it('prunes expired rate limiter entries and prevents unbounded memory growth', () => {
    const limiter = new RouteRateLimiter({ init: { max: 5, windowMs: 1_000 } }, 500);
    const now = 100_000;

    limiter.check('init', '192.168.1.1', now);
    limiter.check('init', '192.168.1.2', now);
    expect(limiter.size).toBe(2);

    // After 1001ms, window has expired
    const pruned = limiter.prune(now + 1_001);
    expect(pruned).toBe(2);
    expect(limiter.size).toBe(0);

    // Automatic pruning during check()
    limiter.check('init', '192.168.1.3', now);
    expect(limiter.size).toBe(1);
    limiter.check('init', '192.168.1.4', now + 2_000); // Triggers auto-prune
    expect(limiter.size).toBe(1); // 1.3 pruned, only 1.4 present
  });

  it('rejects transfer initialization with non-positive maxDownloads', async () => {
    const database = new MetadataDatabase();
    const app = buildApiServer(database, new MemoryBlobStore(), { logger: false });

    const zeroDownloadsPayload = {
      authToken: 'ab'.repeat(32),
      totalSizeBytes: 100,
      chunkCount: 1,
      chunkSizeBytes: 1024,
      ttlSeconds: 600,
      maxDownloads: 0,
    };
    const zeroRes = await app.inject({ method: 'POST', url: '/api/transfers', payload: zeroDownloadsPayload });
    expect(zeroRes.statusCode).toBe(400);
    expect(zeroRes.json()).toEqual({ error: 'VALIDATION_ERROR' });

    const negativePayload = { ...zeroDownloadsPayload, maxDownloads: -5 };
    const negRes = await app.inject({ method: 'POST', url: '/api/transfers', payload: negativePayload });
    expect(negRes.statusCode).toBe(400);
    expect(negRes.json()).toEqual({ error: 'VALIDATION_ERROR' });

    await app.close();
    database.close();
  });

  const initPayload = (seed: string, totalSizeBytes: number) => ({
    authToken: seed.repeat(32),
    totalSizeBytes,
    chunkCount: Math.ceil(totalSizeBytes / 1_000_000),
    chunkSizeBytes: 1_000_000,
    ttlSeconds: 600,
  });

  it('enforces the global storage cap', async () => {
    const database = new MetadataDatabase();
    const usage = new UsageGuard(database, { maxTotalStorageBytes: 3_000_000, dailyUploadBytesPerClient: 1e12 });
    const app = buildApiServer(database, new MemoryBlobStore(), { usage, rateLimiter: new RouteRateLimiter({}) });
    expect((await app.inject({ method: 'POST', url: '/api/transfers', payload: initPayload('a1', 2_000_000) })).statusCode).toBe(201);
    const full = await app.inject({ method: 'POST', url: '/api/transfers', payload: initPayload('b2', 2_000_000) });
    expect(full.statusCode).toBe(503);
    expect(full.json()).toEqual({ error: 'STORAGE_FULL' });
    await app.close();
    database.close();
  });

  it('enforces a per-client daily quota keyed by a hashed client IP', async () => {
    const database = new MetadataDatabase();
    const usage = new UsageGuard(database, { maxTotalStorageBytes: 1e12, dailyUploadBytesPerClient: 3_000_000 });
    const app = buildApiServer(database, new MemoryBlobStore(), { usage, rateLimiter: new RouteRateLimiter({}), trustProxy: true });
    const send = (seed: string, ip: string) => app.inject({
      method: 'POST',
      url: '/api/transfers',
      payload: initPayload(seed, 2_000_000),
      headers: { 'x-forwarded-for': ip },
    });
    expect((await send('a1', '203.0.113.7')).statusCode).toBe(201);
    const exceeded = await send('b2', '203.0.113.7');
    expect(exceeded.statusCode).toBe(429);
    expect(exceeded.json()).toEqual({ error: 'QUOTA_EXCEEDED' });
    expect((await send('c3', '198.51.100.9')).statusCode).toBe(201);

    const stored = database.db.prepare('SELECT client_hash FROM upload_quota').pluck().all() as string[];
    expect(stored).toHaveLength(2);
    expect(stored.join()).not.toContain('203.0.113.7');
    await app.close();
    database.close();
  });

  it('parses TRUST_PROXY values', () => {
    expect(parseTrustProxy(undefined)).toBe(false);
    expect(parseTrustProxy('true')).toBe(true);
    expect(parseTrustProxy('10.0.0.0/8')).toBe('10.0.0.0/8');
  });
});
