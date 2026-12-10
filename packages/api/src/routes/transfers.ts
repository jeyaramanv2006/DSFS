import type { FastifyInstance, FastifyReply, FastifyRequest } from 'fastify';
import { timingSafeEqual } from 'node:crypto';
import type { TransferLimits } from '../config.js';
import type { MetadataDatabase, TransferRow } from '../db/database.js';
import { RouteRateLimiter, rateLimit } from '../hardening/rate-limit.js';
import type { ProofOfWork } from '../hardening/proof-of-work.js';
import { UsageGuard } from '../hardening/usage.js';
import { hashToken, isTokenHex } from '../services/tokens.js';
import { chunkKey, transferPrefix, type BlobStore } from '../storage/blob-store.js';

/** AES-GCM adds a 12-byte IV and a 16-byte tag to every chunk. */
export const CHUNK_OVERHEAD_BYTES = 28;
const MAX_ENCRYPTED_NAME_LENGTH = 2048;

interface InitBody {
  authToken: string;
  totalSizeBytes: number;
  chunkCount: number;
  chunkSizeBytes: number;
  encryptedFileName?: string | null;
  ttlSeconds: number;
  maxDownloads?: number;
  pow?: unknown;
}

interface FileIdParams {
  fileId: string;
}

function bearerToken(request: FastifyRequest): string | undefined {
  const value = request.headers.authorization;
  if (typeof value !== 'string' || !value.startsWith('Bearer ')) return undefined;
  const token = value.slice('Bearer '.length);
  return isTokenHex(token) ? token : undefined;
}

function hashesEqual(left: string, right: string): boolean {
  const leftBytes = Buffer.from(left, 'hex');
  const rightBytes = Buffer.from(right, 'hex');
  return leftBytes.length === rightBytes.length && timingSafeEqual(leftBytes, rightBytes);
}

function isPositiveInteger(value: unknown): value is number {
  return typeof value === 'number' && Number.isSafeInteger(value) && value > 0;
}

/** Ciphertext size of chunk `index`; every chunk is full except possibly the last. */
export function expectedChunkSize(transfer: Pick<TransferRow, 'total_size_bytes' | 'chunk_size_bytes' | 'chunk_count'>, index: number): number {
  if (index < transfer.chunk_count - 1) return transfer.chunk_size_bytes;
  return transfer.total_size_bytes - transfer.chunk_size_bytes * (transfer.chunk_count - 1);
}

function isValidInit(body: Partial<InitBody>, limits: TransferLimits): body is InitBody {
  const { totalSizeBytes, chunkSizeBytes, chunkCount } = body;
  if (
    !isTokenHex(body.authToken) ||
    !isPositiveInteger(totalSizeBytes) || totalSizeBytes > limits.maxFileSizeBytes ||
    !isPositiveInteger(chunkSizeBytes) || chunkSizeBytes <= CHUNK_OVERHEAD_BYTES ||
    chunkSizeBytes > limits.maxChunkSizeBytes ||
    !isPositiveInteger(chunkCount) || chunkCount !== Math.ceil(totalSizeBytes / chunkSizeBytes) ||
    typeof body.ttlSeconds !== 'number' || !limits.allowedTtlSeconds.includes(body.ttlSeconds) ||
    (body.maxDownloads !== undefined &&
      (!isPositiveInteger(body.maxDownloads) || body.maxDownloads > limits.maxDownloadsLimit)) ||
    (body.encryptedFileName !== undefined && body.encryptedFileName !== null &&
      (typeof body.encryptedFileName !== 'string' || body.encryptedFileName.length > MAX_ENCRYPTED_NAME_LENGTH))
  ) {
    return false;
  }
  const lastChunkSize = totalSizeBytes - chunkSizeBytes * (chunkCount - 1);
  return lastChunkSize >= CHUNK_OVERHEAD_BYTES;
}

export function registerTransferRoutes(
  app: FastifyInstance,
  database: MetadataDatabase,
  blobs: BlobStore,
  limits: TransferLimits,
  limiter = new RouteRateLimiter(),
  usage = new UsageGuard(database),
  proofOfWork?: ProofOfWork,
): void {
  const notFound = (reply: FastifyReply) => reply.code(404).send({ error: 'TRANSFER_NOT_FOUND' });

  /** Look up a transfer the caller is uploading, authenticated by its upload token. */
  const uploaderTransfer = (request: FastifyRequest<{ Params: FileIdParams }>): TransferRow | undefined => {
    const token = bearerToken(request);
    const transfer = database.getTransfer(request.params.fileId);
    if (!token || !transfer || !hashesEqual(hashToken(token), transfer.upload_token_hash)) return undefined;
    return transfer;
  };

  /** Public limits so the web app can validate before encrypting anything. */
  app.get('/api/limits', async (_request, reply) => {
    // Per-chunk AES-GCM overhead of the default 4 MiB chunks, rounded up generously.
    const overhead = Math.ceil(limits.maxFileSizeBytes / (4 * 1024 * 1024) + 1) * CHUNK_OVERHEAD_BYTES;
    return reply.code(200).send({
      maxFileSizeBytes: limits.maxFileSizeBytes - overhead,
      maxDownloadsLimit: limits.maxDownloadsLimit,
      allowedTtlSeconds: limits.allowedTtlSeconds,
    });
  });

  /** A fresh proof-of-work challenge that must be solved before creating a transfer. */
  app.get('/api/challenge', { preHandler: rateLimit(limiter, 'challenge') }, async (_request, reply) => {
    if (!proofOfWork?.enabled) return reply.code(200).send({ challenge: null, difficulty: 0 });
    return reply.code(200).send(proofOfWork.issue());
  });

  app.post<{ Body: Partial<InitBody> }>(
    '/api/transfers',
    { preHandler: rateLimit(limiter, 'init') },
    async (request, reply) => {
      const body = request.body ?? {};
      if (!isValidInit(body, limits)) {
        return reply.code(400).send({ error: 'VALIDATION_ERROR' });
      }
      if (proofOfWork && !proofOfWork.redeem(body.pow)) {
        return reply.code(403).send({ error: 'PROOF_OF_WORK_REQUIRED' });
      }
      let outcome;
      try {
        outcome = usage.reserveAndRun(request.ip, body.totalSizeBytes, () => database.createTransfer({
          authToken: body.authToken,
          totalSizeBytes: body.totalSizeBytes,
          chunkCount: body.chunkCount,
          chunkSizeBytes: body.chunkSizeBytes,
          encryptedFileName: body.encryptedFileName ?? null,
          ttlSeconds: body.ttlSeconds,
          maxDownloads: body.maxDownloads ?? 1,
        }));
      } catch (error) {
        if (error instanceof Error && error.message === 'DUPLICATE_CAPABILITY') {
          return reply.code(409).send({ error: 'DUPLICATE_CAPABILITY' });
        }
        throw error;
      }
      if (outcome === 'STORAGE_FULL') return reply.code(503).send({ error: 'STORAGE_FULL' });
      if (outcome === 'QUOTA_EXCEEDED') return reply.code(429).send({ error: 'QUOTA_EXCEEDED' });
      const { created } = outcome;
      const shape = {
        total_size_bytes: body.totalSizeBytes,
        chunk_size_bytes: body.chunkSizeBytes,
        chunk_count: body.chunkCount,
      };
      const uploadUrls = await Promise.all(Array.from({ length: body.chunkCount }, async (_, chunkIndex) => ({
        chunkIndex,
        url: await blobs.presignPut(
          chunkKey(created.fileId, chunkIndex),
          expectedChunkSize(shape, chunkIndex),
          limits.uploadUrlTtlSeconds,
        ),
      })));
      return reply.code(201).send({
        fileId: created.fileId,
        uploadToken: created.uploadToken,
        expiresAt: created.expiresAt,
        uploadUrls,
      });
    },
  );

  app.post<{ Params: FileIdParams }>(
    '/api/transfers/:fileId/finalize',
    { preHandler: rateLimit(limiter, 'upload') },
    async (request, reply) => {
      const transfer = uploaderTransfer(request);
      if (!transfer) return notFound(reply);
      if (transfer.status !== 'UPLOADING') {
        return transfer.status === 'READY'
          ? reply.code(200).send({ fileId: transfer.file_id, status: 'READY', expiresAt: transfer.expires_at })
          : notFound(reply);
      }

      const stored = new Map((await blobs.list(transferPrefix(transfer.file_id)))
        .map((object) => [object.key, object.sizeBytes]));
      const missingChunkIndices: number[] = [];
      const invalidChunkIndices: number[] = [];
      for (let index = 0; index < transfer.chunk_count; index += 1) {
        const size = stored.get(chunkKey(transfer.file_id, index));
        if (size === undefined) missingChunkIndices.push(index);
        else if (size !== expectedChunkSize(transfer, index)) invalidChunkIndices.push(index);
      }
      if (missingChunkIndices.length > 0 || invalidChunkIndices.length > 0) {
        return reply.code(409).send({ error: 'UPLOAD_INCOMPLETE', missingChunkIndices, invalidChunkIndices });
      }

      database.markReady(transfer.file_id);
      return reply.code(200).send({ fileId: transfer.file_id, status: 'READY', expiresAt: transfer.expires_at });
    },
  );

  /** Metadata preview for a capability holder. Does not consume a download. */
  app.post(
    '/api/transfers/resolve',
    { preHandler: rateLimit(limiter, 'access') },
    async (request, reply) => {
      const token = bearerToken(request);
      const transfer = token ? database.findByCapability(hashToken(token)) : undefined;
      if (!transfer || transfer.status === 'UPLOADING' || transfer.status === 'DELETING') return notFound(reply);
      if (!database.isAvailable(transfer)) return reply.code(410).send({ error: 'TRANSFER_GONE' });
      return reply.code(200).send({
        fileId: transfer.file_id,
        encryptedFileName: transfer.encrypted_name,
        totalSizeBytes: transfer.total_size_bytes,
        chunkCount: transfer.chunk_count,
        chunkSizeBytes: transfer.chunk_size_bytes,
        expiresAt: transfer.expires_at,
        downloadCount: transfer.download_count,
        maxDownloads: transfer.max_downloads,
      });
    },
  );

  /** Spend one download and hand out short-lived URLs for every chunk. */
  app.post(
    '/api/transfers/access',
    { preHandler: rateLimit(limiter, 'access') },
    async (request, reply) => {
      const token = bearerToken(request);
      if (!token) return notFound(reply);
      const grant = database.grantDownload(hashToken(token));
      if (grant.result === 'NOT_FOUND') return notFound(reply);
      if (grant.result === 'GONE') return reply.code(410).send({ error: 'TRANSFER_GONE' });
      const { transfer } = grant;
      const downloadUrls = await Promise.all(Array.from({ length: transfer.chunk_count }, async (_, chunkIndex) => ({
        chunkIndex,
        url: await blobs.presignGet(chunkKey(transfer.file_id, chunkIndex), limits.downloadUrlTtlSeconds),
      })));
      return reply.code(200).send({
        fileId: transfer.file_id,
        encryptedFileName: transfer.encrypted_name,
        totalSizeBytes: transfer.total_size_bytes,
        chunkCount: transfer.chunk_count,
        chunkSizeBytes: transfer.chunk_size_bytes,
        downloadCount: transfer.download_count,
        maxDownloads: transfer.max_downloads,
        downloadUrls,
      });
    },
  );
}
