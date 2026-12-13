import type { BlobStore, StoredObject } from './blob-store.js';

/** In-memory BlobStore for tests. Presigned URLs use a fake `memory://` scheme. */
export class MemoryBlobStore implements BlobStore {
  public readonly objects = new Map<string, Uint8Array>();
  public readonly presignedPuts: Array<{ key: string; contentLength: number; expiresInSeconds: number }> = [];
  public readonly presignedGets: Array<{ key: string; expiresInSeconds: number }> = [];
  public failDeletes = false;

  public async presignPut(key: string, contentLength: number, expiresInSeconds: number): Promise<string> {
    this.presignedPuts.push({ key, contentLength, expiresInSeconds });
    return `memory://put/${key}?length=${contentLength}`;
  }

  public async presignGet(key: string, expiresInSeconds: number): Promise<string> {
    this.presignedGets.push({ key, expiresInSeconds });
    return `memory://get/${key}`;
  }

  public async list(prefix: string): Promise<StoredObject[]> {
    return [...this.objects.entries()]
      .filter(([key]) => key.startsWith(prefix))
      .map(([key, bytes]) => ({ key, sizeBytes: bytes.byteLength }));
  }

  public async deletePrefix(prefix: string): Promise<void> {
    if (this.failDeletes) throw new Error('blob store unavailable');
    for (const key of [...this.objects.keys()]) {
      if (key.startsWith(prefix)) this.objects.delete(key);
    }
  }

  /** Test helper: simulate a browser uploading to a presigned URL. */
  public putObject(key: string, bytes: Uint8Array): void {
    this.objects.set(key, bytes);
  }

  /** Test helper: resolve a URL returned by presignGet. */
  public getByUrl(url: string): Uint8Array | undefined {
    return this.objects.get(url.replace('memory://get/', ''));
  }
}
