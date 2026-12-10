import type { FastifyInstance, FastifyRequest } from 'fastify';
import { createHash, timingSafeEqual } from 'node:crypto';
import type { MetadataDatabase } from '../db/database.js';
import { RouteRateLimiter, rateLimit } from '../hardening/rate-limit.js';
import { hashToken, isTokenHex } from '../services/tokens.js';
import { transferPrefix, type BlobStore } from '../storage/blob-store.js';

export const REPORT_CATEGORIES = ['malware', 'illegal', 'copyright', 'other'] as const;
const MAX_DETAILS_LENGTH = 2000;
const MAX_REPORTS_PER_TRANSFER = 20;

function sha256(value: string): Buffer {
  return createHash('sha256').update(value).digest();
}

export interface AbuseRouteOptions {
  /** Operator credential for /api/admin/*; admin routes are disabled when unset. */
  adminToken?: string;
  limiter?: RouteRateLimiter;
}

export function registerAbuseRoutes(
  app: FastifyInstance,
  database: MetadataDatabase,
  blobs: BlobStore,
  options: AbuseRouteOptions = {},
): void {
  const limiter = options.limiter ?? new RouteRateLimiter();

  /**
   * Report a transfer. The reporter proves they hold the link by sending its
   * auth token, so transfers cannot be reported by guessing ids.
   */
  app.post<{ Body: { category?: unknown; details?: unknown } }>(
    '/api/reports',
    { preHandler: rateLimit(limiter, 'report') },
    async (request, reply) => {
      const header = request.headers.authorization;
      const token = typeof header === 'string' && header.startsWith('Bearer ') ? header.slice(7) : '';
      const transfer = isTokenHex(token) ? database.findByCapability(hashToken(token)) : undefined;
      if (!transfer) return reply.code(404).send({ error: 'TRANSFER_NOT_FOUND' });

      const { category, details } = request.body ?? {};
      if (
        typeof category !== 'string' || !(REPORT_CATEGORIES as readonly string[]).includes(category) ||
        (details !== undefined && (typeof details !== 'string' || details.length > MAX_DETAILS_LENGTH))
      ) {
        return reply.code(400).send({ error: 'VALIDATION_ERROR' });
      }
      if (database.countAbuseReports(transfer.file_id) < MAX_REPORTS_PER_TRANSFER) {
        database.addAbuseReport(transfer.file_id, category, (details as string | undefined)?.trim() ?? '');
      }
      return reply.code(202).send({ status: 'RECEIVED' });
    },
  );

  const adminTokenHash = options.adminToken ? sha256(options.adminToken) : undefined;
  const isAdmin = (request: FastifyRequest): boolean => {
    const header = request.headers.authorization;
    if (!adminTokenHash || typeof header !== 'string' || !header.startsWith('Bearer ')) return false;
    return timingSafeEqual(sha256(header.slice(7)), adminTokenHash);
  };

  app.get('/api/admin/reports', { preHandler: rateLimit(limiter, 'admin') }, async (request, reply) => {
    if (!isAdmin(request)) return reply.code(404).send({ error: 'NOT_FOUND' });
    return reply.code(200).send({ transfers: database.listAbuseReports() });
  });

  /** Take a transfer down immediately. */
  app.delete<{ Params: { fileId: string } }>(
    '/api/admin/transfers/:fileId',
    { preHandler: rateLimit(limiter, 'admin') },
    async (request, reply) => {
      if (!isAdmin(request)) return reply.code(404).send({ error: 'NOT_FOUND' });
      const { fileId } = request.params;
      if (!database.markForDeletion(fileId)) return reply.code(404).send({ error: 'TRANSFER_NOT_FOUND' });
      try {
        await blobs.deletePrefix(transferPrefix(fileId));
        database.deleteTransfer(fileId);
        return reply.code(200).send({ status: 'DELETED' });
      } catch {
        // The transfer is already unavailable; the sweeper retries the object deletion.
        return reply.code(202).send({ status: 'DELETING' });
      }
    },
  );
}
