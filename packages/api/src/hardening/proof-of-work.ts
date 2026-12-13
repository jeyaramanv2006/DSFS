import { createHash, createHmac, randomBytes, timingSafeEqual } from 'node:crypto';

export interface ProofOfWorkOptions {
  /** Required leading zero bits; 0 disables the check. */
  difficulty: number;
  /** How long a challenge may be used. */
  challengeTtlMs: number;
}

export interface ProofOfWorkSolution {
  challenge: string;
  nonce: string;
}

function leadingZeroBits(digest: Buffer): number {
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

/**
 * Stateless, HMAC-signed proof-of-work challenges. A challenge is
 * "<expiresAtMs>.<difficulty>.<random>.<signature>" and can be redeemed once.
 */
export class ProofOfWork {
  private readonly redeemed = new Map<string, number>();

  public constructor(private readonly key: Buffer, public readonly options: ProofOfWorkOptions) {}

  public get enabled(): boolean {
    return this.options.difficulty > 0;
  }

  public issue(now = Date.now()): { challenge: string; difficulty: number } {
    const payload = `${now + this.options.challengeTtlMs}.${this.options.difficulty}.${randomBytes(16).toString('hex')}`;
    return { challenge: `${payload}.${this.sign(payload)}`, difficulty: this.options.difficulty };
  }

  /** Verifies and consumes a solution. */
  public redeem(solution: unknown, now = Date.now()): boolean {
    if (!this.enabled) return true;
    if (typeof solution !== 'object' || solution === null) return false;
    const { challenge, nonce } = solution as Partial<ProofOfWorkSolution>;
    if (typeof challenge !== 'string' || typeof nonce !== 'string' || !/^\d{1,15}$/.test(nonce)) return false;

    const parts = challenge.split('.');
    if (parts.length !== 4) return false;
    const [expiresAt, difficulty, , signature] = parts;
    const payload = parts.slice(0, 3).join('.');
    const expected = Buffer.from(this.sign(payload), 'hex');
    const provided = Buffer.from(signature, 'hex');
    if (provided.length !== expected.length || !timingSafeEqual(provided, expected)) return false;
    if (Number(expiresAt) <= now || Number(difficulty) < this.options.difficulty) return false;

    const digest = createHash('sha256').update(`${challenge}:${nonce}`).digest();
    if (leadingZeroBits(digest) < Number(difficulty)) return false;

    this.prune(now);
    if (this.redeemed.has(challenge)) return false;
    this.redeemed.set(challenge, Number(expiresAt));
    return true;
  }

  private prune(now: number): void {
    for (const [challenge, expiresAt] of this.redeemed) {
      if (expiresAt <= now) this.redeemed.delete(challenge);
    }
  }

  private sign(payload: string): string {
    return createHmac('sha256', this.key).update(payload).digest('hex');
  }
}
