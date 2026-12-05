/**
 * `db` access rules: `[{ path, read, write }]`, keyed on the viewer's LEVEL.
 *
 * The model, because it is easy to get subtly wrong:
 *  - a rule applies to its path and everything below; a deeper rule overrides, and a level left unset
 *    inherits from the nearest rule above. The root defaults to read `view`, write `interact`.
 *  - writing implies reading: a rule's write level is never below its read level.
 *  - `view` only ever widens reads. Nobody at `view` writes, whatever a rule says.
 *  - a path ending in `/{self}` names each viewer's OWN subtree under that prefix. Nobody else, the
 *    owner included, sees a sibling's subtree unless a rule declared AT the prefix opens it. The one
 *    implicit instance is `data/users/{self}`.
 *  - the owner meets every level, so levels never limit the owner. Only `{self}` privacy does.
 *  - a person with no id has no data at all.
 */

import { invalid } from '../errors.ts';
import { LEVELS, atLeast, isLevel, levelRank, type Level } from '../level/level.ts';
import { parseSegments } from './path.ts';

export interface DbRule {
  readonly path: string;
  readonly read?: Level;
  readonly write?: Level;
}

export const MAX_RULES = 64;
export const SELF = '{self}';
const ROOT_DEFAULT = { read: 'view', write: 'interact' } as const satisfies { read: Level; write: Level };
/** The private-per-viewer prefix that exists even when no rule says so. */
const IMPLICIT_SELF_PREFIXES: readonly (readonly string[])[] = [['data', 'users']];

export interface ViewerRef {
  readonly id: string | null;
  readonly level: Level;
}

interface ParsedRule {
  readonly rule: DbRule;
  /** Segments before `{self}`, or the whole path when there is none. */
  readonly prefix: readonly string[];
  readonly self: boolean;
}

function parseRule(rule: DbRule): ParsedRule {
  const raw = rule.path.replace(/^\/+|\/+$/g, '');
  const parts = raw === '' ? [] : raw.split('/');
  const selfAt = parts.indexOf(SELF);
  if (selfAt !== -1 && selfAt !== parts.length - 1) {
    throw invalid(`db rule path "${rule.path}": {self} must be the last segment (e.g. data/users/{self})`, { path: rule.path });
  }
  const self = selfAt !== -1;
  const prefix = self ? parts.slice(0, -1) : parts;
  parseSegments(prefix.join('/')); // path grammar, with a message that names the path
  return { rule, prefix, self };
}

/** Publish-time validation. Returns normalised rules or throws a refusal an agent can act on. */
export function validateRules(raw: unknown): DbRule[] {
  if (!Array.isArray(raw)) throw invalid('db.rules is an array of { path, read?, write? }');
  if (raw.length > MAX_RULES) throw invalid(`db.rules has at most ${MAX_RULES} rules; this has ${raw.length}`);
  const rules: DbRule[] = [];
  const seen = new Set<string>();
  for (const [i, entry] of raw.entries()) {
    if (typeof entry !== 'object' || entry === null || Array.isArray(entry)) throw invalid(`db.rules[${i}] must be an object { path, read?, write? }`);
    const e = entry as Record<string, unknown>;
    for (const key of Object.keys(e)) {
      if (key !== 'path' && key !== 'read' && key !== 'write') throw invalid(`db.rules[${i}] has an unknown key "${key}"; use path, read, write`);
    }
    if (typeof e.path !== 'string') throw invalid(`db.rules[${i}].path is a string ("" is the root)`);
    for (const key of ['read', 'write'] as const) {
      if (e[key] !== undefined && !isLevel(e[key])) {
        throw invalid(`db.rules[${i}].${key} is "${String(e[key])}"; levels are ${LEVELS.join(', ')}`);
      }
    }
    const rule: DbRule = {
      path: e.path.replace(/^\/+|\/+$/g, ''),
      ...(e.read === undefined ? {} : { read: e.read as Level }),
      ...(e.write === undefined ? {} : { write: e.write as Level }),
    };
    if (rule.read === undefined && rule.write === undefined) {
      throw invalid(`db.rules[${i}] ("${rule.path}") sets neither read nor write, so it would change nothing`);
    }
    if (rule.read !== undefined && rule.write !== undefined && levelRank(rule.write) < levelRank(rule.read)) {
      throw invalid(
        `db.rules[${i}] ("${rule.path}") has write "${rule.write}" below read "${rule.read}"; writing implies reading, so raise write or lower read`,
      );
    }
    parseRule(rule);
    if (seen.has(rule.path)) throw invalid(`db.rules has "${rule.path}" twice; merge them into one rule`);
    seen.add(rule.path);
    rules.push(rule);
  }
  for (const { rule, prefix, self } of rules.map(parseRule)) {
    if (!self) continue;
    const at = rules.find((other) => other.path === prefix.join('/'));
    if (at && (at.read === undefined || at.write === undefined)) {
      throw invalid(
        `db rule "${at.path}" sits at the prefix of "${rule.path}", so it must set BOTH read and write; ` +
          'it decides what people can see of each other\'s subtrees',
      );
    }
  }
  return rules;
}

const startsWith = (segments: readonly string[], prefix: readonly string[]) => prefix.every((part, i) => segments[i] === part);

function selfPrefixes(rules: readonly ParsedRule[]): (readonly string[])[] {
  const out = [...IMPLICIT_SELF_PREFIXES];
  for (const parsed of rules) {
    if (parsed.self && !out.some((p) => p.join('/') === parsed.prefix.join('/'))) out.push(parsed.prefix);
  }
  return out;
}

/** `me` as the segment right after a `{self}` prefix means the caller. */
export function resolveMe(rules: readonly DbRule[], segments: readonly string[], viewerId: string | null): string[] {
  if (viewerId === null) return [...segments];
  const prefixes = selfPrefixes(rules.map(parseRule));
  const out = [...segments];
  for (const prefix of prefixes) {
    if (startsWith(out, prefix) && out[prefix.length] === 'me') out[prefix.length] = viewerId;
  }
  return out;
}

export interface Access {
  readonly read: boolean;
  readonly write: boolean;
}

const NONE: Access = { read: false, write: false };

export function accessFor(rules: readonly DbRule[], segments: readonly string[], viewer: ViewerRef): Access {
  if (viewer.id === null) return NONE;
  const parsed = rules.map(parseRule);

  // Someone else's `{self}` subtree: closed unless a rule at the prefix opens it, at that rule's levels.
  for (const prefix of selfPrefixes(parsed)) {
    if (!startsWith(segments, prefix) || segments.length <= prefix.length) continue;
    if (segments[prefix.length] === viewer.id) continue;
    const opener = parsed.find((p) => !p.self && p.prefix.join('/') === prefix.join('/'));
    if (!opener || opener.rule.read === undefined || opener.rule.write === undefined) return NONE;
    return meet(viewer.level, opener.rule.read, opener.rule.write);
  }

  let read: Level = ROOT_DEFAULT.read;
  let write: Level = ROOT_DEFAULT.write;
  const applicable = parsed
    .filter((p) => (p.self ? startsWith(segments, p.prefix) && segments[p.prefix.length] === viewer.id : startsWith(segments, p.prefix)))
    .sort((a, b) => a.prefix.length + Number(a.self) - (b.prefix.length + Number(b.self)));
  for (const { rule } of applicable) {
    if (rule.read !== undefined) read = rule.read;
    if (rule.write !== undefined) write = rule.write;
  }
  return meet(viewer.level, read, write);
}

function meet(level: Level, read: Level, write: Level): Access {
  // Writing implies reading, and `view` never writes: a rule can raise who reads, not lower who is read-only.
  const writeNeeds = levelRank(write) < levelRank(read) ? read : write;
  const writeFloor = levelRank(writeNeeds) < levelRank('interact') ? 'interact' : writeNeeds;
  return { read: atLeast(level, read), write: atLeast(level, writeFloor) };
}

/** What `user.can("data.write")` reports: may this viewer write shared documents under the root rule? */
export function canWriteShared(rules: readonly DbRule[], viewer: ViewerRef): boolean {
  if (viewer.id === null) return false;
  return accessFor(rules, [], viewer).write;
}
