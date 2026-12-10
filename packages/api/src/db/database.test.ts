import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import Database from 'better-sqlite3';
import { describe, expect, it } from 'vitest';
import { hashToken } from '../services/tokens.js';
import { MetadataDatabase, SCHEMA_VERSION } from './database.js';

const input = {
  authToken: 'ab'.repeat(32),
  totalSizeBytes: 100,
  chunkCount: 1,
  chunkSizeBytes: 100,
  encryptedFileName: null,
  ttlSeconds: 600,
  maxDownloads: 1,
};

describe('MetadataDatabase', () => {
  it('stores only hashes of the capability and upload tokens', () => {
    const database = new MetadataDatabase();
    const created = database.createTransfer(input);
    const row = database.getTransfer(created.fileId)!;
    expect(row.capability_hash).toBe(hashToken(input.authToken));
    expect(row.upload_token_hash).toBe(hashToken(created.uploadToken));
    expect(JSON.stringify(row)).not.toContain(input.authToken);
    expect(JSON.stringify(row)).not.toContain(created.uploadToken);
    database.close();
  });

  it('does not grant downloads before the upload is finalized', () => {
    const database = new MetadataDatabase();
    const created = database.createTransfer(input);
    expect(database.grantDownload(hashToken(input.authToken)).result).toBe('NOT_FOUND');
    database.markReady(created.fileId);
    expect(database.grantDownload(hashToken(input.authToken)).result).toBe('GRANTED');
    expect(database.grantDownload(hashToken(input.authToken)).result).toBe('GONE');
    database.close();
  });

  it('replaces the retired storage-cluster schema', () => {
    const dir = mkdtempSync(join(tmpdir(), 'voidshare-db-'));
    const path = join(dir, 'legacy.db');
    const legacy = new Database(path);
    legacy.exec('CREATE TABLE transfers (file_id TEXT PRIMARY KEY, upload_session_hash TEXT); CREATE TABLE cluster_events (id TEXT);');
    legacy.close();

    const database = new MetadataDatabase(path);
    expect(database.db.pragma('user_version', { simple: true })).toBe(SCHEMA_VERSION);
    const tables = database.db.prepare("SELECT name FROM sqlite_master WHERE type = 'table'").pluck().all();
    expect(tables).toEqual(['transfers', 'upload_quota', 'settings', 'abuse_reports']);
    expect(database.createTransfer(input).fileId).toMatch(/^[a-f0-9]{32}$/);
    database.close();
    rmSync(dir, { recursive: true, force: true });
  });
});
