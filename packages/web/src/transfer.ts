import {
  createChunkAad,
  decryptChunk,
  decryptFilename,
  deriveKeys,
  encodeRetrievalCode,
  encryptChunk,
  encryptFilename,
  generateSecret,
  solveChallenge,
} from '@voidshare/shared';
import type { DownloadSink } from './save.js';

/** AES-GCM adds a 12-byte IV and 16-byte tag to every chunk. */
const CHUNK_OVERHEAD_BYTES = 28;
const PLAIN_CHUNK_SIZE_BYTES = 4 * 1024 * 1024;
const CONCURRENCY = 3;
const MAX_ATTEMPTS = 3;

export interface UploadProgress {
  stage: 'preparing' | 'uploading' | 'finalizing';
  chunkIndex: number;
  chunkCount: number;
  percent: number;
  message: string;
}

export interface UploadOptions {
  ttlSeconds?: number;
  maxDownloads?: number;
  signal?: AbortSignal;
  onProgress?: (progress: UploadProgress) => void;
}

export interface UploadResult {
  fileId: string;
  secret: string;
  retrievalCode: string;
  expiresAt: string;
  fileName: string;
  fileSizeBytes: number;
  chunkCount: number;
  ttlSeconds: number;
  maxDownloads: number;
}

export interface DownloadProgress {
  stage: 'authorizing' | 'fetching' | 'complete';
  chunkIndex: number;
  chunkCount: number;
  percent: number;
  message: string;
}

export interface DownloadOptions {
  signal?: AbortSignal;
  onProgress?: (progress: DownloadProgress) => void;
}

export interface TransferPreview {
  fileId: string;
  fileName: string;
  /** Plaintext size, derived from the ciphertext size. */
  fileSizeBytes: number;
  chunkCount: number;
  expiresAt: string;
  downloadCount: number;
  maxDownloads: number;
}

function bytesToHex(bytes: Uint8Array): string {
  return Array.from(bytes, (byte) => byte.toString(16).padStart(2, '0')).join('');
}

function abortError(): DOMException {
  return new DOMException('Transfer cancelled', 'AbortError');
}

async function responseJson(response: Response): Promise<any> {
  if (response.ok) return response.json();
  let code: string | undefined;
  try {
    code = (await response.json()).error;
  } catch {}
  switch (response.status) {
    case 400:
      throw new Error('The transfer request was rejected. The file may be too large.');
    case 403:
      throw new Error('The anti-spam check failed. Please try again.');
    case 404:
      throw new Error('Transfer not found. The link may be wrong, or the file was already deleted.');
    case 409:
      throw new Error(code === 'UPLOAD_INCOMPLETE' ? 'Some chunks did not finish uploading.' : 'Please try again.');
    case 410:
      throw new Error('This transfer has expired or reached its download limit.');
    case 429:
      throw new Error(code === 'QUOTA_EXCEEDED'
        ? 'You have reached today\'s upload limit. Please try again tomorrow.'
        : 'Too many requests. Please wait a minute and try again.');
    case 503:
      throw new Error(code === 'STORAGE_FULL'
        ? 'The service is at capacity right now. Please try again later.'
        : 'The service is temporarily unavailable. Please try again.');
    default:
      throw new Error(`The server could not complete the request (HTTP ${response.status}).`);
  }
}

async function withConcurrency<T>(items: T[], worker: (item: T) => Promise<void>): Promise<void> {
  let cursor = 0;
  const runners = Array.from({ length: Math.min(CONCURRENCY, items.length) }, async () => {
    while (cursor < items.length) {
      await worker(items[cursor++]);
    }
  });
  await Promise.all(runners);
}

/** fetch with retries for transient network and 5xx failures. */
async function fetchWithRetry(url: string, init: RequestInit): Promise<Response> {
  let lastError: unknown;
  for (let attempt = 1; attempt <= MAX_ATTEMPTS; attempt += 1) {
    if (init.signal?.aborted) throw abortError();
    try {
      const response = await fetch(url, init);
      if (response.ok || response.status < 500) return response;
      lastError = new Error(`HTTP ${response.status}`);
    } catch (error) {
      if (init.signal?.aborted) throw abortError();
      lastError = error;
    }
    await new Promise((resolve) => setTimeout(resolve, 500 * 2 ** attempt));
  }
  throw lastError instanceof Error ? lastError : new Error('network error');
}

export function plaintextSize(totalCiphertextBytes: number, chunkCount: number): number {
  return totalCiphertextBytes - chunkCount * CHUNK_OVERHEAD_BYTES;
}

export async function uploadFile(file: File, options: UploadOptions = {}): Promise<UploadResult> {
  const { ttlSeconds = 86400, maxDownloads = 1, signal, onProgress } = options;
  if (signal?.aborted) throw abortError();

  onProgress?.({ stage: 'preparing', chunkIndex: 0, chunkCount: 1, percent: 2, message: 'Generating encryption key…' });
  const secret = generateSecret();
  const { encKey, authToken } = await deriveKeys(secret);
  const chunkCount = Math.max(1, Math.ceil(file.size / PLAIN_CHUNK_SIZE_BYTES));

  onProgress?.({ stage: 'preparing', chunkIndex: 0, chunkCount, percent: 3, message: 'Running anti-spam check…' });
  const { challenge, difficulty } = await responseJson(await fetch('/api/challenge', { signal }));
  const pow = challenge ? { challenge, nonce: await solveChallenge(challenge, difficulty, { signal }) } : undefined;

  const init = await responseJson(await fetch('/api/transfers', {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    signal,
    body: JSON.stringify({
      authToken: bytesToHex(authToken),
      totalSizeBytes: file.size + chunkCount * CHUNK_OVERHEAD_BYTES,
      chunkCount,
      chunkSizeBytes: PLAIN_CHUNK_SIZE_BYTES + CHUNK_OVERHEAD_BYTES,
      encryptedFileName: await encryptFilename(file.name, secret),
      ttlSeconds,
      maxDownloads,
      pow,
    }),
  }));
  const uploadUrls = init.uploadUrls as Array<{ chunkIndex: number; url: string }>;

  let uploaded = 0;
  await withConcurrency(uploadUrls, async ({ chunkIndex, url }) => {
    const start = chunkIndex * PLAIN_CHUNK_SIZE_BYTES;
    const plaintext = new Uint8Array(await file.slice(start, start + PLAIN_CHUNK_SIZE_BYTES).arrayBuffer());
    const ciphertext = await encryptChunk(encKey, plaintext, createChunkAad(init.fileId, chunkIndex, chunkCount));
    const response = await fetchWithRetry(url, { method: 'PUT', body: ciphertext as BlobPart as BodyInit, signal });
    if (!response.ok) throw new Error(`Chunk ${chunkIndex + 1} of ${chunkCount} could not be uploaded.`);
    uploaded += 1;
    onProgress?.({
      stage: 'uploading',
      chunkIndex: uploaded,
      chunkCount,
      percent: Math.round(5 + (uploaded / chunkCount) * 90),
      message: `Encrypted and uploaded ${uploaded} of ${chunkCount} chunks`,
    });
  });

  onProgress?.({ stage: 'finalizing', chunkIndex: chunkCount, chunkCount, percent: 97, message: 'Finalizing…' });
  await responseJson(await fetch(`/api/transfers/${init.fileId}/finalize`, {
    method: 'POST',
    headers: { authorization: `Bearer ${init.uploadToken}` },
    signal,
  }));
  onProgress?.({ stage: 'finalizing', chunkIndex: chunkCount, chunkCount, percent: 100, message: 'Ready to share.' });

  return {
    fileId: init.fileId,
    secret,
    retrievalCode: encodeRetrievalCode(secret),
    expiresAt: init.expiresAt,
    fileName: file.name,
    fileSizeBytes: file.size,
    chunkCount,
    ttlSeconds,
    maxDownloads,
  };
}

/** Look up a transfer's metadata without using up a download. */
export async function resolveTransfer(secret: string, options: { signal?: AbortSignal } = {}): Promise<TransferPreview> {
  const { authToken } = await deriveKeys(secret);
  const data = await responseJson(await fetch('/api/transfers/resolve', {
    method: 'POST',
    headers: { authorization: `Bearer ${bytesToHex(authToken)}` },
    signal: options.signal,
  }));
  return {
    fileId: data.fileId,
    fileName: data.encryptedFileName ? await decryptFilename(data.encryptedFileName, secret) : 'voidshare-download',
    fileSizeBytes: plaintextSize(data.totalSizeBytes, data.chunkCount),
    chunkCount: data.chunkCount,
    expiresAt: data.expiresAt,
    downloadCount: data.downloadCount,
    maxDownloads: data.maxDownloads,
  };
}

/**
 * Uses up one download, then fetches and decrypts every chunk and writes them
 * to `sink` in order. At most CONCURRENCY chunks are held in memory at once.
 */
export async function downloadFile(secret: string, sink: DownloadSink, options: DownloadOptions = {}): Promise<void> {
  const { signal, onProgress } = options;
  try {
    if (signal?.aborted) throw abortError();
    onProgress?.({ stage: 'authorizing', chunkIndex: 0, chunkCount: 1, percent: 2, message: 'Requesting access…' });
    const { encKey, authToken } = await deriveKeys(secret);
    const access = await responseJson(await fetch('/api/transfers/access', {
      method: 'POST',
      headers: { authorization: `Bearer ${bytesToHex(authToken)}` },
      signal,
    }));
    const chunkCount: number = access.chunkCount;
    const urls = access.downloadUrls as Array<{ chunkIndex: number; url: string }>;

    const fetchChunk = async ({ chunkIndex, url }: { chunkIndex: number; url: string }) => {
      const response = await fetchWithRetry(url, { signal });
      if (!response.ok) throw new Error(`Chunk ${chunkIndex + 1} could not be downloaded.`);
      const ciphertext = new Uint8Array(await response.arrayBuffer());
      try {
        return await decryptChunk(encKey, ciphertext, createChunkAad(access.fileId, chunkIndex, chunkCount));
      } catch {
        throw new Error(`Chunk ${chunkIndex + 1} failed authentication. The file may have been tampered with.`);
      }
    };

    for (let start = 0; start < urls.length; start += CONCURRENCY) {
      const batch = await Promise.all(urls.slice(start, start + CONCURRENCY).map(fetchChunk));
      for (const plaintext of batch) await sink.write(plaintext);
      const done = Math.min(start + CONCURRENCY, urls.length);
      onProgress?.({
        stage: 'fetching',
        chunkIndex: done,
        chunkCount,
        percent: Math.round(5 + (done / chunkCount) * 93),
        message: `Downloaded and decrypted ${done} of ${chunkCount} chunks`,
      });
    }
    await sink.close();
    onProgress?.({ stage: 'complete', chunkIndex: chunkCount, chunkCount, percent: 100, message: 'Decrypted and verified.' });
  } catch (error) {
    await sink.abort().catch(() => {});
    throw error;
  }
}

export type ReportCategory = 'malware' | 'illegal' | 'copyright' | 'other';

/** Report a transfer to the operator. Holding the link is the proof of standing. */
export async function reportTransfer(secret: string, category: ReportCategory, details: string): Promise<void> {
  const { authToken } = await deriveKeys(secret);
  await responseJson(await fetch('/api/reports', {
    method: 'POST',
    headers: { authorization: `Bearer ${bytesToHex(authToken)}`, 'content-type': 'application/json' },
    body: JSON.stringify({ category, details }),
  }));
}
