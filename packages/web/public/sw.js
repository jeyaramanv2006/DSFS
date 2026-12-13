// Streams decrypted downloads to disk. The page sends decrypted chunks over a
// MessagePort; this worker answers a request to /__download/<id> with a
// streaming response so the browser saves it like a normal download, without
// holding the whole file in memory.
const pending = new Map();

self.addEventListener('install', () => self.skipWaiting());
self.addEventListener('activate', (event) => event.waitUntil(self.clients.claim()));

self.addEventListener('message', (event) => {
  const data = event.data || {};
  // Keep-alive pings extend the worker's lifetime during long downloads.
  if (data.type !== 'download') return;
  const port = event.ports[0];
  if (!port || typeof data.id !== 'string') return;

  const stream = new ReadableStream({
    start(controller) {
      port.onmessage = ({ data: message }) => {
        if (message === 'end') controller.close();
        else if (message === 'abort') controller.error(new Error('download aborted'));
        else controller.enqueue(new Uint8Array(message));
      };
    },
    cancel() {
      port.postMessage('cancelled');
    },
  });
  pending.set(data.id, { stream, fileName: data.fileName, size: data.size });
  port.postMessage('ready');
});

self.addEventListener('fetch', (event) => {
  const url = new URL(event.request.url);
  const match = url.pathname.match(/^\/__download\/([\w-]+)$/);
  if (!match || url.origin !== self.location.origin) return;
  const entry = pending.get(match[1]);
  if (!entry) return;
  pending.delete(match[1]);

  const headers = new Headers({
    'Content-Type': 'application/octet-stream',
    'Content-Disposition': `attachment; filename*=UTF-8''${encodeURIComponent(entry.fileName)}`,
    'X-Content-Type-Options': 'nosniff',
  });
  if (Number.isSafeInteger(entry.size)) headers.set('Content-Length', String(entry.size));
  event.respondWith(new Response(entry.stream, { headers }));
});
