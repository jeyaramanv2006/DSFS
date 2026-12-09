import { describe, expect, it } from 'vitest';
import { chunkKey, transferPrefix } from './blob-store.js';
import { MemoryBlobStore } from './memory-blob-store.js';
import { S3BlobStore, s3ConfigFromEnv } from './s3-blob-store.js';

const s3Config = {
  endpoint: 'https://s3.example.test',
  region: 'auto',
  bucket: 'voidshare',
  accessKeyId: 'AKIDEXAMPLE',
  secretAccessKey: 'secret',
};

describe('chunk keys', () => {
  it('namespaces chunks under the transfer prefix', () => {
    expect(chunkKey('abc', 3)).toBe('t/abc/3');
    expect(chunkKey('abc', 3).startsWith(transferPrefix('abc'))).toBe(true);
  });
});

describe('MemoryBlobStore', () => {
  it('lists and deletes by prefix', async () => {
    const store = new MemoryBlobStore();
    store.putObject(chunkKey('a', 0), new Uint8Array(4));
    store.putObject(chunkKey('a', 1), new Uint8Array(2));
    store.putObject(chunkKey('b', 0), new Uint8Array(1));
    expect(await store.list(transferPrefix('a'))).toEqual([
      { key: 't/a/0', sizeBytes: 4 },
      { key: 't/a/1', sizeBytes: 2 },
    ]);
    await store.deletePrefix(transferPrefix('a'));
    expect([...store.objects.keys()]).toEqual(['t/b/0']);
  });
});

describe('S3BlobStore', () => {
  it('presigns a PUT that binds content-length and carries no default checksum', async () => {
    const url = new URL(await new S3BlobStore(s3Config).presignPut('t/abc/0', 1234, 600));
    expect(url.hostname).toBe('voidshare.s3.example.test');
    expect(url.pathname).toBe('/t/abc/0');
    expect(url.searchParams.get('X-Amz-Expires')).toBe('600');
    expect(url.searchParams.get('X-Amz-SignedHeaders')?.split(';')).toContain('content-length');
    expect([...url.searchParams.keys()].some((key) => key.toLowerCase().includes('checksum'))).toBe(false);
  });

  it('uses path-style URLs when configured', async () => {
    const store = new S3BlobStore({ ...s3Config, forcePathStyle: true });
    const url = new URL(await store.presignGet('t/abc/0', 60));
    expect(url.hostname).toBe('s3.example.test');
    expect(url.pathname).toBe('/voidshare/t/abc/0');
    expect(store.publicOrigin()).toBe('https://s3.example.test');
  });

  it('reports missing configuration', () => {
    expect(() => s3ConfigFromEnv({ S3_BUCKET: 'x' })).toThrow(/S3_ENDPOINT/);
  });
});
