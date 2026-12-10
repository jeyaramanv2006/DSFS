import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import type { FastifyInstance } from 'fastify';
import {
  createChunkAad,
  decryptChunk,
  deriveKeys,
  encryptChunk,
  generateSecret,
} from '../../../shared/src/index.js';
import { DEFAULT_LIMITS } from '../config.js';
import { MetadataDatabase } from '../db/database.js';
import { RouteRateLimiter } from '../hardening/rate-limit.js';
import { buildApiServer } from '../server.js';
import { chunkKey } from '../storage/blob-store.js';
import { MemoryBlobStore } from '../storage/memory-blob-store.js';
import { CHUNK_OVERHEAD_BYTES } from './transfers.js';

const PLAIN_CHUNK = 1000;
const CHUNK_SIZE = PLAIN_CHUNK + CHUNK_OVERHEAD_BYTES;

function hex(bytes: Uint8Array): string {
  return Buffer.from(bytes).toString('hex');
}

let database: MetadataDatabase;
let blobs: MemoryBlobStore;
let app: FastifyInstance;

beforeEach(() => {
  database = new MetadataDatabase();
  blobs = new MemoryBlobStore();
  app = buildApiServer(database, blobs, {
    rateLimiter: new RouteRateLimiter({}),
  });
});

afterEach(async () => {
  await app.close();
  database.close();
});

/** Encrypts and uploads `plaintext` the way the browser does. */
async function upload(plaintext: Uint8Array, options: { maxDownloads?: number; ttlSeconds?: number } = {}) {
  const secret = generateSecret();
  const { encKey, authToken } = await deriveKeys(secret);
  const chunkCount = Math.max(1, Math.ceil(plaintext.length / PLAIN_CHUNK));
  const totalSizeBytes = plaintext.length + chunkCount * CHUNK_OVERHEAD_BYTES;
  const init = await app.inject({
    method: 'POST',
    url: '/api/transfers',
    payload: {
      authToken: hex(authToken),
      totalSizeBytes,
      chunkCount,
      chunkSizeBytes: CHUNK_SIZE,
      ttlSeconds: options.ttlSeconds ?? 600,
      maxDownloads: options.maxDownloads ?? 1,
      encryptedFileName: 'opaque',
    },
  });
  expect(init.statusCode).toBe(201);
  const { fileId, uploadToken, uploadUrls } = init.json();
  const ciphertexts: Uint8Array[] = [];
  for (let index = 0; index < chunkCount; index += 1) {
    const chunk = plaintext.slice(index * PLAIN_CHUNK, (index + 1) * PLAIN_CHUNK);
    ciphertexts.push(await encryptChunk(encKey, chunk, createChunkAad(fileId, index, chunkCount)));
  }
  return { secret, encKey, authToken: hex(authToken), fileId, uploadToken, uploadUrls, ciphertexts, chunkCount };
}

function putAll(fileId: string, ciphertexts: Uint8Array[]) {
  ciphertexts.forEach((bytes, index) => blobs.putObject(chunkKey(fileId, index), bytes));
}

function finalize(fileId: string, uploadToken: string) {
  return app.inject({
    method: 'POST',
    url: `/api/transfers/${fileId}/finalize`,
    headers: { authorization: `Bearer ${uploadToken}` },
  });
}

function access(authToken: string) {
  return app.inject({
    method: 'POST',
    url: '/api/transfers/access',
    headers: { authorization: `Bearer ${authToken}` },
  });
}

describe('upload', () => {
  it('issues one presigned PUT per chunk bound to the exact ciphertext size', async () => {
    const transfer = await upload(new Uint8Array(2500));
    expect(transfer.uploadUrls).toHaveLength(3);
    expect(blobs.presignedPuts.map((put) => put.contentLength)).toEqual([CHUNK_SIZE, CHUNK_SIZE, 500 + CHUNK_OVERHEAD_BYTES]);
    expect(blobs.presignedPuts[0].expiresInSeconds).toBe(DEFAULT_LIMITS.uploadUrlTtlSeconds);
  });

  it('rejects inconsistent or oversized declarations', async () => {
    const base = { authToken: 'ab'.repeat(32), totalSizeBytes: 2056, chunkCount: 2, chunkSizeBytes: CHUNK_SIZE, ttlSeconds: 600 };
    const cases = [
      { ...base, chunkCount: 3 },
      { ...base, totalSizeBytes: DEFAULT_LIMITS.maxFileSizeBytes + 1, chunkCount: Math.ceil((DEFAULT_LIMITS.maxFileSizeBytes + 1) / CHUNK_SIZE) },
      { ...base, totalSizeBytes: CHUNK_SIZE + 10 }, // last chunk smaller than the AES-GCM overhead
      { ...base, ttlSeconds: 999 },
      { ...base, maxDownloads: 0 },
      { ...base, maxDownloads: DEFAULT_LIMITS.maxDownloadsLimit + 1 },
      { ...base, chunkSizeBytes: DEFAULT_LIMITS.maxChunkSizeBytes + 1, chunkCount: 1 },
    ];
    for (const payload of cases) {
      const response = await app.inject({ method: 'POST', url: '/api/transfers', payload });
      expect(response.statusCode, JSON.stringify(payload)).toBe(400);
    }
  });

  it('refuses to finalize until every chunk is stored with the expected size', async () => {
    const transfer = await upload(new Uint8Array(2500));
    blobs.putObject(chunkKey(transfer.fileId, 0), transfer.ciphertexts[0]);
    blobs.putObject(chunkKey(transfer.fileId, 1), new Uint8Array(5));

    const incomplete = await finalize(transfer.fileId, transfer.uploadToken);
    expect(incomplete.statusCode).toBe(409);
    expect(incomplete.json()).toEqual({ error: 'UPLOAD_INCOMPLETE', missingChunkIndices: [2], invalidChunkIndices: [1] });
    expect((await access(transfer.authToken)).statusCode).toBe(404);

    putAll(transfer.fileId, transfer.ciphertexts);
    const ready = await finalize(transfer.fileId, transfer.uploadToken);
    expect(ready.statusCode).toBe(200);
    expect(ready.json().status).toBe('READY');
  });

  it('requires the upload token to finalize', async () => {
    const transfer = await upload(new Uint8Array(10));
    putAll(transfer.fileId, transfer.ciphertexts);
    expect((await finalize(transfer.fileId, 'cd'.repeat(32))).statusCode).toBe(404);
    expect((await finalize(transfer.fileId, transfer.authToken)).statusCode).toBe(404);
  });

  it('rejects a second transfer with the same capability', async () => {
    const payload = { authToken: 'ab'.repeat(32), totalSizeBytes: 100, chunkCount: 1, chunkSizeBytes: CHUNK_SIZE, ttlSeconds: 600 };
    expect((await app.inject({ method: 'POST', url: '/api/transfers', payload })).statusCode).toBe(201);
    expect((await app.inject({ method: 'POST', url: '/api/transfers', payload })).statusCode).toBe(409);
  });

  it('rejects request bodies larger than the JSON limit', async () => {
    const response = await app.inject({
      method: 'POST',
      url: '/api/transfers',
      payload: { encryptedFileName: 'x'.repeat(100_000) },
    });
    expect(response.statusCode).toBe(413);
  });
});

describe('download', () => {
  it('round-trips a file through presigned URLs and decrypts it', async () => {
    const plaintext = new TextEncoder().encode('ephemeral '.repeat(300));
    const transfer = await upload(plaintext);
    putAll(transfer.fileId, transfer.ciphertexts);
    await finalize(transfer.fileId, transfer.uploadToken);

    const preview = await app.inject({
      method: 'POST',
      url: '/api/transfers/resolve',
      headers: { authorization: `Bearer ${transfer.authToken}` },
    });
    expect(preview.statusCode).toBe(200);
    expect(preview.json()).toMatchObject({ fileId: transfer.fileId, downloadCount: 0, maxDownloads: 1, encryptedFileName: 'opaque' });

    const granted = await access(transfer.authToken);
    expect(granted.statusCode).toBe(200);
    const body = granted.json();
    expect(body.downloadUrls).toHaveLength(transfer.chunkCount);
    const parts: Uint8Array[] = [];
    for (const { chunkIndex, url } of body.downloadUrls) {
      const ciphertext = blobs.getByUrl(url)!;
      parts.push(await decryptChunk(transfer.encKey, ciphertext, createChunkAad(body.fileId, chunkIndex, body.chunkCount)));
    }
    expect(Buffer.concat(parts)).toEqual(Buffer.from(plaintext));
  });

  it('counts a download when access is granted, so the limit cannot be bypassed', async () => {
    const transfer = await upload(new Uint8Array(10), { maxDownloads: 2 });
    putAll(transfer.fileId, transfer.ciphertexts);
    await finalize(transfer.fileId, transfer.uploadToken);

    expect((await access(transfer.authToken)).json().downloadCount).toBe(1);
    expect((await access(transfer.authToken)).json().downloadCount).toBe(2);
    const third = await access(transfer.authToken);
    expect(third.statusCode).toBe(410);
    expect(third.json()).toEqual({ error: 'TRANSFER_GONE' });
  });

  it('allows concurrent downloads up to the limit', async () => {
    const transfer = await upload(new Uint8Array(10), { maxDownloads: 3 });
    putAll(transfer.fileId, transfer.ciphertexts);
    await finalize(transfer.fileId, transfer.uploadToken);
    const results = await Promise.all([1, 2, 3, 4].map(() => access(transfer.authToken)));
    expect(results.map((result) => result.statusCode).sort()).toEqual([200, 200, 200, 410]);
  });

  it('returns 404 for unknown capabilities and 410 for expired transfers', async () => {
    expect((await access('ef'.repeat(32))).statusCode).toBe(404);
    expect((await access('not-a-token')).statusCode).toBe(404);

    const transfer = await upload(new Uint8Array(10));
    putAll(transfer.fileId, transfer.ciphertexts);
    await finalize(transfer.fileId, transfer.uploadToken);
    database.db.prepare('UPDATE transfers SET expires_at = ? WHERE file_id = ?')
      .run(new Date(Date.now() - 1000).toISOString(), transfer.fileId);
    expect((await access(transfer.authToken)).statusCode).toBe(410);
  });
});

describe('limits', () => {
  it('publishes the plaintext size limit, leaving room for encryption overhead', async () => {
    const response = await app.inject({ method: 'GET', url: '/api/limits' });
    expect(response.statusCode).toBe(200);
    const { maxFileSizeBytes } = response.json();
    const chunkCount = Math.ceil(maxFileSizeBytes / (4 * 1024 * 1024));
    expect(maxFileSizeBytes + chunkCount * CHUNK_OVERHEAD_BYTES).toBeLessThanOrEqual(DEFAULT_LIMITS.maxFileSizeBytes);
  });
});
