import Database from 'better-sqlite3';
import { randomBytes } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { createFileId, createToken, hashToken } from '../services/tokens.js';

export const SCHEMA_VERSION = 2;
const DEFAULT_SCHEMA_PATH = fileURLToPath(new URL('./schema.sql', import.meta.url));
/** Tables from the retired storage-cluster schema (version 1). */
const LEGACY_TABLES = ['cluster_events', 'chunk_placements', 'chunk_replicas', 'chunks', 'storage_nodes', 'transfers'];

export type TransferStatus = 'UPLOADING' | 'READY' | 'CONSUMED' | 'DELETING';

export interface CreateTransferInput {
  authToken: string;
  totalSizeBytes: number;
  chunkCount: number;
  chunkSizeBytes: number;
  encryptedFileName: string | null;
  ttlSeconds: number;
  maxDownloads: number;
}

export interface CreatedTransfer {
  fileId: string;
  uploadToken: string;
  expiresAt: string;
}

export interface TransferRow {
  file_id: string;
  capability_hash: string;
  upload_token_hash: string;
  encrypted_name: string | null;
  total_size_bytes: number;
  chunk_count: number;
  chunk_size_bytes: number;
  status: TransferStatus;
  download_count: number;
  max_downloads: number;
  created_at: string;
  expires_at: string;
  last_access_at: string | null;
}

export type DownloadGrant =
  | { result: 'GRANTED'; transfer: TransferRow }
  | { result: 'GONE' }
  | { result: 'NOT_FOUND' };

export class MetadataDatabase {
  public readonly db: Database.Database;

  public constructor(filePath = ':memory:', schemaPath = DEFAULT_SCHEMA_PATH) {
    this.db = new Database(filePath);
    this.db.pragma('journal_mode = WAL');
    this.db.pragma('foreign_keys = ON');
    this.migrate(schemaPath);
  }

  private migrate(schemaPath: string): void {
    const version = this.db.pragma('user_version', { simple: true }) as number;
    if (version >= SCHEMA_VERSION) {
      this.db.exec(readFileSync(schemaPath, 'utf8'));
      return;
    }
    this.db.transaction(() => {
      // Version 1 was the never-launched storage-cluster schema; it holds nothing worth keeping.
      for (const table of LEGACY_TABLES) this.db.exec(`DROP TABLE IF EXISTS ${table}`);
      this.db.exec(readFileSync(schemaPath, 'utf8'));
      this.db.pragma(`user_version = ${SCHEMA_VERSION}`);
    })();
  }

  public createTransfer(input: CreateTransferInput, now = new Date()): CreatedTransfer {
    const fileId = createFileId();
    const uploadToken = createToken();
    const expiresAt = new Date(now.getTime() + input.ttlSeconds * 1000).toISOString();
    try {
      this.db.prepare(`
        INSERT INTO transfers (
          file_id, capability_hash, upload_token_hash, encrypted_name,
          total_size_bytes, chunk_count, chunk_size_bytes, status,
          max_downloads, created_at, expires_at
        ) VALUES (
          @fileId, @capabilityHash, @uploadTokenHash, @encryptedName,
          @totalSizeBytes, @chunkCount, @chunkSizeBytes, 'UPLOADING',
          @maxDownloads, @createdAt, @expiresAt
        )
      `).run({
        fileId,
        capabilityHash: hashToken(input.authToken),
        uploadTokenHash: hashToken(uploadToken),
        encryptedName: input.encryptedFileName,
        totalSizeBytes: input.totalSizeBytes,
        chunkCount: input.chunkCount,
        chunkSizeBytes: input.chunkSizeBytes,
        maxDownloads: input.maxDownloads,
        createdAt: now.toISOString(),
        expiresAt,
      });
    } catch (error) {
      if (error instanceof Error && /UNIQUE constraint failed: transfers\.capability_hash/.test(error.message)) {
        throw new Error('DUPLICATE_CAPABILITY');
      }
      throw error;
    }
    return { fileId, uploadToken, expiresAt };
  }

  public getTransfer(fileId: string): TransferRow | undefined {
    return this.db.prepare('SELECT * FROM transfers WHERE file_id = ?').get(fileId) as TransferRow | undefined;
  }

  public findByCapability(capabilityHash: string): TransferRow | undefined {
    return this.db.prepare('SELECT * FROM transfers WHERE capability_hash = ?')
      .get(capabilityHash) as TransferRow | undefined;
  }

  public markReady(fileId: string): boolean {
    return this.db.prepare(`
      UPDATE transfers SET status = 'READY' WHERE file_id = ? AND status = 'UPLOADING'
    `).run(fileId).changes === 1;
  }

  /** True when the transfer can still be downloaded (used for previews; consumes nothing). */
  public isAvailable(transfer: TransferRow, now = new Date()): boolean {
    return transfer.status === 'READY'
      && transfer.expires_at > now.toISOString()
      && transfer.download_count < transfer.max_downloads;
  }

  /**
   * Atomically consume one download. The quota is spent when access is granted,
   * so skipping any later step cannot be used to download more than allowed.
   */
  public grantDownload(capabilityHash: string, now = new Date()): DownloadGrant {
    const nowIso = now.toISOString();
    return this.db.transaction((): DownloadGrant => {
      const transfer = this.findByCapability(capabilityHash);
      if (!transfer || transfer.status === 'UPLOADING' || transfer.status === 'DELETING') return { result: 'NOT_FOUND' };
      if (!this.isAvailable(transfer, now)) return { result: 'GONE' };
      const downloadCount = transfer.download_count + 1;
      const status: TransferStatus = downloadCount >= transfer.max_downloads ? 'CONSUMED' : 'READY';
      this.db.prepare(`
        UPDATE transfers SET download_count = ?, status = ?, last_access_at = ? WHERE file_id = ?
      `).run(downloadCount, status, nowIso, transfer.file_id);
      return {
        result: 'GRANTED',
        transfer: { ...transfer, download_count: downloadCount, status, last_access_at: nowIso },
      };
    })();
  }

  /**
   * Claim transfers whose objects should be removed: expired, fully consumed,
   * abandoned uploads, or deletions that failed earlier. Transfers someone was
   * granted access to within `downloadGraceMs` are kept so that download can finish.
   */
  public claimDeletable(now: Date, downloadGraceMs: number, staleUploadMs: number): TransferRow[] {
    const nowIso = now.toISOString();
    const graceCutoff = new Date(now.getTime() - downloadGraceMs).toISOString();
    const staleCutoff = new Date(now.getTime() - staleUploadMs).toISOString();
    return this.db.transaction(() => {
      const rows = this.db.prepare(`
        SELECT * FROM transfers
        WHERE status = 'DELETING'
          OR (status = 'UPLOADING' AND created_at <= @staleCutoff)
          OR (
            (status = 'CONSUMED' OR expires_at <= @nowIso)
            AND status <> 'UPLOADING'
            AND (last_access_at IS NULL OR last_access_at <= @graceCutoff)
          )
      `).all({ nowIso, graceCutoff, staleCutoff }) as TransferRow[];
      const claim = this.db.prepare(`UPDATE transfers SET status = 'DELETING' WHERE file_id = ?`);
      for (const row of rows) claim.run(row.file_id);
      return rows.map((row) => ({ ...row, status: 'DELETING' as const }));
    })();
  }

  /** Permanently remove a transfer's metadata. */
  public deleteTransfer(fileId: string): void {
    this.db.prepare('DELETE FROM transfers WHERE file_id = ?').run(fileId);
  }

  public addAbuseReport(fileId: string, category: string, details: string, now = new Date()): void {
    this.db.prepare(`
      INSERT INTO abuse_reports (file_id, category, details, created_at) VALUES (?, ?, ?, ?)
    `).run(fileId, category, details, now.toISOString());
  }

  public countAbuseReports(fileId: string): number {
    return this.db.prepare('SELECT COUNT(*) FROM abuse_reports WHERE file_id = ?').pluck().get(fileId) as number;
  }

  /** Reported transfers, most reported first, for the operator. */
  public listAbuseReports(): Array<{
    fileId: string;
    status: TransferStatus;
    totalSizeBytes: number;
    createdAt: string;
    expiresAt: string;
    downloadCount: number;
    reports: Array<{ category: string; details: string; createdAt: string }>;
  }> {
    const rows = this.db.prepare(`
      SELECT r.file_id, r.category, r.details, r.created_at AS reported_at,
        t.status, t.total_size_bytes, t.created_at, t.expires_at, t.download_count
      FROM abuse_reports r JOIN transfers t ON t.file_id = r.file_id
      ORDER BY r.created_at
    `).all() as Array<{
      file_id: string; category: string; details: string; reported_at: string;
      status: TransferStatus; total_size_bytes: number; created_at: string; expires_at: string; download_count: number;
    }>;
    const byFile = new Map<string, ReturnType<MetadataDatabase['listAbuseReports']>[number]>();
    for (const row of rows) {
      const entry = byFile.get(row.file_id) ?? {
        fileId: row.file_id,
        status: row.status,
        totalSizeBytes: row.total_size_bytes,
        createdAt: row.created_at,
        expiresAt: row.expires_at,
        downloadCount: row.download_count,
        reports: [],
      };
      entry.reports.push({ category: row.category, details: row.details, createdAt: row.reported_at });
      byFile.set(row.file_id, entry);
    }
    return [...byFile.values()].sort((left, right) => right.reports.length - left.reports.length);
  }

  /** Make a transfer unavailable immediately; the sweeper removes its objects. */
  public markForDeletion(fileId: string): boolean {
    return this.db.prepare(`UPDATE transfers SET status = 'DELETING' WHERE file_id = ?`).run(fileId).changes === 1;
  }

  /** A random 32-byte server secret, created on first use and kept across restarts. */
  public getOrCreateSecret(name: string): Buffer {
    this.db.prepare('INSERT OR IGNORE INTO settings (key, value) VALUES (?, ?)')
      .run(`secret:${name}`, randomBytes(32).toString('hex'));
    const value = this.db.prepare('SELECT value FROM settings WHERE key = ?').pluck().get(`secret:${name}`) as string;
    return Buffer.from(value, 'hex');
  }

  public close(): void {
    this.db.close();
  }
}
