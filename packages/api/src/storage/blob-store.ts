/**
 * Object storage for encrypted chunks. The API never touches file bytes:
 * browsers upload and download ciphertext directly using presigned URLs.
 */
export interface StoredObject {
  key: string;
  sizeBytes: number;
}

export interface BlobStore {
  /** Presigned PUT URL that only accepts a body of exactly `contentLength` bytes. */
  presignPut(key: string, contentLength: number, expiresInSeconds: number): Promise<string>;
  /** Presigned GET URL for a single object. */
  presignGet(key: string, expiresInSeconds: number): Promise<string>;
  /** All objects whose key starts with `prefix`. */
  list(prefix: string): Promise<StoredObject[]>;
  /** Delete every object whose key starts with `prefix`. Idempotent. */
  deletePrefix(prefix: string): Promise<void>;
}

export function chunkKey(fileId: string, chunkIndex: number): string {
  return `${transferPrefix(fileId)}${chunkIndex}`;
}

export function transferPrefix(fileId: string): string {
  return `t/${fileId}/`;
}
