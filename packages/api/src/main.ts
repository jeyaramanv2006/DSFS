import { existsSync } from 'node:fs';
import { mkdir } from 'node:fs/promises';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { ExpirationSweeper } from './cleanup/cleanup.js';
import { limitsFromEnv, positiveInt } from './config.js';
import { MetadataDatabase } from './db/database.js';
import { buildApiServer } from './server.js';
import { S3BlobStore, s3ConfigFromEnv } from './storage/s3-blob-store.js';

const packageDir = resolve(dirname(fileURLToPath(import.meta.url)), '..');
for (const candidate of [resolve(process.cwd(), '.env'), resolve(packageDir, '.env')]) {
  if (existsSync(candidate)) {
    process.loadEnvFile(candidate);
    break;
  }
}

const limits = limitsFromEnv();
const databasePath = process.env.DB_PATH ?? './data/voidshare.db';
await mkdir(dirname(resolve(databasePath)), { recursive: true });
const database = new MetadataDatabase(databasePath);
const blobs = new S3BlobStore(s3ConfigFromEnv());

const app = buildApiServer(database, blobs, { logger: true, limits });

const sweeper = new ExpirationSweeper(database, blobs, {
  downloadGraceMs: limits.downloadUrlTtlSeconds * 1000,
  staleUploadMs: limits.staleUploadSeconds * 1000,
});
const stopSweeper = sweeper.start(
  positiveInt(process.env.SWEEP_INTERVAL_MS, 60_000),
  (error) => app.log.error({ err: error }, 'expiration sweep failed'),
);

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
