/**
 * The event log in memory: the reference implementation, and what the conformance scenarios run on.
 * Sequence numbers are assigned under a single counter, so they are monotonic and gap-free.
 */

import type { EventRecord, NewEventRecord } from '../../domain/events.ts';
import type { EventLog } from '../../ports/index.ts';

export interface MemoryEventLog extends EventLog {
  readonly records: readonly EventRecord[];
}

export function createMemoryEventLog(): MemoryEventLog {
  const records: EventRecord[] = [];
  let seq = 0;

  return {
    records,

    async append(incoming: readonly NewEventRecord[]) {
      const assigned: number[] = [];
      for (const record of incoming) {
        seq += 1;
        records.push({ ...record, seq });
        assigned.push(seq);
      }
      return assigned;
    },

    async since(artifactId, after, limit) {
      return records.filter((record) => record.artifactId === artifactId && record.seq > after).slice(0, limit);
    },

    async sinceAll(after, limit) {
      return records.filter((record) => record.seq > after).slice(0, limit);
    },
  };
}
