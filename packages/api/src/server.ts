import Fastify, { type FastifyInstance } from 'fastify';
import { DEFAULT_LIMITS, type TransferLimits } from './config.js';
import type { MetadataDatabase } from './db/database.js';
import { createLoggerOptions } from './hardening/logging.js';
import { RouteRateLimiter } from './hardening/rate-limit.js';
import { registerTransferRoutes } from './routes/transfers.js';
import type { BlobStore } from './storage/blob-store.js';

export interface ApiServerOptions {
  logger?: boolean;
  limits?: TransferLimits;
  rateLimiter?: RouteRateLimiter;
}

export function buildApiServer(
  database: MetadataDatabase,
  blobs: BlobStore,
  options: ApiServerOptions = {},
): FastifyInstance {
  const app = Fastify({
    logger: options.logger === true ? createLoggerOptions() : false,
    // Only small JSON bodies are accepted; file bytes go straight to object storage.
    bodyLimit: 64 * 1024,
  });
  registerTransferRoutes(app, database, blobs, options.limits ?? DEFAULT_LIMITS, options.rateLimiter);
  app.get('/api/health', async () => ({ status: 'ok' }));
  return app;
}
