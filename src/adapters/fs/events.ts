/**
 * One append-only JSONL file per artifact and one sequence counter per event directory.
 * Readers and writers in this process share the same lock even across adapter instances.
 * This backend supports one process per root.
 */
import { appendFile, mkdir, readdir, readFile, realpath, rename, writeFile } from 'node:fs/promises';
import { join, resolve } from 'node:path';
import type { EventRecord, NewEventRecord } from '../../domain/events.ts';
import type { EventLog } from '../../ports/index.ts';

const pending = new Map<string, Promise<void>>();
const missing = (error: unknown) => (error as NodeJS.ErrnoException).code === 'ENOENT';

async function withDirectory<T>(dir: string, operation: (dir: string) => Promise<T>): Promise<T> {
  const key = await realpath(dir);
  const previous = pending.get(key) ?? Promise.resolve();
  let release!: () => void;
  const finished = new Promise<void>(resolve => { release = resolve; });
  pending.set(key, finished);
  await previous;
  try {
    return await operation(key);
  } finally {
    release();
    if (pending.get(key) === finished) pending.delete(key);
  }
}

async function readRecords(file: string, after: number, limit: number): Promise<EventRecord[]> {
  const raw = await readFile(file, 'utf8');
  const rows: EventRecord[] = [];
  for (const line of raw.split('\n')) {
    if (!line.trim()) continue;
    const record = JSON.parse(line) as EventRecord;
    if (record.seq > after) rows.push(record);
    if (rows.length >= limit) break;
  }
  return rows;
}

async function nextSeq(dir: string, count: number): Promise<number[]> {
  const path = join(dir, '.seq');
  let current = 0;
  try {
    const counter = (await readFile(path, 'utf8')).trim();
    if (!/^\d+$/.test(counter)) throw new Error('Invalid artifact event sequence counter');
    current = Number(counter);
  } catch (error) {
    if (!missing(error)) throw error;
    if ((await readdir(dir)).some(name => name.endsWith('.jsonl'))) throw new Error('Missing artifact event sequence counter');
  }
  if (!Number.isSafeInteger(current + count)) throw new Error('Artifact event sequence is out of range');
  // Reserve before appending. A failed writer can leave a gap but cannot reuse an observed seq.
  const tmp = path + '.tmp';
  await writeFile(tmp, String(current + count), 'utf8');
  await rename(tmp, path);
  return Array.from({ length: count }, (_, index) => current + index + 1);
}

export function createFsEventLog(root: string): EventLog {
  const dir = resolve(root, 'events');
  const filename = (id: string) => encodeURIComponent(id) + '.jsonl';

  return {
    async append(incoming: readonly NewEventRecord[]) {
      if (incoming.length === 0) return [];
      await mkdir(dir, { recursive: true });
      return withDirectory(dir, async path => {
        const seqs = await nextSeq(path, incoming.length);
        const files = new Map<string, string[]>();
        incoming.forEach((record, index) => {
          const lines = files.get(record.artifactId) ?? [];
          lines.push(JSON.stringify({ ...record, seq: seqs[index] }));
          files.set(record.artifactId, lines);
        });
        for (const [id, lines] of files) await appendFile(join(path, filename(id)), lines.join('\n') + '\n', 'utf8');
        return seqs;
      });
    },

    async sinceAll(after, limit) {
      if (limit <= 0) return [];
      try {
        return await withDirectory(dir, async path => {
          const rows: EventRecord[] = [];
          for (const name of await readdir(path)) {
            if (!name.endsWith('.jsonl')) continue;
            // Pre-lock journals can contain out-of-order appends. Sort the complete global
            // snapshot before paging, including those legacy files.
            for (const row of await readRecords(join(path, name), after, Infinity)) rows.push(row);
          }
          return rows.sort((a, b) => a.seq - b.seq).slice(0, limit);
        });
      } catch (error) {
        if (missing(error)) return [];
        throw error;
      }
    },

    async since(artifactId, after, limit) {
      if (limit <= 0) return [];
      try {
        return await withDirectory(dir, path => readRecords(join(path, filename(artifactId)), after, limit));
      } catch (error) {
        if (missing(error)) return [];
        throw error;
      }
    },
  };
}
