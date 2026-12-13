import fastifyStatic from '@fastify/static';
import Fastify, { type FastifyInstance } from 'fastify';
import { DEFAULT_LIMITS, type TransferLimits } from './config.js';
import type { MetadataDatabase } from './db/database.js';
import { createLoggerOptions } from './hardening/logging.js';
import type { ProofOfWork } from './hardening/proof-of-work.js';
import { RouteRateLimiter } from './hardening/rate-limit.js';
import { registerSecurityHeaders } from './hardening/security-headers.js';
import { UsageGuard } from './hardening/usage.js';
import { registerAbuseRoutes } from './routes/abuse.js';
import { registerTransferRoutes } from './routes/transfers.js';
import type { BlobStore } from './storage/blob-store.js';

export interface ApiServerOptions {
  logger?: boolean;
  limits?: TransferLimits;
  rateLimiter?: RouteRateLimiter;
  usage?: UsageGuard;
  /** Enables /api/admin/* for the operator. */
  adminToken?: string;
  /** Required for creating transfers when set (always set in production). */
  proofOfWork?: ProofOfWork;
  /**
   * Fastify trustProxy setting. Behind a reverse proxy this must be set (true,
   * or the proxy's address/CIDR) or every client shares the proxy's IP.
   */
  trustProxy?: boolean | string;
  /** Directory of the built web app to serve; API only when unset. */
  webRoot?: string;
  /** Origins browsers reach for presigned URLs, allowed in the CSP connect-src. */
  storageOrigins?: string[];
}

export function buildApiServer(
  database: MetadataDatabase,
  blobs: BlobStore,
  options: ApiServerOptions = {},
): FastifyInstance {
  const app = Fastify({
    logger: options.logger === true ? createLoggerOptions() : false,
    trustProxy: options.trustProxy ?? false,
    // Only small JSON bodies are accepted; file bytes go straight to object storage.
    bodyLimit: 64 * 1024,
  });
  registerSecurityHeaders(app, options.storageOrigins ?? []);
  registerTransferRoutes(
    app,
    database,
    blobs,
    options.limits ?? DEFAULT_LIMITS,
    options.rateLimiter,
    options.usage ?? new UsageGuard(database),
    options.proofOfWork,
  );
  registerAbuseRoutes(app, database, blobs, { adminToken: options.adminToken, limiter: options.rateLimiter });
  app.get('/api/health', async () => ({ status: 'ok' }));
  if (options.webRoot) serveWebApp(app, options.webRoot);
  return app;
}

/** Serves the built single-page app, with index.html for unknown non-API paths. */
function serveWebApp(app: FastifyInstance, webRoot: string): void {
  app.register(fastifyStatic, {
    root: webRoot,
    index: ['index.html'],
    setHeaders(response, filePath) {
      // Vite fingerprints everything under assets/, so it can be cached forever.
      response.header('cache-control', /[\\/]assets[\\/]/.test(filePath)
        ? 'public, max-age=31536000, immutable'
        : 'no-cache');
    },
  });
  app.setNotFoundHandler((request, reply) => {
    if ((request.method !== 'GET' && request.method !== 'HEAD') || request.url.startsWith('/api/')) {
      return reply.code(404).send({ error: 'NOT_FOUND' });
    }
    return reply.header('cache-control', 'no-cache').sendFile('index.html');
  });
}

/** Parses the TRUST_PROXY env var: "true"/"false" or a comma-separated address/CIDR list. */
export function parseTrustProxy(value: string | undefined): boolean | string {
  if (value === undefined || value === '' || value === 'false') return false;
  if (value === 'true') return true;
  return value;
}
