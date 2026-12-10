import { createHmac, randomBytes } from 'node:crypto';
import type { MetadataDatabase } from '../db/database.js';

export interface UsageLimits {
  /** Bytes all live transfers may occupy together (keep below the bucket's free tier). */
  maxTotalStorageBytes: number;
  /** Bytes one client may upload per UTC day. */
  dailyUploadBytesPerClient: number;
}

export const DEFAULT_USAGE_LIMITS: UsageLimits = {
  maxTotalStorageBytes: 8 * 1024 ** 3,
  dailyUploadBytesPerClient: 2 * 1024 ** 3,
};

export type ReservationResult = 'STORAGE_FULL' | 'QUOTA_EXCEEDED';

function utcDay(now: Date): string {
  return now.toISOString().slice(0, 10);
}

/**
 * Global storage cap and per-client daily upload quota. Clients are identified
 * by an HMAC of their IP address with a secret stored in the database, so raw
 * IP addresses are never written to disk.
 */
export class UsageGuard {
  private readonly ipKey: Buffer;

  public constructor(
    private readonly database: MetadataDatabase,
    private readonly limits: UsageLimits = DEFAULT_USAGE_LIMITS,
  ) {
    const db = database.db;
    let stored = db.prepare("SELECT value FROM settings WHERE key = 'ip_hash_key'").pluck().get() as string | undefined;
    if (!stored) {
      stored = randomBytes(32).toString('hex');
      db.prepare("INSERT OR IGNORE INTO settings (key, value) VALUES ('ip_hash_key', ?)").run(stored);
      stored = db.prepare("SELECT value FROM settings WHERE key = 'ip_hash_key'").pluck().get() as string;
    }
    this.ipKey = Buffer.from(stored, 'hex');
  }

  public clientHash(ip: string): string {
    return createHmac('sha256', this.ipKey).update(ip).digest('hex').slice(0, 32);
  }

  /** Bytes reserved by every transfer that still exists. */
  public storedBytes(): number {
    return this.database.db.prepare('SELECT COALESCE(SUM(total_size_bytes), 0) FROM transfers').pluck().get() as number;
  }

  /**
   * Checks both limits and, if they allow it, counts `bytes` against the
   * client's daily quota. Must run in the same transaction as the insert that
   * reserves global storage, see `reserveAndRun`.
   */
  public reserveAndRun<T>(ip: string, bytes: number, create: () => T, now = new Date()): ReservationResult | { created: T } {
    const db = this.database.db;
    const clientHash = this.clientHash(ip);
    const day = utcDay(now);
    return db.transaction((): ReservationResult | { created: T } => {
      if (this.storedBytes() + bytes > this.limits.maxTotalStorageBytes) return 'STORAGE_FULL';
      const used = (db.prepare('SELECT bytes FROM upload_quota WHERE client_hash = ? AND day = ?')
        .pluck().get(clientHash, day) as number | undefined) ?? 0;
      if (used + bytes > this.limits.dailyUploadBytesPerClient) return 'QUOTA_EXCEEDED';
      const created = create();
      db.prepare(`
        INSERT INTO upload_quota (client_hash, day, bytes) VALUES (?, ?, ?)
        ON CONFLICT (client_hash, day) DO UPDATE SET bytes = bytes + excluded.bytes
      `).run(clientHash, day, bytes);
      return { created };
    })();
  }

  /** Drop quota rows from previous days. */
  public pruneQuotas(now = new Date()): void {
    this.database.db.prepare('DELETE FROM upload_quota WHERE day < ?').run(utcDay(now));
  }
}
