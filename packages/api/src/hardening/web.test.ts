import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import type { FastifyInstance } from 'fastify';
import { MetadataDatabase } from '../db/database.js';
import { buildApiServer } from '../server.js';
import { MemoryBlobStore } from '../storage/memory-blob-store.js';

let webRoot: string;
let database: MetadataDatabase;
let app: FastifyInstance;

beforeAll(() => {
  webRoot = mkdtempSync(join(tmpdir(), 'voidshare-web-'));
  mkdirSync(join(webRoot, 'assets'));
  writeFileSync(join(webRoot, 'index.html'), '<!doctype html><title>app</title>');
  writeFileSync(join(webRoot, 'assets', 'index-abc.js'), 'console.log(1)');
  writeFileSync(join(webRoot, 'sw.js'), '// worker');
  database = new MetadataDatabase();
  app = buildApiServer(database, new MemoryBlobStore(), {
    webRoot,
    storageOrigins: ['https://bucket.example.test'],
  });
});

afterAll(async () => {
  await app.close();
  database.close();
  rmSync(webRoot, { recursive: true, force: true });
});

describe('web app serving', () => {
  it('serves index.html for app routes with strict security headers', async () => {
    for (const url of ['/', '/d', '/terms']) {
      const response = await app.inject({ method: 'GET', url });
      expect(response.statusCode).toBe(200);
      expect(response.body).toContain('<title>app</title>');
      expect(response.headers['cache-control']).toBe('no-cache');
      const csp = String(response.headers['content-security-policy']);
      expect(csp).toContain("script-src 'self'");
      expect(csp).toContain("connect-src 'self' https://bucket.example.test");
      expect(csp).toContain("frame-ancestors 'none'");
      expect(response.headers['referrer-policy']).toBe('no-referrer');
      expect(response.headers['x-content-type-options']).toBe('nosniff');
    }
  });

  it('caches fingerprinted assets but not the service worker', async () => {
    const asset = await app.inject({ method: 'GET', url: '/assets/index-abc.js' });
    expect(asset.statusCode).toBe(200);
    expect(asset.headers['cache-control']).toBe('public, max-age=31536000, immutable');
    const worker = await app.inject({ method: 'GET', url: '/sw.js' });
    expect(worker.statusCode).toBe(200);
    expect(worker.headers['cache-control']).toBe('no-cache');
  });

  it('keeps unknown API routes as JSON 404s with no caching', async () => {
    const response = await app.inject({ method: 'GET', url: '/api/nope' });
    expect(response.statusCode).toBe(404);
    expect(response.json()).toEqual({ error: 'NOT_FOUND' });
    const health = await app.inject({ method: 'GET', url: '/api/health' });
    expect(health.headers['cache-control']).toBe('no-store');
  });
});
