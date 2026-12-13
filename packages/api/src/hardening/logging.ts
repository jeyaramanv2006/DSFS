export const REDACTED_LOG_PATHS = [
  'req.headers.authorization',
  'req.body.authToken',
  'req.body.uploadToken',
  'res.body.uploadToken',
];

/** Replace transfer ids in a URL so logs cannot link requests to a transfer. */
export function anonymizeUrl(url: string): string {
  return url.split('?')[0].replace(/[a-f0-9]{32}/gi, ':id');
}

/**
 * Request logs keep only the method and an anonymized path: no IP address,
 * port, host, user agent, query string or transfer id.
 */
export function createLoggerOptions() {
  return {
    level: process.env.LOG_LEVEL ?? 'info',
    redact: { paths: REDACTED_LOG_PATHS, remove: true },
    serializers: {
      req(request: { method: string; url: string }) {
        return { method: request.method, url: anonymizeUrl(request.url) };
      },
    },
  };
}
