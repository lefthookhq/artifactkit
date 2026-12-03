#!/usr/bin/env node
/**
 * artifactkit CLI: the REST API with fewer keystrokes.
 *
 *   npx --package=@artifactkitdev/core artifactkit publish ./report.html --title "Q1 plan"
 *   npx --package=@artifactkitdev/core artifactkit list
 *   npx --package=@artifactkitdev/core artifactkit get art_… --version 2 --out report.html
 *   npx --package=@artifactkitdev/core artifactkit edit art_… --replace "TBD=March 14"
 *   npx --package=@artifactkitdev/core artifactkit share art_… [--rotate]
 *   npx --package=@artifactkitdev/core artifactkit rm art_…
 *
 * Environment: ARTIFACTKIT_URL (default http://localhost:8788), ARTIFACTKIT_TOKEN (bearer).
 */

import { readFile, writeFile } from 'node:fs/promises';
import { basename } from 'node:path';

const HELP = `artifactkit — publish, version and share HTML artifacts

Usage:
  artifactkit publish <file> --title <title> [--description <text>] [--url <base>]
  artifactkit list [--limit n]
  artifactkit get <id> [--version n] [--out file]
  artifactkit edit <id> --expected <n> (--file <file> | --replace "old=new" ...)
  artifactkit share <id> [--rotate]
  artifactkit unshare <id>
  artifactkit rm <id>

Options:
  --url <base>        Server base URL        (env ARTIFACTKIT_URL, default http://localhost:8788)
  --token <token>     Bearer token           (env ARTIFACTKIT_TOKEN)
  --json              Print the raw JSON response

Examples:
  ARTIFACTKIT_URL=https://artifactkit.dev ARTIFACTKIT_TOKEN=… artifactkit publish ./q1.html --title "Q1 plan"`;

interface Args {
  readonly command: string;
  readonly positionals: string[];
  readonly flags: Map<string, string>;
  readonly switches: Set<string>;
  /** Repeatable flags (--replace may appear many times). */
  readonly multi: Map<string, string[]>;
}

function parse(argv: string[]): Args {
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
    const [name, inline] = arg.slice(2).split('=');
    if (!name) continue;
    if (name === 'replace') {
      const value = inline ?? argv[i + 1] ?? '';
      if (inline === undefined) i++;
      multi.set('replace', [...(multi.get('replace') ?? []), value]);
      continue;
    }
    if (inline !== undefined) {
      flags.set(name, inline);
      continue;
    }
    const next = argv[i + 1];
    if (next && !next.startsWith('--') && !['json'].includes(name)) {
      flags.set(name, next);
      i++;
    } else {
      switches.add(name);
    }
  }
  return { command: positionals.shift() ?? 'help', positionals, flags, switches, multi };
}

const base = () => (process.env.ARTIFACTKIT_URL ?? 'http://localhost:8788').replace(/\/$/, '');

async function call(method: string, path: string, body?: unknown): Promise<unknown> {
  const token = process.env.ARTIFACTKIT_TOKEN;
  const response = await fetch(`${base()}${path}`, {
    method,
    headers: {
      ...(token ? { authorization: `Bearer ${token}` } : {}),
      ...(body ? { 'content-type': 'application/json' } : {}),
    },
    ...(body ? { body: JSON.stringify(body) } : {}),
  });
  const text = await response.text();
  const payload = text ? (JSON.parse(text) as unknown) : null;
  if (!response.ok) {
    const message = (payload as { message?: string } | null)?.message ?? text;
    const hint =
      response.status === 401
        ? '\nSet ARTIFACTKIT_TOKEN (and ARTIFACTKIT_URL) or pass --token.'
        : response.status === 409
          ? '\nRe-read the artifact and retry with the current version.'
          : '';
    throw new Error(`${response.status} ${message}${hint}`);
  }
  return payload;
}

const out = (args: Args, payload: unknown, human: string) => {
  console.log(args.switches.has('json') ? JSON.stringify(payload, null, 2) : human);
};

async function main(): Promise<void> {
  const args = parse(process.argv.slice(2));
  if (args.flags.has('url')) process.env.ARTIFACTKIT_URL = args.flags.get('url');
  if (args.flags.has('token')) process.env.ARTIFACTKIT_TOKEN = args.flags.get('token');

  switch (args.command) {
    case 'help':
    case '--help':
    case '-h':
      return console.log(HELP);

    case 'publish': {
      const file = args.positionals[0];
      if (!file) throw new Error('publish needs a file: artifactkit publish ./report.html --title "…"');
      const html = await readFile(file, 'utf8');
      const title = args.flags.get('title') ?? basename(file).replace(/\.html?$/, '');
      const payload = (await call('POST', '/api/artifacts', {
        title,
        html,
        ...(args.flags.has('description') ? { description: args.flags.get('description') } : {}),
      })) as { id: string; url: string; version: number; shareUrl: string | null };
      return out(args, payload, `${payload.id}  v${payload.version}\n${payload.url}${payload.shareUrl ? `\nshare: ${payload.shareUrl}` : ''}`);
    }

    case 'list': {
      const limit = args.flags.get('limit') ?? '20';
      const payload = (await call('GET', `/api/artifacts?limit=${encodeURIComponent(limit)}`)) as {
        artifacts: { id: string; title: string; version: number; url: string }[];
      };
      return out(args, payload, payload.artifacts.map((a) => `${a.id}  v${a.version}  ${a.title}`).join('\n') || 'No artifacts.');
    }

    case 'get': {
      const id = args.positionals[0];
      if (!id) throw new Error('get needs an id');
      const version = args.flags.get('version');
      const payload = (await call('GET', `/api/artifacts/${id}${version ? `?version=${version}` : ''}`)) as {
        html: string;
        version: number;
        title: string;
      };
      const outFile = args.flags.get('out');
      if (outFile) {
        await writeFile(outFile, payload.html, 'utf8');
        return console.log(`wrote ${outFile} (${payload.title}, v${payload.version})`);
      }
      return out(args, payload, payload.html);
    }

    case 'edit': {
      const id = args.positionals[0];
      if (!id) throw new Error('edit needs an id');
      const expected = Number(args.flags.get('expected'));
      if (!Number.isInteger(expected)) throw new Error('edit needs --expected <version>');
      const file = args.flags.get('file');
      const replacements = args.multi.get('replace') ?? [];
      const body: Record<string, unknown> = { expectedVersion: expected };
      if (file) body.html = await readFile(file, 'utf8');
      if (replacements.length) {
        body.edits = replacements.map((pair) => {
          const eq = pair.indexOf('=');
          if (eq < 1) throw new Error(`--replace needs old=new, got ${pair}`);
          return { oldStr: pair.slice(0, eq), newStr: pair.slice(eq + 1) };
        });
      }
      const payload = (await call('PATCH', `/api/artifacts/${id}`, body)) as { version: number; url: string };
      return out(args, payload, `v${payload.version}\n${payload.url}`);
    }

    case 'share': {
      const id = args.positionals[0];
      if (!id) throw new Error('share needs an id');
      const payload = (await call('POST', `/api/artifacts/${id}/share`, { rotate: args.switches.has('rotate') })) as { shareUrl: string };
      return out(args, payload, payload.shareUrl);
    }

    case 'unshare': {
      const id = args.positionals[0];
      if (!id) throw new Error('unshare needs an id');
      const payload = (await call('DELETE', `/api/artifacts/${id}/share`)) as { id: string };
      return out(args, payload, `revoked ${payload.id} share link`);
    }

    case 'rm':
    case 'delete': {
      const id = args.positionals[0];
      if (!id) throw new Error('rm needs an id');
      const payload = (await call('DELETE', `/api/artifacts/${id}`)) as { bodiesDeleted: number };
      return out(args, payload, `deleted ${id} (${payload.bodiesDeleted} bodies)`);
    }

    default:
      console.log(HELP);
      process.exitCode = 1;
  }
}

main().catch((error: unknown) => {
  console.error(`artifactkit: ${error instanceof Error ? error.message : String(error)}`);
  process.exitCode = 1;
});
