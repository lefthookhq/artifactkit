/**
 * "Would you pay for a hosted version?" — the demand signal, built before the product it might fund.
 *
 * Deliberately tiny: one row per vote, a counter per verdict, no account. It answers exactly one
 * question (is there pull for hosting?) and is thrown away when the answer is clear.
 */

export interface InterestVote {
  readonly verdict: 'yes' | 'maybe' | 'no';
  /** Free text, optional: what they would point at it, what they would pay. Never required. */
  readonly note?: string;
  readonly source?: string;
  readonly createdAt: string;
}

export interface InterestCounts {
  readonly yes: number;
  readonly maybe: number;
  readonly no: number;
}

export interface InterestStore {
  add(vote: InterestVote): Promise<void>;
  counts(): Promise<InterestCounts>;
}

const verdictOf = (value: unknown): InterestVote['verdict'] => {
  if (value === 'yes' || value === 'maybe' || value === 'no') return value;
  throw new Error('verdict must be yes, maybe or no');
};

export function memoryInterest(): InterestStore & { readonly votes: InterestVote[] } {
  const votes: InterestVote[] = [];
  return {
    votes,
    async add(vote) {
      votes.push(vote);
    },
    async counts() {
      const out = { yes: 0, maybe: 0, no: 0 };
      for (const vote of votes) out[vote.verdict]++;
      return out;
    },
  };
}

/** KV-backed: one key per vote (never lost to a race) and a counter per verdict for the read path. */
export function kvInterest(kv: {
  get(key: string): Promise<string | null>;
  put(key: string, value: string): Promise<void>;
}): InterestStore {
  return {
    async add(vote) {
      const id = crypto.randomUUID();
      await kv.put(`interest/vote/${vote.createdAt}/${id}`, JSON.stringify(vote));
      const key = `interest/count/${vote.verdict}`;
      const current = Number((await kv.get(key)) ?? 0);
      await kv.put(key, String(current + 1));
    },
    async counts() {
      const [yes, maybe, no] = await Promise.all(
        (['yes', 'maybe', 'no'] as const).map(async (verdict) => Number((await kv.get(`interest/count/${verdict}`)) ?? 0)),
      );
      return { yes: yes ?? 0, maybe: maybe ?? 0, no: no ?? 0 };
    },
  };
}

export interface InterestService {
  vote(input: { verdict: unknown; note?: unknown; source?: unknown }): Promise<{ counts: InterestCounts }>;
  counts(): Promise<InterestCounts>;
}

export function createInterest(store: InterestStore, options: { readonly now?: () => Date } = {}): InterestService {
  return {
    async vote(input) {
      const verdict = verdictOf(input.verdict);
      const note = typeof input.note === 'string' ? input.note.slice(0, 500) : undefined;
      const source = typeof input.source === 'string' ? input.source.slice(0, 80) : undefined;
      await store.add({
        verdict,
        ...(note ? { note } : {}),
        ...(source ? { source } : {}),
        createdAt: (options.now?.() ?? new Date()).toISOString(),
      });
      return { counts: await store.counts() };
    },
    counts: () => store.counts(),
  };
}
