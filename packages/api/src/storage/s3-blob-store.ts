import {
  DeleteObjectsCommand,
  GetObjectCommand,
  ListObjectsV2Command,
  PutObjectCommand,
  S3Client,
} from '@aws-sdk/client-s3';
import { getSignedUrl } from '@aws-sdk/s3-request-presigner';
import type { BlobStore, StoredObject } from './blob-store.js';

export interface S3BlobStoreConfig {
  endpoint: string;
  region: string;
  bucket: string;
  accessKeyId: string;
  secretAccessKey: string;
  forcePathStyle?: boolean;
}

/** S3-compatible BlobStore (Cloudflare R2, Backblaze B2, MinIO, AWS S3). */
export class S3BlobStore implements BlobStore {
  private readonly client: S3Client;

  public constructor(private readonly config: S3BlobStoreConfig) {
    this.client = new S3Client({
      endpoint: config.endpoint,
      region: config.region,
      forcePathStyle: config.forcePathStyle ?? false,
      credentials: {
        accessKeyId: config.accessKeyId,
        secretAccessKey: config.secretAccessKey,
      },
      // Newer SDKs add CRC32 checksums by default, which breaks presigned PUTs
      // on R2/B2/MinIO. Only send checksums when an operation requires them.
      requestChecksumCalculation: 'WHEN_REQUIRED',
      responseChecksumValidation: 'WHEN_REQUIRED',
    });
  }

  public async presignPut(key: string, contentLength: number, expiresInSeconds: number): Promise<string> {
    return getSignedUrl(
      this.client,
      new PutObjectCommand({ Bucket: this.config.bucket, Key: key, ContentLength: contentLength }),
      // Signing content-length makes the provider reject any other body size.
      { expiresIn: expiresInSeconds, signableHeaders: new Set(['content-length']) },
    );
  }

  public async presignGet(key: string, expiresInSeconds: number): Promise<string> {
    return getSignedUrl(
      this.client,
      new GetObjectCommand({ Bucket: this.config.bucket, Key: key }),
      { expiresIn: expiresInSeconds },
    );
  }

  public async list(prefix: string): Promise<StoredObject[]> {
    const objects: StoredObject[] = [];
    let continuationToken: string | undefined;
    do {
      const page = await this.client.send(new ListObjectsV2Command({
        Bucket: this.config.bucket,
        Prefix: prefix,
        ContinuationToken: continuationToken,
      }));
      for (const item of page.Contents ?? []) {
        if (item.Key) objects.push({ key: item.Key, sizeBytes: item.Size ?? 0 });
      }
      continuationToken = page.IsTruncated ? page.NextContinuationToken : undefined;
    } while (continuationToken);
    return objects;
  }

  public async deletePrefix(prefix: string): Promise<void> {
    const objects = await this.list(prefix);
    for (let offset = 0; offset < objects.length; offset += 1000) {
      const batch = objects.slice(offset, offset + 1000);
      const result = await this.client.send(new DeleteObjectsCommand({
        Bucket: this.config.bucket,
        Delete: { Objects: batch.map(({ key }) => ({ Key: key })), Quiet: true },
      }));
      if (result.Errors && result.Errors.length > 0) {
        throw new Error(`failed to delete ${result.Errors.length} object(s)`);
      }
    }
  }

  /** Origin browsers talk to for presigned URLs; needed for the CSP connect-src. */
  public publicOrigin(): string {
    const endpoint = new URL(this.config.endpoint);
    if (this.config.forcePathStyle) return endpoint.origin;
    return `${endpoint.protocol}//${this.config.bucket}.${endpoint.host}`;
  }
}

export function s3ConfigFromEnv(env: NodeJS.ProcessEnv = process.env): S3BlobStoreConfig {
  const required = ['S3_ENDPOINT', 'S3_BUCKET', 'S3_ACCESS_KEY_ID', 'S3_SECRET_ACCESS_KEY'] as const;
  const missing = required.filter((name) => !env[name]);
  if (missing.length > 0) {
    throw new Error(`missing required environment variables: ${missing.join(', ')}`);
  }
  return {
    endpoint: env.S3_ENDPOINT!,
    region: env.S3_REGION ?? 'auto',
    bucket: env.S3_BUCKET!,
    accessKeyId: env.S3_ACCESS_KEY_ID!,
    secretAccessKey: env.S3_SECRET_ACCESS_KEY!,
    forcePathStyle: env.S3_FORCE_PATH_STYLE === 'true',
  };
}
