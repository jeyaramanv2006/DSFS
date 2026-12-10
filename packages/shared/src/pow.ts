/**
 * Proof-of-work used to make bulk anonymous uploads expensive. The client must
 * find a nonce such that SHA-256("<challenge>:<nonce>") starts with
 * `difficulty` zero bits. Each extra bit doubles the expected work.
 */

export function leadingZeroBits(digest: Uint8Array): number {
  let bits = 0;
  for (const byte of digest) {
    if (byte === 0) {
      bits += 8;
      continue;
    }
    return bits + Math.clz32(byte) - 24;
  }
  return bits;
}

export async function solveChallenge(
  challenge: string,
  difficulty: number,
  options: { signal?: AbortSignal; onProgress?: (attempts: number) => void } = {},
): Promise<string> {
  const encoder = new TextEncoder();
  const subtle = globalThis.crypto.subtle;
  const batch = 2048;
  for (let start = 0; ; start += batch) {
    if (options.signal?.aborted) throw new DOMException('Proof of work cancelled', 'AbortError');
    const digests = await Promise.all(Array.from({ length: batch }, (_, offset) =>
      subtle.digest('SHA-256', encoder.encode(`${challenge}:${start + offset}`))));
    for (let offset = 0; offset < batch; offset += 1) {
      if (leadingZeroBits(new Uint8Array(digests[offset])) >= difficulty) {
        return String(start + offset);
      }
    }
    options.onProgress?.(start + batch);
  }
}
