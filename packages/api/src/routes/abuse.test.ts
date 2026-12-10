import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import type { FastifyInstance } from 'fastify';
import { MetadataDatabase } from '../db/database.js';
import { RouteRateLimiter } from '../hardening/rate-limit.js';
import { buildApiServer } from '../server.js';
import { chunkKey } from '../storage/blob-store.js';
import { MemoryBlobStore } from '../storage/memory-blob-store.js';

const ADMIN_TOKEN = 'admin-'.padEnd(40, 'x');
const AUTH_TOKEN = 'ab'.repeat(32);

let database: MetadataDatabase;
let blobs: MemoryBlobStore;
let app: FastifyInstance;
let fileId: string;

beforeEach(() => {
  database = new MetadataDatabase();
  blobs = new MemoryBlobStore();
  app = buildApiServer(database, blobs, { rateLimiter: new RouteRateLimiter({}), adminToken: ADMIN_TOKEN });
  fileId = database.createTransfer({
    authToken: AUTH_TOKEN,
    totalSizeBytes: 100,
    chunkCount: 1,
    chunkSizeBytes: 100,
    encryptedFileName: null,
    ttlSeconds: 600,
    maxDownloads: 1,
  }).fileId;
  database.markReady(fileId);
  blobs.putObject(chunkKey(fileId, 0), new Uint8Array(100));
});

afterEach(async () => {
  await app.close();
  database.close();
});

const report = (token: string, body: object) => app.inject({
  method: 'POST',
  url: '/api/reports',
  headers: { authorization: `Bearer ${token}` },
  payload: body,
});

describe('abuse reports', () => {
  it('accepts reports only from link holders', async () => {
    expect((await report(AUTH_TOKEN, { category: 'malware', details: 'drops a trojan' })).statusCode).toBe(202);
    expect((await report('cd'.repeat(32), { category: 'malware' })).statusCode).toBe(404);
    expect((await report(AUTH_TOKEN, { category: 'spam' })).statusCode).toBe(400);
    expect((await report(AUTH_TOKEN, { category: 'other', details: 'x'.repeat(2001) })).statusCode).toBe(400);
  });

  it('lets the operator list reports and take a transfer down', async () => {
    await report(AUTH_TOKEN, { category: 'illegal', details: 'reported' });
    const admin = { authorization: `Bearer ${ADMIN_TOKEN}` };

    const listed = await app.inject({ method: 'GET', url: '/api/admin/reports', headers: admin });
    expect(listed.statusCode).toBe(200);
    expect(listed.json().transfers).toEqual([expect.objectContaining({
      fileId,
      reports: [expect.objectContaining({ category: 'illegal', details: 'reported' })],
    })]);

    const removed = await app.inject({ method: 'DELETE', url: `/api/admin/transfers/${fileId}`, headers: admin });
    expect(removed.statusCode).toBe(200);
    expect(database.getTransfer(fileId)).toBeUndefined();
    expect(blobs.objects.size).toBe(0);
    expect((await app.inject({ method: 'GET', url: '/api/admin/reports', headers: admin })).json().transfers).toEqual([]);
  });

  it('makes a takedown effective even if object deletion fails', async () => {
    blobs.failDeletes = true;
    const removed = await app.inject({
      method: 'DELETE',
      url: `/api/admin/transfers/${fileId}`,
      headers: { authorization: `Bearer ${ADMIN_TOKEN}` },
    });
    expect(removed.statusCode).toBe(202);
    const access = await app.inject({
      method: 'POST',
      url: '/api/transfers/access',
      headers: { authorization: `Bearer ${AUTH_TOKEN}` },
    });
    expect(access.statusCode).toBe(404);
  });

  it('hides admin routes without the admin token', async () => {
    expect((await app.inject({ method: 'GET', url: '/api/admin/reports' })).statusCode).toBe(404);
    expect((await app.inject({
      method: 'GET',
      url: '/api/admin/reports',
      headers: { authorization: 'Bearer wrong' },
    })).statusCode).toBe(404);

    const noAdmin = buildApiServer(database, blobs, { rateLimiter: new RouteRateLimiter({}) });
    expect((await noAdmin.inject({
      method: 'GET',
      url: '/api/admin/reports',
      headers: { authorization: `Bearer ${ADMIN_TOKEN}` },
    })).statusCode).toBe(404);
    await noAdmin.close();
  });
});
