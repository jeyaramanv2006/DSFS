import { describe, expect, it } from 'vitest';
import { leadingZeroBits, solveChallenge } from '../../../shared/src/pow.js';
import { MetadataDatabase } from '../db/database.js';
import { buildApiServer } from '../server.js';
import { MemoryBlobStore } from '../storage/memory-blob-store.js';
import { ProofOfWork } from './proof-of-work.js';
import { RouteRateLimiter } from './rate-limit.js';

const key = Buffer.alloc(32, 7);

describe('ProofOfWork', () => {
  it('counts leading zero bits', () => {
    expect(leadingZeroBits(new Uint8Array([0, 0x10, 0xff]))).toBe(11);
    expect(leadingZeroBits(new Uint8Array([0x80]))).toBe(0);
    expect(leadingZeroBits(new Uint8Array([0, 0]))).toBe(16);
  });

  it('accepts a valid solution exactly once', async () => {
    const pow = new ProofOfWork(key, { difficulty: 8, challengeTtlMs: 60_000 });
    const { challenge, difficulty } = pow.issue();
    const nonce = await solveChallenge(challenge, difficulty);
    expect(pow.redeem({ challenge, nonce })).toBe(true);
    expect(pow.redeem({ challenge, nonce })).toBe(false);
  });

  it('rejects forged, expired and unsolved challenges', async () => {
    const pow = new ProofOfWork(key, { difficulty: 8, challengeTtlMs: 60_000 });
    const other = new ProofOfWork(Buffer.alloc(32, 9), { difficulty: 8, challengeTtlMs: 60_000 });

    const forged = other.issue();
    expect(pow.redeem({ challenge: forged.challenge, nonce: await solveChallenge(forged.challenge, 8) })).toBe(false);

    const issuedAt = Date.now();
    const expiring = pow.issue(issuedAt);
    const nonce = await solveChallenge(expiring.challenge, 8);
    expect(pow.redeem({ challenge: expiring.challenge, nonce }, issuedAt + 60_001)).toBe(false);

    const unsolved = pow.issue();
    let wrong = 0;
    while (leadingZeroBits(new Uint8Array(await crypto.subtle.digest('SHA-256', new TextEncoder().encode(`${unsolved.challenge}:${wrong}`)))) >= 8) wrong += 1;
    expect(pow.redeem({ challenge: unsolved.challenge, nonce: String(wrong) })).toBe(false);
    expect(pow.redeem(undefined)).toBe(false);
  });

  it('is required by POST /api/transfers when configured', async () => {
    const database = new MetadataDatabase();
    const app = buildApiServer(database, new MemoryBlobStore(), {
      rateLimiter: new RouteRateLimiter({}),
      proofOfWork: new ProofOfWork(key, { difficulty: 8, challengeTtlMs: 60_000 }),
    });
    const payload = { authToken: 'ab'.repeat(32), totalSizeBytes: 100, chunkCount: 1, chunkSizeBytes: 1024, ttlSeconds: 600 };

    const missing = await app.inject({ method: 'POST', url: '/api/transfers', payload });
    expect(missing.statusCode).toBe(403);
    expect(missing.json()).toEqual({ error: 'PROOF_OF_WORK_REQUIRED' });

    const { challenge, difficulty } = (await app.inject({ method: 'GET', url: '/api/challenge' })).json();
    expect(difficulty).toBe(8);
    const pow = { challenge, nonce: await solveChallenge(challenge, difficulty) };
    expect((await app.inject({ method: 'POST', url: '/api/transfers', payload: { ...payload, pow } })).statusCode).toBe(201);
    await app.close();
    database.close();
  });
});
