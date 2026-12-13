PRAGMA foreign_keys = ON;

-- Only what is needed to serve a transfer until it expires. Rows are hard-deleted.
CREATE TABLE IF NOT EXISTS transfers (
  file_id TEXT PRIMARY KEY,
  capability_hash TEXT NOT NULL UNIQUE,
  upload_token_hash TEXT NOT NULL,
  encrypted_name TEXT,
  total_size_bytes INTEGER NOT NULL CHECK (total_size_bytes > 0),
  chunk_count INTEGER NOT NULL CHECK (chunk_count > 0),
  chunk_size_bytes INTEGER NOT NULL CHECK (chunk_size_bytes > 0),
  -- UPLOADING -> READY -> CONSUMED; DELETING while objects are being removed
  status TEXT NOT NULL,
  download_count INTEGER NOT NULL DEFAULT 0 CHECK (download_count >= 0),
  max_downloads INTEGER NOT NULL CHECK (max_downloads > 0),
  created_at TEXT NOT NULL,
  expires_at TEXT NOT NULL,
  last_access_at TEXT
);

CREATE INDEX IF NOT EXISTS idx_transfers_status_expires_at
  ON transfers(status, expires_at);

-- Bytes each client (keyed by a salted hash of its IP) declared per UTC day.
CREATE TABLE IF NOT EXISTS upload_quota (
  client_hash TEXT NOT NULL,
  day TEXT NOT NULL,
  bytes INTEGER NOT NULL,
  PRIMARY KEY (client_hash, day)
);

CREATE TABLE IF NOT EXISTS settings (
  key TEXT PRIMARY KEY,
  value TEXT NOT NULL
);

-- Abuse reports, removed together with the transfer they are about.
CREATE TABLE IF NOT EXISTS abuse_reports (
  id INTEGER PRIMARY KEY,
  file_id TEXT NOT NULL REFERENCES transfers(file_id) ON DELETE CASCADE,
  category TEXT NOT NULL,
  details TEXT NOT NULL,
  created_at TEXT NOT NULL
);

CREATE INDEX IF NOT EXISTS idx_abuse_reports_file ON abuse_reports(file_id);
