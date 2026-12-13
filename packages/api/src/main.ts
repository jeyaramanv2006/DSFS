import { existsSync } from 'node:fs';
import { mkdir } from 'node:fs/promises';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { ExpirationSweeper } from './cleanup/cleanup.js';
import { limitsFromEnv, positiveInt } from './config.js';
import { MetadataDatabase } from './db/database.js';
import { ProofOfWork } from './hardening/proof-of-work.js';
import { UsageGuard } from './hardening/usage.js';
import { buildApiServer, parseTrustProxy } from './server.js';
import { S3BlobStore, s3ConfigFromEnv } from './storage/s3-blob-store.js';

const packageDir = resolve(dirname(fileURLToPath(import.meta.url)), '..');
for (const candidate of [resolve(process.cwd(), '.env'), resolve(packageDir, '.env')]) {
  if (existsSync(candidate)) {
    process.loadEnvFile(candidate);
    break;
  }
}

/** The built web app: WEB_ROOT, or packages/web/dist next to this package. */
function resolveWebRoot(): string | undefined {
  const candidate = process.env.WEB_ROOT ?? resolve(packageDir, '../web/dist');
  return existsSync(resolve(candidate, 'index.html')) ? resolve(candidate) : undefined;
}

const limits = limitsFromEnv();
const databasePath = process.env.DB_PATH ?? './data/voidshare.db';
await mkdir(dirname(resolve(databasePath)), { recursive: true });
const database = new MetadataDatabase(databasePath);
const blobs = new S3BlobStore(s3ConfigFromEnv());

const usage = new UsageGuard(database, {
  maxTotalStorageBytes: positiveInt(process.env.MAX_TOTAL_STORAGE_BYTES, 8 * 1024 ** 3),
  dailyUploadBytesPerClient: positiveInt(process.env.DAILY_UPLOAD_BYTES_PER_CLIENT, 2 * 1024 ** 3),
});

const adminToken = process.env.ADMIN_TOKEN;
if (adminToken !== undefined && adminToken.length < 32) {
  throw new Error('ADMIN_TOKEN must be at least 32 characters (try: openssl rand -hex 32)');
}

const app = buildApiServer(database, blobs, {
  logger: true,
  adminToken,
  limits,
  usage,
  proofOfWork: new ProofOfWork(database.getOrCreateSecret('proof-of-work'), {
    difficulty: Number(process.env.POW_DIFFICULTY ?? 18),
    challengeTtlMs: 10 * 60_000,
  }),
  trustProxy: parseTrustProxy(process.env.TRUST_PROXY),
  webRoot: resolveWebRoot(),
  storageOrigins: [blobs.publicOrigin()],
});

const sweeper = new ExpirationSweeper(database, blobs, {
  downloadGraceMs: limits.downloadUrlTtlSeconds * 1000,
  staleUploadMs: limits.staleUploadSeconds * 1000,
});
const sweepTimer = setInterval(() => {
  usage.pruneQuotas();
  sweeper.sweep().catch((error) => app.log.error({ err: error }, 'expiration sweep failed'));
}, positiveInt(process.env.SWEEP_INTERVAL_MS, 60_000));
sweepTimer.unref();
const stopSweeper = () => clearInterval(sweepTimer);

let shuttingDown = false;
const shutdown = async (signal: string) => {
  if (shuttingDown) return;
  shuttingDown = true;
  app.log.info({ signal }, 'shutting down');
  stopSweeper();
  await app.close();
  database.close();
};
process.on('SIGINT', () => void shutdown('SIGINT'));
process.on('SIGTERM', () => void shutdown('SIGTERM'));

try {
  await app.listen({ host: process.env.HOST ?? '0.0.0.0', port: positiveInt(process.env.PORT, 8080) });
} catch (error) {
  app.log.error(error);
  stopSweeper();
  database.close();
  process.exitCode = 1;
}
