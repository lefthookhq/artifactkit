/**
 * The capability registry: what a page may declare, what each one needs, and the three gestures a
 * publisher uses to change the set (ADR 0007).
 *
 *   omit `capabilities`      carry the stored set forward
 *   `capabilities: {}`       clear it
 *   non-empty                the full new set (not a merge)
 *
 * Validation lives here, not in an adapter, so an agent that declares a capability wrong is told in
 * words it can act on whichever surface (MCP, REST, CLI) it used.
 */

import { invalid } from '../errors.ts';
import { USER_SCOPES, type UserScope } from '../principal.ts';
import type { Level } from '../level/level.ts';
import { validateRules, type DbRule } from '../db/rules.ts';
import { validateRoomConfig } from '../room/room.ts';
import { validateSampleConfig } from '../sample/sample.ts';
import { validateMcpConfig } from '../tools/tools.ts';

/** The Claude runtime contract this kit targets. Recorded in artifact metadata as the `contract` pin. */
export const CONTRACT = 'claude-0.2.75';
export const SUPPORTED_CONTRACTS: readonly string[] = [CONTRACT];

export type CapabilityStatus = 'served' | 'planned';

export interface CapabilityDescriptor {
  readonly name: string;
  /** Other spellings that resolve to this capability (`self` is the former name of `artifact`). */
  readonly aliases: readonly string[];
  /** `planned` names are part of Claude's contract that this kit does not serve yet; publishing one is refused. */
  readonly status: CapabilityStatus;
  /** The lowest level that can run the capability at all; below it `claude.use` yields null. */
  readonly minLevel: Level;
  /** Its mutating operations need `admin` or above (publishing a version, uploading assets). */
  readonly writerOnly: boolean;
  /** Works for a page that never declared it (`user`: isOwner, canEdit, can). */
  readonly alwaysServed: boolean;
  /** Runs in the viewer chrome with no server call (`downloads`). */
  readonly chromeOnly: boolean;
  /** Needs an identified principal; an anonymous visitor gets null. */
  readonly requiresPrincipal: boolean;
  /** Offered only to members: not anonymous, not a guest (`dictation`: "viewers outside the org are never offered it"). */
  readonly requiresMember?: boolean;
  /**
   * An artifact that declares it can never be shared by public link: it reaches bytes, files, a model or a tool
   * server through the host's credentials (`assets`, `files`, `sample`, `mcp`). The one source of truth for the rule;
   * `domain/capability/visibility.ts` reads it.
   */
  readonly neverPublic?: boolean;
  readonly summary: string;
  /** Validate and normalise a declared config. Throws `invalid`. */
  validate(config: unknown): Record<string, unknown>;
}

const isObject = (v: unknown): v is Record<string, unknown> => typeof v === 'object' && v !== null && !Array.isArray(v);

function exact(name: string, config: unknown, allowed: readonly string[]): Record<string, unknown> {
  if (!isObject(config)) throw invalid(`capabilities.${name} is an object (use {} for the defaults)`);
  for (const key of Object.keys(config)) {
    if (!allowed.includes(key)) {
      throw invalid(
        `capabilities.${name} has an unknown option "${key}". ${allowed.length === 0 ? `${name} takes no options; declare it as {}.` : `Options: ${allowed.join(', ')}.`}`,
      );
    }
  }
  return config;
}

const none = (name: string) => (config: unknown) => exact(name, config, []);

const DESCRIPTORS: readonly CapabilityDescriptor[] = [
  {
    name: 'user',
    aliases: [],
    status: 'served',
    minLevel: 'view',
    writerOnly: false,
    alwaysServed: true,
    chromeOnly: false,
    requiresPrincipal: false,
    summary: 'who is viewing: isOwner, canEdit, can, and with scopes id, me, profiles, search',
    validate(config) {
      const c = exact('user', config, ['scopes']);
      if (c.scopes === undefined) return {};
      if (!Array.isArray(c.scopes)) throw invalid('capabilities.user.scopes is an array of "profile" and/or "email"');
      for (const scope of c.scopes) {
        if (!USER_SCOPES.includes(scope as UserScope)) {
          throw invalid(`capabilities.user.scopes has "${String(scope)}"; the scopes are ${USER_SCOPES.join(', ')}`);
        }
      }
      return { scopes: [...new Set(c.scopes as UserScope[])] };
    },
  },
  {
    name: 'db',
    aliases: [],
    status: 'served',
    minLevel: 'view',
    writerOnly: false,
    alwaysServed: false,
    chromeOnly: false,
    requiresPrincipal: true,
    summary: 'documents and collections with live snapshots and per-path rules',
    validate(config) {
      const c = exact('db', config, ['rules']);
      if (c.rules === undefined) return {};
      const rules: DbRule[] = validateRules(c.rules);
      return { rules };
    },
  },
  {
    name: 'artifact',
    aliases: ['self'],
    status: 'served',
    minLevel: 'admin',
    writerOnly: true,
    alwaysServed: false,
    chromeOnly: false,
    requiresPrincipal: true,
    summary: 'the page republishes itself (publish); writers only',
    validate: none('artifact'),
  },
  {
    name: 'comments',
    aliases: [],
    status: 'served',
    minLevel: 'view',
    writerOnly: false,
    alwaysServed: false,
    chromeOnly: false,
    requiresPrincipal: false,
    summary: 'open the shell composer, anchor to an element, custom anchors',
    validate(config) {
      const c = exact('comments', config, ['composer_only']);
      if (c.composer_only !== undefined && typeof c.composer_only !== 'boolean') throw invalid('capabilities.comments.composer_only is true or false');
      return c.composer_only === undefined ? {} : { composer_only: c.composer_only };
    },
  },
  {
    name: 'permissions',
    aliases: [],
    status: 'served',
    minLevel: 'view',
    writerOnly: false,
    alwaysServed: true,
    chromeOnly: false,
    requiresPrincipal: false,
    summary: "read and request this page's consent per capability",
    validate: none('permissions'),
  },
  {
    name: 'downloads',
    aliases: [],
    status: 'served',
    minLevel: 'view',
    writerOnly: false,
    alwaysServed: false,
    chromeOnly: true,
    requiresPrincipal: false,
    summary: 'offer a generated file; the viewer confirms in the chrome',
    validate: none('downloads'),
  },
  {
    name: 'assets',
    aliases: [],
    status: 'served',
    // Writer-only, like Claude: a viewer below `admin` resolves null and still sees the images
    // (the blob route needs no capability), they just cannot upload or delete.
    minLevel: 'admin',
    writerOnly: true,
    alwaysServed: false,
    chromeOnly: false,
    requiresPrincipal: true,
    neverPublic: true,
    summary: 'store images, SVG, video, PDF, fonts and text files for the artifact; served at /_blob/<id>',
    validate: none('assets'),
  },
  {
    name: 'files',
    aliases: [],
    status: 'served',
    minLevel: 'view',
    writerOnly: false,
    alwaysServed: false,
    chromeOnly: false,
    requiresPrincipal: true,
    neverPublic: true,
    summary: 'read-only list/read/download of a host-registered file source, as the viewer',
    validate(config) {
      // Claude names the source `project`; this kit calls it `source`. Either is accepted and stored as `source`.
      const c = exact('files', config, ['source', 'project']);
      const name = c.source ?? c.project;
      if (c.source !== undefined && c.project !== undefined && c.source !== c.project) {
        throw invalid('capabilities.files names its source twice ("source" and "project") with different values; use "source"');
      }
      if (typeof name !== 'string' || !/^[A-Za-z0-9][A-Za-z0-9_.-]{0,63}$/.test(name)) {
        throw invalid('capabilities.files.source is the name of a file source the host registered, like { "source": "project-docs" }');
      }
      return { source: name };
    },
  },
  {
    name: 'room',
    aliases: [],
    status: 'served',
    minLevel: 'view',
    writerOnly: false,
    alwaysServed: false,
    chromeOnly: false,
    requiresPrincipal: true,
    summary: 'realtime moments and presence for everyone viewing now; topic sends are level-gated',
    validate: validateRoomConfig,
  },
  {
    name: 'sample',
    aliases: [],
    status: 'served',
    minLevel: 'interact',
    writerOnly: false,
    alwaysServed: false,
    chromeOnly: false,
    requiresPrincipal: true,
    neverPublic: true,
    summary: 'ask a model from the page, streaming, with page-supplied tools; needs a Sampler on the host',
    validate: validateSampleConfig,
  },
  {
    name: 'mcp',
    aliases: [],
    status: 'served',
    minLevel: 'interact',
    writerOnly: false,
    alwaysServed: false,
    chromeOnly: false,
    requiresPrincipal: true,
    neverPublic: true,
    summary: "call tools on servers the host registered and the page's manifest allows (owner-held credentials)",
    validate: validateMcpConfig,
  },
  {
    name: 'dictation',
    aliases: [],
    status: 'served',
    minLevel: 'view',
    writerOnly: false,
    alwaysServed: false,
    chromeOnly: true,
    requiresPrincipal: true,
    requiresMember: true,
    summary: 'speech to text into the page, run by the viewer chrome; not offered to guests',
    validate: none('dictation'),
  },
];

const BY_NAME = new Map<string, CapabilityDescriptor>();
for (const d of DESCRIPTORS) {
  BY_NAME.set(d.name, d);
  for (const alias of d.aliases) BY_NAME.set(alias, d);
}

export const listCapabilities = (): readonly CapabilityDescriptor[] => DESCRIPTORS;

/** Resolve a name or alias to its descriptor; undefined for an unknown name (`claude.use` yields null). */
export const describeCapability = (name: string): CapabilityDescriptor | undefined => BY_NAME.get(name);

/** Canonical name for a spelling, or the input untouched when unknown. */
export const canonicalName = (name: string): string => BY_NAME.get(name)?.name ?? name;

/** The declared names whose descriptor says `neverPublic`, in declaration order. */
export function publicShareBlockedBy(capabilities: DeclaredCapabilities | undefined): string[] {
  const out: string[] = [];
  for (const name of Object.keys(capabilities ?? {})) {
    const d = BY_NAME.get(name);
    if (d?.neverPublic) out.push(d.name);
  }
  return out;
}

/** Every capability name that keeps a declaring page off a public link. */
export const neverPublicNames = (): string[] => DESCRIPTORS.filter((d) => d.neverPublic).map((d) => d.name);

function distance(a: string, b: string): number {
  const row = Array.from({ length: b.length + 1 }, (_, i) => i);
  for (let i = 1; i <= a.length; i++) {
    let prev = row[0] ?? 0;
    row[0] = i;
    for (let j = 1; j <= b.length; j++) {
      const tmp = row[j] ?? 0;
      row[j] = Math.min((row[j] ?? 0) + 1, (row[j - 1] ?? 0) + 1, prev + (a[i - 1] === b[j - 1] ? 0 : 1));
      prev = tmp;
    }
  }
  return row[b.length] ?? 0;
}

export type DeclaredCapabilities = Record<string, Record<string, unknown>>;

export interface Declaration {
  readonly capabilities: DeclaredCapabilities;
  readonly contract: string | null;
}

/**
 * A `planned` descriptor is part of Claude's contract that this kit does not serve yet; declaring it is refused
 * rather than letting the page silently get null. Every name is served at the moment (Tier 3 landed), so the
 * mechanism stays for the next contract bump and is covered by a test over a synthetic descriptor.
 */
export function assertServed(name: string, descriptor: Pick<CapabilityDescriptor, 'status'>): void {
  if (descriptor.status !== 'planned') return;
  throw invalid(
    `Capability "${name}" is part of the Claude runtime contract (${CONTRACT}) but this kit does not serve it yet, ` +
      'so a page that declared it would silently get null. Remove it, or publish where it is served.',
    { name },
  );
}

/** Validate a full declared set. Names are canonicalised, so `self` is stored as `artifact`. */
export function validateCapabilities(input: unknown): DeclaredCapabilities {
  if (!isObject(input)) {
    throw invalid('capabilities is an object like { "db": {}, "user": { "scopes": ["profile"] } }; use {} to clear the set');
  }
  const out: DeclaredCapabilities = {};
  for (const [name, config] of Object.entries(input)) {
    const descriptor = describeCapability(name);
    if (!descriptor) {
      const served = DESCRIPTORS.filter((d) => d.status === 'served').map((d) => d.name);
      const near = [...BY_NAME.keys()].find((known) => distance(known, name.toLowerCase()) <= 2);
      throw invalid(`Unknown capability "${name}". ${near ? `Did you mean "${near}"? ` : ''}This kit serves: ${served.join(', ')}.`, {
        name,
        served,
      });
    }
    assertServed(name, descriptor);
    if (out[descriptor.name] !== undefined) {
      throw invalid(`"${name}" and "${descriptor.name}" are the same capability; declare it once`, { name });
    }
    out[descriptor.name] = descriptor.validate(config);
  }
  return out;
}

export function validateContract(pin: unknown): string {
  if (pin === 'latest') return CONTRACT;
  if (typeof pin !== 'string' || !SUPPORTED_CONTRACTS.includes(pin)) {
    throw invalid(`Unknown contract "${String(pin)}". This kit targets ${SUPPORTED_CONTRACTS.join(', ')} (or "latest").`, {
      supported: SUPPORTED_CONTRACTS,
    });
  }
  return pin;
}

/**
 * Apply the three gestures against what is stored. `undefined` carries forward, an empty object clears,
 * a non-empty object replaces. The same rule applies to `contract` (omit keeps; a value re-pins).
 */
export function mergeDeclaration(
  stored: Declaration,
  input: { readonly capabilities?: unknown; readonly contract?: unknown },
): Declaration {
  const capabilities = input.capabilities === undefined ? stored.capabilities : validateCapabilities(input.capabilities);
  const contract = input.contract === undefined ? stored.contract : validateContract(input.contract);
  return { capabilities, contract };
}

export const EMPTY_DECLARATION: Declaration = { capabilities: {}, contract: null };

export const declarationOf = (meta: {
  capabilities?: DeclaredCapabilities | undefined;
  contract?: string | null | undefined;
}): Declaration => ({
  capabilities: meta.capabilities ?? {},
  contract: meta.contract ?? null,
});
