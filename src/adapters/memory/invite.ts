/**
 * The reference `InviteStore`: single process, immediately consistent, and the store the conformance
 * tests are written against first.
 *
 * It keeps two maps, not one, because the two lookups are different: an invite is found by its
 * credential's digest when a page is served, and by artifact (newest first) when an owner looks at who
 * they wrote to. A linear scan on every read would be fine for a demo and wrong for a deck with a
 * thousand readers.
 */

import type { InviteRecord } from '../../domain/invite.ts';
import type { InviteStore, MarkEngagementInput, RecordInviteInput, RecordViewInput } from '../../ports/invite-store.ts';

let counter = 0;

export interface MemoryInviteStore extends InviteStore {
  /** Test/debug: every read recorded, including ones attributed to nobody. */
  readonly views: readonly { readonly artifactId: string; readonly tokenHash: string | null; readonly source: string; readonly at: string; readonly email: string | null }[];
}

export function createMemoryInviteStore(now: () => Date = () => new Date()): MemoryInviteStore {
  const byHash = new Map<string, InviteRecord>();
  const byArtifact = new Map<string, string[]>();
  const views: { artifactId: string; tokenHash: string | null; source: string; at: string; email: string | null }[] = [];

  const replace = (record: InviteRecord): void => {
    byHash.set(record.tokenHash, record);
    const order = byArtifact.get(record.artifactId) ?? [];
    const at = order.indexOf(record.tokenHash);
    if (at === -1) order.unshift(record.tokenHash);
    byArtifact.set(record.artifactId, order);
  };

  return {
    views,

    async record(input: RecordInviteInput) {
      // The same digest is the same link: a resend is not a second invite.
      const existing = byHash.get(input.tokenHash);
      if (existing) return null;
      const sentAt = input.sentAt ?? now().toISOString();
      const record: InviteRecord = {
        inviteId: `inv_${(counter += 1).toString(36)}${Math.random().toString(36).slice(2, 8)}`,
        artifactId: input.artifactId,
        email: input.email,
        role: input.role,
        tokenHash: input.tokenHash,
        sentAt,
        expiresAt: input.expiresAt,
        openedAt: null,
        clickedAt: null,
        viewCount: 0,
        lastViewAt: null,
      };
      replace(record);
      return record;
    },

    async removeArtifact(artifactId) {
      const order = byArtifact.get(artifactId) ?? [];
      for (const hash of order) byHash.delete(hash);
      byArtifact.delete(artifactId);
      for (let i = views.length - 1; i >= 0; i--) if (views[i]!.artifactId === artifactId) views.splice(i, 1);
      return order.length;
    },

    async removePerson(email) {
      const address = email.toLowerCase();
      const hashes = new Set([...byHash.values()].filter((row) => row.email.toLowerCase() === address).map((row) => row.tokenHash));
      let removed = hashes.size;
      for (const hash of hashes) byHash.delete(hash);
      for (const [artifactId, order] of byArtifact) byArtifact.set(artifactId, order.filter((hash) => !hashes.has(hash)));
      for (let i = views.length - 1; i >= 0; i--) {
        const view = views[i]!;
        if (view.email?.toLowerCase() !== address && !(view.tokenHash && hashes.has(view.tokenHash))) continue;
        views.splice(i, 1);
        removed++;
      }
      return removed;
    },

    async byTokenHash(tokenHash) {
      return byHash.get(tokenHash) ?? null;
    },

    async list(artifactId, options) {
      const order = byArtifact.get(artifactId) ?? [];
      const rows = order
        .map((hash) => byHash.get(hash))
        .filter((row): row is InviteRecord => Boolean(row))
        .filter((row) => (options?.email ? row.email === options.email : true));
      return rows.slice(0, options?.limit ?? 50);
    },

    async recordView(input: RecordViewInput) {
      const at = input.at ?? now().toISOString();
      const invite = input.tokenHash ? byHash.get(input.tokenHash) : undefined;
      views.push({ artifactId: input.artifactId, tokenHash: input.tokenHash, source: input.source, at, email: invite?.email ?? null });
      // A view with no invite is still a view; it simply names nobody.
      if (!invite) return;
      replace({ ...invite, viewCount: invite.viewCount + 1, lastViewAt: at });
    },

    async markEngagement(input: MarkEngagementInput) {
      const candidates = (byArtifact.get(input.artifactId ?? '') ?? [])
        .map((hash) => byHash.get(hash))
        .filter((row): row is InviteRecord => Boolean(row));
      const pool = input.artifactId
        ? candidates
        : [...byHash.values()].sort((a, b) => b.sentAt.localeCompare(a.sentAt));
      const invite = pool.find((row) => row.email === input.email);
      if (!invite) return false;
      // First of each kind wins: a retry, or a fourth open, must not move history later.
      const next: InviteRecord = {
        ...invite,
        openedAt: input.kind === 'opened' ? (invite.openedAt ?? input.at) : invite.openedAt,
        clickedAt: input.kind === 'clicked' ? (invite.clickedAt ?? input.at) : invite.clickedAt,
      };
      replace(next);
      return true;
    },
  };
}
