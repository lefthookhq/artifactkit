/**
 * The public demo's guard rails, as pure policy.
 *
 * A public artifact server is an abuse target, so every limit here exists for a reason:
 *
 *   artifactsPerToken: 1     one page per signup — enough to try it, useless as free hosting
 *   versionsPerArtifact: 5   iteration is the point, but a rotating image host is not
 *   maxBytes: 256 KB         half the self-hosted default; demo pages are small pages
 *   ttlDays: 7               nothing permanent; the demo is a trial, not a product tier
 *   tokensPerIpPerDay: 2     a person can retry once; a script cannot farm tokens cheaply
 *
 * The demo also runs on its own host (`demo-artifacts.artifactkit.dev`) so that anything nasty a
 * stranger publishes never sits on the canonical domain's reputation.
 */

export interface DemoRules {
  readonly artifactsPerToken: number;
  readonly versionsPerArtifact: number;
  readonly maxBytes: number;
  readonly ttlDays: number;
  readonly tokensPerIpPerDay: number;
}

export const DEMO_RULES: DemoRules = {
  artifactsPerToken: 1,
  versionsPerArtifact: 5,
  maxBytes: 256 * 1024,
  ttlDays: 7,
  tokensPerIpPerDay: 2,
};

export type Denial =
  | { readonly ok: false; readonly reason: 'artifact_quota'; readonly message: string }
  | { readonly ok: false; readonly reason: 'version_quota'; readonly message: string }
  | { readonly ok: false; readonly reason: 'too_large'; readonly message: string }
  | { readonly ok: false; readonly reason: 'ip_quota'; readonly message: string; readonly retryAfter: number };

export type Decision = { readonly ok: true } | Denial;

const allow: Decision = { ok: true };

/** Called before a token is minted: has this caller already used their daily allowance? */
export function canIssueToken(issuedTodayFromIp: number, rules: DemoRules = DEMO_RULES): Decision {
  if (issuedTodayFromIp >= rules.tokensPerIpPerDay) {
    return {
      ok: false,
      reason: 'ip_quota',
      message: `The demo issues ${rules.tokensPerIpPerDay} tokens per address per day. Try again tomorrow, or self-host: https://artifactkit.dev`,
      retryAfter: 86_400,
    };
  }
  return allow;
}

/** Called on publish: quotas are per token, and the byte limit is the demo's own. */
export function canPublish(
  usage: { readonly artifacts: number; readonly bytes: number },
  rules: DemoRules = DEMO_RULES,
): Decision {
  if (usage.artifacts >= rules.artifactsPerToken) {
    return {
      ok: false,
      reason: 'artifact_quota',
      message: `The public demo holds ${rules.artifactsPerToken} artifact per token. Publish over it, or self-host to keep more.`,
    };
  }
  if (usage.bytes > rules.maxBytes) {
    return {
      ok: false,
      reason: 'too_large',
      message: `Demo pages are capped at ${Math.floor(rules.maxBytes / 1024)} KB.`,
    };
  }
  return allow;
}

/** Called on update: gerrymandering one artifact into a hundred versions is still hosting. */
export function canUpdate(versions: number, rules: DemoRules = DEMO_RULES): Decision {
  if (versions >= rules.versionsPerArtifact) {
    return {
      ok: false,
      reason: 'version_quota',
      message: `The demo allows ${rules.versionsPerArtifact} versions per artifact.`,
    };
  }
  return allow;
}

/** The window a token lives in, in seconds. Past it, the artifact stops resolving. */
export const expiryFrom = (now: Date, rules: DemoRules = DEMO_RULES): Date =>
  new Date(now.getTime() + rules.ttlDays * 86_400_000);
