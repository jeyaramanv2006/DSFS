/**
 * Destinations for decrypted downloads. Chunks are written in order, so large
 * files never have to fit in memory when a streaming sink is available.
 */
export interface DownloadSink {
  write(chunk: Uint8Array): Promise<void>;
  close(): Promise<void>;
  abort(): Promise<void>;
}

/** Largest file the in-memory fallback will attempt. */
export const MEMORY_SINK_LIMIT_BYTES = 512 * 1024 * 1024;

interface SaveFilePickerWindow {
  showSaveFilePicker?: (options: { suggestedName: string }) => Promise<{
    createWritable(): Promise<{ write(data: Uint8Array): Promise<void>; close(): Promise<void>; abort(): Promise<void> }>;
  }>;
}

export function registerDownloadWorker(): void {
  if (typeof navigator === 'undefined' || !('serviceWorker' in navigator) || !window.isSecureContext) return;
  navigator.serviceWorker.register('/sw.js').catch(() => {
    // Streaming is an enhancement; other sinks are used without it.
  });
}

/** Streams through the service worker as a regular browser download. */
async function createServiceWorkerSink(worker: ServiceWorker, fileName: string, size: number): Promise<DownloadSink> {
  const channel = new MessageChannel();
  const id = crypto.randomUUID();
  const ready = new Promise<void>((resolve, reject) => {
    const timer = window.setTimeout(() => reject(new Error('download worker did not respond')), 3000);
    channel.port1.onmessage = ({ data }) => {
      if (data === 'ready') {
        window.clearTimeout(timer);
        resolve();
      }
    };
  });
  worker.postMessage({ type: 'download', id, fileName, size }, [channel.port2]);
  await ready;

  let cancelled = false;
  channel.port1.onmessage = ({ data }) => {
    if (data === 'cancelled') cancelled = true;
  };
  const iframe = document.createElement('iframe');
  iframe.hidden = true;
  iframe.src = `/__download/${id}`;
  document.body.appendChild(iframe);
  const keepAlive = window.setInterval(() => worker.postMessage({ type: 'ping' }), 10_000);
  const cleanup = () => {
    window.clearInterval(keepAlive);
    window.setTimeout(() => iframe.remove(), 60_000);
  };

  return {
    async write(chunk) {
      if (cancelled) throw new DOMException('Download cancelled', 'AbortError');
      const copy = chunk.slice().buffer;
      channel.port1.postMessage(copy, [copy]);
    },
    async close() {
      channel.port1.postMessage('end');
      cleanup();
    },
    async abort() {
      channel.port1.postMessage('abort');
      cleanup();
    },
  };
}

/** Holds the whole file in memory, then saves it. Last resort for small files. */
function createMemorySink(fileName: string): DownloadSink {
  const parts: Uint8Array[] = [];
  return {
    async write(chunk) {
      parts.push(chunk);
    },
    async close() {
      const url = URL.createObjectURL(new Blob(parts as BlobPart[]));
      const anchor = document.createElement('a');
      anchor.href = url;
      anchor.download = fileName;
      anchor.click();
      // Revoking immediately can cancel the save in Firefox and Safari.
      window.setTimeout(() => URL.revokeObjectURL(url), 60_000);
    },
    async abort() {
      parts.length = 0;
    },
  };
}

/**
 * Picks the best way to save a download. Must be called directly from a user
 * gesture (click handler) before any other await, because the save-file
 * picker requires transient user activation.
 */
export async function openDownloadSink(fileName: string, size: number): Promise<DownloadSink> {
  const worker = typeof navigator !== 'undefined' && 'serviceWorker' in navigator
    ? navigator.serviceWorker.controller
    : null;
  const picker = (window as unknown as SaveFilePickerWindow).showSaveFilePicker;

  if (!worker && picker) {
    const handle = await picker.call(window, { suggestedName: fileName });
    const writable = await handle.createWritable();
    return {
      write: (chunk) => writable.write(chunk),
      close: () => writable.close(),
      abort: () => writable.abort(),
    };
  }
  if (worker) {
    try {
      return await createServiceWorkerSink(worker, fileName, size);
    } catch {
      // Fall through to the in-memory sink.
    }
  }
  if (size > MEMORY_SINK_LIMIT_BYTES) {
    throw new Error('This browser cannot save files this large. Try a recent Chrome, Edge or Firefox.');
  }
  return createMemorySink(fileName);
}
