/**
 * The artifactkit CLI, as a function: `runCli(argv, io)` so a test can drive it against an in-process
 * handler with no network and no process globals. `index.ts` is the thin shell that binds the real ones.
 *
 * The CLI is the REST API with fewer keystrokes: it reads the file locally, so a large page never
 * passes through an agent's context. `--upload` goes one step further and uses the one-time ticket
 * flow (`POST /api/uploads`, then `PUT` the bytes), which is the same path a sandboxed agent with only
 * `curl` would use.
 */

import { basename } from 'node:path';
import { normalizeFragment } from '../domain/policy/fragment.ts';

export const HELP = `artifactkit — publish, version and share HTML artifacts

Usage:
  artifactkit publish <file> [--id <id>] [--title <title>] [--description <text>] [--capabilities '<json>' | --capabilities-file <f>]
                             [--contract claude-0.2.75] [--normalize] [--upload | --inline]
  artifactkit update <id> <file> --expected-version <n> [--title <t>] [--description <text>]
                             [--capabilities '<json>' | --capabilities-file <f>] [--contract <pin>] [--normalize] [--upload | --inline]
  artifactkit get <id> [--version n] [--out file]
  artifactkit list [--limit n]
  artifactkit edit <id> --expected <n> (--file <file> | --replace "old=new" ...)
  artifactkit share <id> [--rotate] [--password <secret> | --no-password]
  artifactkit unshare <id>
  artifactkit rm <id>

Options:
  --url <base>          Server base URL        (env ARTIFACTKIT_URL, default http://localhost:8788)
  --token <token>       Bearer token           (env ARTIFACTKIT_TOKEN)
  --json                Print the raw JSON response
  --normalize           The file is an HTML fragment (a <title>, <style>, markup, <script>; no doctype):
                        wrap it into a complete document with the standard skeleton
  --capabilities        Declare runtime capabilities, e.g. '{"db":{},"user":{"scopes":["profile"]}}'.
                        On update, omit to keep them, '{}' to clear, anything else is the FULL new set.
  --id <id>             Update this artifact with its current version (publish command only)
  --upload              Require a one-time raw upload ticket (the default when the host advertises it)
  --inline              Send the page in JSON, including on hosts that offer upload tickets
  --password <secret>   Require this passphrase (4-128 characters) before the share link serves the page.
                        Omit on a shared artifact to keep the current one; --no-password removes it.
  --no-password         Remove an existing passphrase from the share link

Examples:
  ARTIFACTKIT_URL=https://artifactkit.dev ARTIFACTKIT_TOKEN=… artifactkit publish ./q1.html --title "Q1 plan"
  artifactkit publish ./queue.html --title Queue --normalize --capabilities '{"db":{}}'
  artifactkit publish ./queue.html --id art_… --normalize
  artifactkit update art_… ./queue.html --expected-version 3 --normalize`;

export interface CliIo {
  readonly fetch: typeof fetch;
  readonly env: Readonly<Record<string, string | undefined>>;
  readFile(path: string): Promise<string>;
  writeFile(path: string, text: string): Promise<void>;
  log(text: string): void;
}

interface Args {
  readonly command: string;
  readonly positionals: string[];
  readonly flags: Map<string, string>;
  readonly switches: Set<string>;
  /** Repeatable flags (--replace may appear many times). */
  readonly multi: Map<string, string[]>;
}

/** Flags that never take a value, so `--normalize ./page.html` cannot swallow the file name. */
const SWITCHES = new Set(['json', 'rotate', 'normalize', 'upload', 'inline', 'no-password']);

export function parse(argv: string[]): Args {
  const positionals: string[] = [];
  const flags = new Map<string, string>();
  const switches = new Set<string>();
  const multi = new Map<string, string[]>();
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i] ?? '';
    if (!arg.startsWith('--')) {
      positionals.push(arg);
      continue;
    }
    const eq = arg.indexOf('=');
    const name = eq === -1 ? arg.slice(2) : arg.slice(2, eq);
    const inline = eq === -1 ? undefined : arg.slice(eq + 1);
    if (!name) continue;
    if (name === 'replace') {
      const value = inline ?? argv[i + 1] ?? '';
      if (inline === undefined) i++;
      multi.set('replace', [...(multi.get('replace') ?? []), value]);
      continue;
    }
    if (SWITCHES.has(name)) {
      switches.add(name);
      continue;
    }
    if (inline !== undefined) {
      flags.set(name, inline);
      continue;
    }
    const next = argv[i + 1];
    // A value may itself start with `--`-less JSON; only a following flag means "no value given".
    if (next !== undefined && !next.startsWith('--')) {
      flags.set(name, next);
      i++;
    } else {
      switches.add(name);
    }
  }
  return { command: positionals.shift() ?? 'help', positionals, flags, switches, multi };
}

/** A failure the user can act on; `main` prints its message and sets a non-zero exit code. */
export class CliError extends Error {}

export async function runCli(argv: string[], io: CliIo): Promise<void> {
  const args = parse(argv);
  const base = (args.flags.get('url') ?? io.env.ARTIFACTKIT_URL ?? 'http://localhost:8788').replace(/\/$/, '');
  const token = args.flags.get('token') ?? io.env.ARTIFACTKIT_TOKEN;
  if (args.switches.has('upload') && args.switches.has('inline')) throw new CliError('Pass --upload or --inline, not both');
  if (args.switches.has('id') || (args.flags.has('id') && !args.flags.get('id')?.trim())) throw new CliError('--id needs an artifact id value');

  const send = async (method: string, path: string, body?: unknown, auth = true): Promise<unknown> => {
    const response = await io.fetch(path.startsWith('http') ? path : `${base}${path}`, {
      method,
      redirect: 'error',
      headers: {
        ...(auth ? { 'user-agent': 'ArtifactKit-CLI' } : {}),
        ...(auth && token ? { authorization: `Bearer ${token}` } : {}),
        ...(body !== undefined ? { 'content-type': 'application/json' } : {}),
      },
      ...(body !== undefined ? { body: JSON.stringify(body) } : {}),
    });
    return settle(response);
  };

  const out = (payload: unknown, human: string) => io.log(args.switches.has('json') ? JSON.stringify(payload, null, 2) : human);

  /**
   * The two links a publish leaves behind, told apart in words. `url` is the staff view: it opens only
   * with a token the host mints (`mintViewToken`) and answers 403 without one, so printing it bare
   * hands a stranger a dead page as the result of their first publish. `shareUrl` is the link a reader
   * can open. When no share link exists yet, name the command that mints one.
   */
  const links = (payload: { id: string; url: string; shareUrl?: string | null }) =>
    payload.shareUrl
      ? `${payload.url}  (staff view; needs a view token)\nshare:  ${payload.shareUrl}`
      : `${payload.url}  (staff view; needs a view token, 403 without one)\nshare:  artifactkit share ${payload.id}  (prints a link a reader can open)`;

  /** `--capabilities` / `--capabilities-file`, parsed once and refused in words if it is not an object. */
  const declaration = async (): Promise<{ capabilities?: unknown; contract?: string }> => {
    const inline = args.flags.get('capabilities');
    const file = args.flags.get('capabilities-file');
    if (inline !== undefined && file !== undefined) throw new CliError('Pass --capabilities or --capabilities-file, not both');
    const raw = inline ?? (file !== undefined ? await io.readFile(file) : undefined);
    let capabilities: unknown;
    if (raw !== undefined) {
      try {
        capabilities = JSON.parse(raw);
      } catch {
        throw new CliError(`--capabilities is not valid JSON: ${raw.slice(0, 80)}`);
      }
      if (!capabilities || typeof capabilities !== 'object' || Array.isArray(capabilities)) {
        throw new CliError('--capabilities must be a JSON object, e.g. \'{"db":{}}\'');
      }
    }
    const contract = args.flags.get('contract');
    return { ...(capabilities === undefined ? {} : { capabilities }), ...(contract ? { contract } : {}) };
  };

  /** Shared by publish and update: the page, however it travels. */
  const deliver = async (
    operation: 'publish' | 'update',
    html: string,
    fields: Record<string, unknown>,
    id?: string,
  ): Promise<{ id: string; url: string; version: number; shareUrl?: string | null }> => {
    const normalize = args.switches.has('normalize') ? { normalize: true } : {};
    const contractResponse = await io.fetch(`${base}/api/contract`, {
      method: 'GET', headers: token ? { authorization: `Bearer ${token}` } : {}, redirect: 'error',
    });
    let contract: { limits: { maxBytes: number }; uploadTickets: boolean } | undefined;
    // Older hosts have no discovery route. A refusal or transient error is never an excuse to retry a write.
    if (![404, 405, 501].includes(contractResponse.status)) {
      const value = await settle(contractResponse) as typeof contract;
      if (!value || !Number.isSafeInteger(value.limits?.maxBytes) || value.limits.maxBytes < 1 || typeof value.uploadTickets !== 'boolean') {
        throw new CliError('The server returned an invalid publishing contract');
      }
      contract = value;
    }
    const bytes = Buffer.byteLength(normalize.normalize ? normalizeFragment(html) : html, 'utf8');
    const assertSize = (maxBytes: number) => {
      if (bytes > maxBytes) throw new CliError(`The page is ${bytes} bytes; the server page limit is ${maxBytes} bytes. Reduce the file size.`);
    };
    if (contract) assertSize(contract.limits.maxBytes);
    const upload = args.switches.has('upload') || (!args.switches.has('inline') && contract?.uploadTickets);
    if (!upload) {
      return (operation === 'publish'
        ? await send('POST', '/api/artifacts', { ...fields, html, ...normalize })
        : await send('PATCH', `/api/artifacts/${encodeURIComponent(id!)}`, { ...fields, html, ...normalize })) as never;
    }
    const ticket = (await send('POST', '/api/uploads', { operation, ...(id ? { id } : {}), ...fields, ...normalize })) as { url: string; maxBytes: number };
    if (!Number.isSafeInteger(ticket.maxBytes) || ticket.maxBytes < 1) throw new CliError('The server returned an invalid page limit');
    assertSize(ticket.maxBytes);
    const destination = new URL(ticket.url, `${base}/`);
    const origin = new URL(base).origin;
    const prefix = `${new URL(base).pathname.replace(/\/$/, '')}/api/artifacts/${encodeURIComponent(id ?? 'new')}/upload/`;
    const ticketSegment = destination.pathname.slice(prefix.length);
    if (destination.origin !== origin || destination.username || destination.password || destination.hash || !destination.pathname.startsWith(prefix) || !ticketSegment || ticketSegment.includes('/')) {
      throw new CliError('The server returned an unexpected upload destination');
    }
    const response = await io.fetch(destination.href, { method: 'PUT', headers: { 'content-type': 'text/html; charset=utf-8' }, body: html, redirect: 'error' });
    return (await settle(response)) as never;
  };

  switch (args.command) {
    case 'help':
    case '--help':
    case '-h':
      return io.log(HELP);

    case 'publish': {
      const file = args.positionals[0];
      if (!file) throw new CliError('publish needs a file: artifactkit publish ./report.html --title "…"');
      const html = await io.readFile(file);
      const id = args.flags.get('id');
      let expectedVersion: number | undefined;
      if (id) {
        if (args.switches.has('expected-version') || args.switches.has('expected')) throw new CliError('--expected-version needs a positive integer value');
        const explicit = args.flags.get('expected-version') ?? args.flags.get('expected');
        const current = explicit === undefined ? await send('GET', `/api/artifacts/${encodeURIComponent(id)}`) as { version: number } : undefined;
        expectedVersion = explicit === undefined ? current?.version : Number(explicit);
        if (typeof expectedVersion !== 'number' || !Number.isSafeInteger(expectedVersion) || expectedVersion < 1) throw new CliError('Could not read a valid current artifact version');
      }
      const payload = await deliver(id ? 'update' : 'publish', html, {
        ...(id ? { expectedVersion, ...(args.flags.has('title') ? { title: args.flags.get('title') } : {}) } : { title: args.flags.get('title') ?? basename(file).replace(/\.html?$/, '') }),
        ...(args.flags.has('description') ? { description: args.flags.get('description') } : {}),
        ...(await declaration()),
      }, id);
      return out(payload, `${payload.id}  v${payload.version}\n${links(payload)}`);
    }

    case 'update': {
      const [id, file] = args.positionals;
      if (!id || !file) throw new CliError('update needs an id and a file: artifactkit update art_… ./page.html --expected-version 3');
      const expected = Number(args.flags.get('expected-version') ?? args.flags.get('expected'));
      if (!Number.isInteger(expected)) throw new CliError('update needs --expected-version <n>: the version you last read');
      const html = await io.readFile(file);
      const payload = await deliver(
        'update',
        html,
        {
          expectedVersion: expected,
          ...(args.flags.has('title') ? { title: args.flags.get('title') } : {}),
          ...(args.flags.has('description') ? { description: args.flags.get('description') } : {}),
          ...(await declaration()),
        },
        id,
      );
      return out(payload, `${payload.id}  v${payload.version}\n${links(payload)}`);
    }

    case 'list': {
      const limit = args.flags.get('limit') ?? '20';
      const payload = (await send('GET', `/api/artifacts?limit=${encodeURIComponent(limit)}`)) as {
        artifacts: { id: string; title: string; version: number; url: string }[];
      };
      return out(payload, payload.artifacts.map((a) => `${a.id}  v${a.version}  ${a.title}`).join('\n') || 'No artifacts.');
    }

    case 'get': {
      const id = args.positionals[0];
      if (!id) throw new CliError('get needs an id');
      const version = args.flags.get('version');
      const payload = (await send('GET', `/api/artifacts/${id}${version ? `?version=${encodeURIComponent(version)}` : ''}`)) as {
        html: string;
        version: number;
        title: string;
      };
      const outFile = args.flags.get('out');
      if (outFile) {
        await io.writeFile(outFile, payload.html);
        return io.log(`wrote ${outFile} (${payload.title}, v${payload.version})`);
      }
      return out(payload, payload.html);
    }

    case 'edit': {
      const id = args.positionals[0];
      if (!id) throw new CliError('edit needs an id');
      const expected = Number(args.flags.get('expected') ?? args.flags.get('expected-version'));
      if (!Number.isInteger(expected)) throw new CliError('edit needs --expected <version>');
      const file = args.flags.get('file');
      const replacements = args.multi.get('replace') ?? [];
      const body: Record<string, unknown> = { expectedVersion: expected };
      if (file) body.html = await io.readFile(file);
      if (replacements.length) {
        body.edits = replacements.map((pair) => {
          const at = pair.indexOf('=');
          if (at < 1) throw new CliError(`--replace needs old=new, got ${pair}`);
          return { oldStr: pair.slice(0, at), newStr: pair.slice(at + 1) };
        });
      }
      if (args.switches.has('normalize') && body.html !== undefined) body.normalize = true;
      const payload = (await send('PATCH', `/api/artifacts/${id}`, body)) as { version: number; url: string };
      return out(payload, `v${payload.version}\n${payload.url}`);
    }

    case 'share': {
      const id = args.positionals[0];
      if (!id) throw new CliError('share needs an id');
      const secret = args.flags.get('password');
      if (secret !== undefined && args.switches.has('no-password')) {
        throw new CliError('--password and --no-password cannot both be given');
      }
      const payload = (await send('POST', `/api/artifacts/${id}/share`, {
        ...(args.switches.has('rotate') ? { rotate: true } : {}),
        // Omitting the field leaves an existing passphrase alone; "" removes it.
        ...(args.switches.has('no-password') ? { password: '' } : secret !== undefined ? { password: secret } : {}),
      })) as { shareUrl: string; passwordProtected?: boolean };
      return out(payload, `${payload.shareUrl}${payload.passwordProtected ? '\npassword required' : ''}`);
    }

    case 'unshare': {
      const id = args.positionals[0];
      if (!id) throw new CliError('unshare needs an id');
      const payload = (await send('DELETE', `/api/artifacts/${id}/share`)) as { id: string };
      return out(payload, `revoked ${payload.id} share link`);
    }

    case 'rm':
    case 'delete': {
      const id = args.positionals[0];
      if (!id) throw new CliError('rm needs an id');
      const payload = (await send('DELETE', `/api/artifacts/${id}`)) as { bodiesDeleted: number };
      return out(payload, `deleted ${id} (${payload.bodiesDeleted} bodies)`);
    }

    default:
      io.log(HELP);
      throw new CliError(`Unknown command: ${args.command}`);
  }
}

/** One place that turns a failed response into a message with the next step in it. */
async function settle(response: Response): Promise<unknown> {
  const text = await response.text();
  let payload: unknown = null;
  try {
    payload = text ? JSON.parse(text) : null;
  } catch {
    payload = null;
  }
  if (response.ok) return payload;
  const message = (payload as { message?: string } | null)?.message ?? text;
  const hint =
    response.status === 401 || response.status === 403
      ? /upload ticket/i.test(message)
        ? '\nAsk for a fresh ticket; each one works once.'
        : '\nSet ARTIFACTKIT_TOKEN (and ARTIFACTKIT_URL) or pass --token.'
      : response.status === 409
        ? '\nRe-read the artifact and retry with the current version.'
        : /complete HTML document/i.test(message)
          ? '\nThis looks like an HTML fragment; add --normalize to wrap it into a document.'
          : '';
  throw new CliError(`${response.status} ${message}${hint}`);
}
