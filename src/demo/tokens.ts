/**
 * Demo tokens: a bearer token that is also the owner id, with a TTL and a quota.
 *
 * This is the signup half of the public demo. It is deliberately a tiny store, not an account
 * system: no email, no password, no profile — the token *is* the account, and it expires.
 */

import { DEMO_RULES, type DemoRules } from './quota.ts';

export interface DemoTokenRecord {
  /** Hashed at rest; the plaintext is returned once, at issuance. */
  readonly tokenHash: string;
  readonly owner: string;
  readonly issuedAt: string;
  readonly expiresAt: string;
  readonly artifactsPublished: number;
  readonly revoked: boolean;
}

export interface TokenStore {
  put(record: DemoTokenRecord): Promise<void>;
  get(tokenHash: string): Promise<DemoTokenRecord | null>;
  /** Token issuances from one address in the current day, for the rate limit. */
  issuedToday(ipHash: string): Promise<number>;
  recordIssued(ipHash: string): Promise<void>;
}

/** WebCrypto, not node:crypto: this module runs inside the demo worker too. */
async function sha256Hex(input: string): Promise<string> {
  const digest = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(input));
  return Array.from(new Uint8Array(digest), (b) => b.toString(16).padStart(2, '0')).join('');
}

export const hashToken = (token: string): Promise<string> => sha256Hex(token);
export const hashIp = (ip: string, salt: string): Promise<string> => sha256Hex(`${salt}:${ip}`);

export function randomToken(): string {
  const bytes = new Uint8Array(32);
  crypto.getRandomValues(bytes);
  return Array.from(bytes, (b) => b.toString(16).padStart(2, '0')).join('');
}

export interface DemoTokenService {
  issue(input: { ip: string; now: Date }): Promise<{ token: string; owner: string; expiresAt: string }>;
  authenticate(token: string, now: Date): Promise<DemoTokenRecord>;
  notePublished(tokenHash: string): Promise<void>;
}

export class DemoTokenError extends Error {
  readonly code: 'ip_quota' | 'expired' | 'unknown' | 'revoked';
  readonly retryAfter?: number;
  constructor(code: DemoTokenError['code'], message: string, retryAfter?: number) {
    super(message);
    this.code = code;
    if (retryAfter !== undefined) this.retryAfter = retryAfter;
  }
}

export function createDemoTokens(
  store: TokenStore,
  options: { readonly salt: string; readonly rules?: DemoRules },
): DemoTokenService {
  const rules = options.rules ?? DEMO_RULES;

  return {
    async issue({ ip, now }) {
      const ipHash = await hashIp(ip, options.salt);
      const used = await store.issuedToday(ipHash);
      if (used >= rules.tokensPerIpPerDay) {
        throw new DemoTokenError('ip_quota', `The demo issues ${rules.tokensPerIpPerDay} tokens per address per day`, 86_400);
      }

      const token = randomToken();
      const owner = `demo_${token.slice(0, 12)}`;
      const record: DemoTokenRecord = {
        tokenHash: await hashToken(token),
        owner,
        issuedAt: now.toISOString(),
        expiresAt: new Date(now.getTime() + rules.ttlDays * 86_400_000).toISOString(),
        artifactsPublished: 0,
        revoked: false,
      };
      await store.put(record);
      await store.recordIssued(ipHash);
      return { token, owner, expiresAt: record.expiresAt };
    },

    async authenticate(token, now) {
      const record = await store.get(await hashToken(token));
      if (!record) throw new DemoTokenError('unknown', 'That token is not recognised');
      if (record.revoked) throw new DemoTokenError('revoked', 'That token was revoked');
      if (new Date(record.expiresAt).getTime() <= now.getTime()) {
        throw new DemoTokenError('expired', `Demo tokens last ${rules.ttlDays} days`);
      }
      return record;
    },

    async notePublished(tokenHash) {
      const record = await store.get(tokenHash);
      if (!record) return;
      await store.put({ ...record, artifactsPublished: record.artifactsPublished + 1 });
    },
  };
}

/** In-memory store for tests and the local demo worker. */
export function memoryTokenStore(): TokenStore & { readonly records: Map<string, DemoTokenRecord> } {
  const records = new Map<string, DemoTokenRecord>();
  const daily = new Map<string, number>();
  return {
    records,
    async put(record) {
      records.set(record.tokenHash, record);
    },
    async get(tokenHash) {
      return records.get(tokenHash) ?? null;
    },
    async issuedToday(ipHash) {
      return daily.get(ipHash) ?? 0;
    },
    async recordIssued(ipHash) {
      daily.set(ipHash, (daily.get(ipHash) ?? 0) + 1);
    },
  };
}

/** KV-backed store for the deployed demo. Counters are per UTC day and self-expire. */
export function kvTokenStore(
  kv: {
    get(key: string): Promise<string | null>;
    put(key: string, value: string): Promise<void>;
  },
  dayKey: (now: Date) => string,
): TokenStore {
  return {
    async put(record) {
      await kv.put(`demo/token/${record.tokenHash}`, JSON.stringify(record));
    },
    async get(tokenHash) {
      const raw = await kv.get(`demo/token/${tokenHash}`);
      return raw ? (JSON.parse(raw) as DemoTokenRecord) : null;
    },
    async issuedToday(ipHash) {
      const raw = await kv.get(`demo/ip/${dayKey(new Date())}/${ipHash}`);
      return raw ? Number(raw) : 0;
    },
    async recordIssued(ipHash) {
      const key = `demo/ip/${dayKey(new Date())}/${ipHash}`;
      const raw = await kv.get(key);
      await kv.put(key, String((raw ? Number(raw) : 0) + 1));
    },
  };
}
