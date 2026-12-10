import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { MetadataDatabase } from '../db/database.js';
import { chunkKey } from '../storage/blob-store.js';
import { MemoryBlobStore } from '../storage/memory-blob-store.js';
import { ExpirationSweeper } from './cleanup.js';

const HOUR = 3_600_000;
let database: MetadataDatabase;
let blobs: MemoryBlobStore;
let sweeper: ExpirationSweeper;
let tokenSeed = 0;

beforeEach(() => {
  database = new MetadataDatabase();
  blobs = new MemoryBlobStore();
  sweeper = new ExpirationSweeper(database, blobs, { downloadGraceMs: HOUR, staleUploadMs: 2 * HOUR });
});

afterEach(() => database.close());

function createTransfer(now: Date, options: { ready?: boolean; maxDownloads?: number; ttlSeconds?: number } = {}) {
  tokenSeed += 1;
  const authToken = tokenSeed.toString(16).padStart(64, '0');
  const { fileId } = database.createTransfer({
    authToken,
    totalSizeBytes: 100,
    chunkCount: 1,
    chunkSizeBytes: 100,
    encryptedFileName: null,
    ttlSeconds: options.ttlSeconds ?? 3600,
    maxDownloads: options.maxDownloads ?? 1,
  }, now);
  blobs.putObject(chunkKey(fileId, 0), new Uint8Array(100));
  if (options.ready !== false) database.markReady(fileId);
  return fileId;
}

describe('ExpirationSweeper', () => {
  it('hard-deletes expired transfers and their objects', async () => {
    const start = new Date('2026-01-01T00:00:00Z');
    const fileId = createTransfer(start, { ttlSeconds: 600 });
    expect((await sweeper.sweep(new Date(start.getTime() + 300_000))).deleted).toBe(0);

    expect(await sweeper.sweep(new Date(start.getTime() + 601_000))).toEqual({ deleted: 1, failed: 0 });
    expect(database.getTransfer(fileId)).toBeUndefined();
    expect(blobs.objects.size).toBe(0);
  });

  it('keeps a consumed transfer until the last download URLs have expired', async () => {
    const start = new Date('2026-01-01T00:00:00Z');
    const fileId = createTransfer(start);
    const authHash = database.getTransfer(fileId)!.capability_hash;
    expect(database.grantDownload(authHash, start).result).toBe('GRANTED');
    expect(database.getTransfer(fileId)!.status).toBe('CONSUMED');

    expect((await sweeper.sweep(new Date(start.getTime() + HOUR / 2))).deleted).toBe(0);
    expect((await sweeper.sweep(new Date(start.getTime() + HOUR))).deleted).toBe(1);
    expect(database.getTransfer(fileId)).toBeUndefined();
  });

  it('removes abandoned uploads after the stale window', async () => {
    const start = new Date('2026-01-01T00:00:00Z');
    const fileId = createTransfer(start, { ready: false, ttlSeconds: 172800 });
    expect((await sweeper.sweep(new Date(start.getTime() + HOUR))).deleted).toBe(0);
    expect((await sweeper.sweep(new Date(start.getTime() + 2 * HOUR))).deleted).toBe(1);
    expect(database.getTransfer(fileId)).toBeUndefined();
  });

  it('retries deletions that failed in object storage', async () => {
    const start = new Date('2026-01-01T00:00:00Z');
    const fileId = createTransfer(start, { ttlSeconds: 600 });
    blobs.failDeletes = true;
    const later = new Date(start.getTime() + HOUR);
    expect(await sweeper.sweep(later)).toEqual({ deleted: 0, failed: 1 });
    expect(database.getTransfer(fileId)!.status).toBe('DELETING');

    blobs.failDeletes = false;
    expect(await sweeper.sweep(later)).toEqual({ deleted: 1, failed: 0 });
    expect(database.getTransfer(fileId)).toBeUndefined();
  });
});
