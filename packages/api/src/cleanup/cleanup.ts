import type { MetadataDatabase } from '../db/database.js';
import { transferPrefix, type BlobStore } from '../storage/blob-store.js';

export interface SweepReport {
  deleted: number;
  failed: number;
}

/**
 * Deletes expired, consumed and abandoned transfers: objects first, then the
 * metadata row. A transfer whose objects could not be deleted stays in
 * DELETING and is retried on the next sweep.
 */
export class ExpirationSweeper {
  private running = false;

  public constructor(
    private readonly database: MetadataDatabase,
    private readonly blobs: BlobStore,
    private readonly options: { downloadGraceMs: number; staleUploadMs: number },
  ) {}

  public async sweep(now = new Date()): Promise<SweepReport> {
    if (this.running) return { deleted: 0, failed: 0 };
    this.running = true;
    try {
      const claimed = this.database.claimDeletable(now, this.options.downloadGraceMs, this.options.staleUploadMs);
      let deleted = 0;
      let failed = 0;
      for (const transfer of claimed) {
        try {
          await this.blobs.deletePrefix(transferPrefix(transfer.file_id));
          this.database.deleteTransfer(transfer.file_id);
          deleted += 1;
        } catch {
          failed += 1;
        }
      }
      return { deleted, failed };
    } finally {
      this.running = false;
    }
  }

  public start(intervalMs: number, onError: (error: unknown) => void = () => {}): () => void {
    const timer = setInterval(() => {
      this.sweep().catch(onError);
    }, intervalMs);
    timer.unref();
    return () => clearInterval(timer);
  }
}
