export interface TransferLimits {
  /** Maximum ciphertext size of one transfer. */
  maxFileSizeBytes: number;
  /** Upper bound for the ciphertext chunk size a client may declare. */
  maxChunkSizeBytes: number;
  /** Highest download limit a sender may pick. */
  maxDownloadsLimit: number;
  /** Lifetimes (seconds) a sender may pick. */
  allowedTtlSeconds: readonly number[];
  /** Validity of presigned upload URLs. */
  uploadUrlTtlSeconds: number;
  /** Validity of presigned download URLs; objects outlive the last grant by this long. */
  downloadUrlTtlSeconds: number;
  /** Unfinished uploads older than this are deleted. */
  staleUploadSeconds: number;
}

export const DEFAULT_LIMITS: TransferLimits = {
  maxFileSizeBytes: 1024 * 1024 * 1024,
  maxChunkSizeBytes: 16 * 1024 * 1024,
  maxDownloadsLimit: 100,
  allowedTtlSeconds: [600, 3600, 21600, 43200, 86400, 172800],
  uploadUrlTtlSeconds: 3600,
  downloadUrlTtlSeconds: 3600,
  staleUploadSeconds: 2 * 3600,
};

function positiveInt(value: string | undefined, fallback: number): number {
  if (value === undefined || value === '') return fallback;
  const parsed = Number(value);
  if (!Number.isSafeInteger(parsed) || parsed <= 0) {
    throw new Error(`expected a positive integer, got "${value}"`);
  }
  return parsed;
}

export function limitsFromEnv(env: NodeJS.ProcessEnv = process.env): TransferLimits {
  return {
    ...DEFAULT_LIMITS,
    maxFileSizeBytes: positiveInt(env.MAX_FILE_SIZE_BYTES, DEFAULT_LIMITS.maxFileSizeBytes),
    maxDownloadsLimit: positiveInt(env.MAX_DOWNLOADS_LIMIT, DEFAULT_LIMITS.maxDownloadsLimit),
    uploadUrlTtlSeconds: positiveInt(env.UPLOAD_URL_TTL_SECONDS, DEFAULT_LIMITS.uploadUrlTtlSeconds),
    downloadUrlTtlSeconds: positiveInt(env.DOWNLOAD_URL_TTL_SECONDS, DEFAULT_LIMITS.downloadUrlTtlSeconds),
    staleUploadSeconds: positiveInt(env.STALE_UPLOAD_SECONDS, DEFAULT_LIMITS.staleUploadSeconds),
  };
}

export { positiveInt };
