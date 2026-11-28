/**
 * The event log on the filesystem: one append-only JSONL file per artifact, plus a counter file for
 * the global sequence.
 *
 * The counter is a read-modify-write, so this is single-process — the same restriction the artifact
 * store has, and the reason a deployment that needs real ordering uses Postgres. Appends themselves
 * are `appendFile`, which the OS serialises per file.
 */

import { appendFile, mkdir, readdir, readFile, writeFile } from 'node:fs/promises';
import { dirname, join } from 'node:path';
import type { EventRecord, NewEventRecord } from '../../domain/events.ts';
import type { EventLog } from '../../ports/index.ts';

export function createFsEventLog(root: string): EventLog {
  const dir = join(root, 'events');
  const counterPath = join(dir, '.seq');
  const fileFor = (artifactId: string) => join(dir, `${encodeURIComponent(artifactId)}.jsonl`);

  const nextSeq = async (count: number): Promise<number[]> => {
    let current = 0;
    try {
      current = Number((await readFile(counterPath, 'utf8')).trim()) || 0;
    } catch {
      current = 0;
    }
    const assigned = Array.from({ length: count }, (_, index) => current + index + 1);
    await mkdir(dirname(counterPath), { recursive: true });
    await writeFile(counterPath, String(current + count), 'utf8');
    return assigned;
  };

  return {
    async append(incoming: readonly NewEventRecord[]) {
      if (incoming.length === 0) return [];
      const seqs = await nextSeq(incoming.length);
      const byArtifact = new Map<string, string>();
      incoming.forEach((record, index) => {
        const line = `${JSON.stringify({ ...record, seq: seqs[index] })}\n`;
        byArtifact.set(record.artifactId, (byArtifact.get(record.artifactId) ?? '') + line);
      });
      await mkdir(dir, { recursive: true });
      for (const [artifactId, lines] of byArtifact) {
        await appendFile(fileFor(artifactId), lines, 'utf8');
      }
      return seqs;
    },

    async sinceAll(after, limit) {
      // The global read has to open every artifact's file: there is no index on disk. Fine at the
      // scale a filesystem deployment runs at, and the reason Postgres exists for the rest.
      let names: string[] = [];
      try {
        names = (await readdir(dir)).filter((name) => name.endsWith('.jsonl'));
      } catch {
        return [];
      }
      const all: EventRecord[] = [];
      for (const name of names) {
        try {
          const raw = await readFile(join(dir, name), 'utf8');
          for (const line of raw.split('\n')) {
            if (line.trim() === '') continue;
            const record = JSON.parse(line) as EventRecord;
            if (record.seq > after) all.push(record);
          }
        } catch {
          continue;
        }
      }
      return all.sort((a, b) => a.seq - b.seq).slice(0, limit);
    },

    async since(artifactId, after, limit) {
      let raw: string;
      try {
        raw = await readFile(fileFor(artifactId), 'utf8');
      } catch {
        return [];
      }
      const out: EventRecord[] = [];
      for (const line of raw.split('\n')) {
        if (line.trim() === '') continue;
        const record = JSON.parse(line) as EventRecord;
        if (record.seq <= after) continue;
        out.push(record);
        if (out.length >= limit) break;
      }
      return out;
    },
  };
}
