/** In-process upload-ticket ledger: atomic because the event loop is, and gone when the process is. */

import { quotaExceeded } from '../../domain/errors.ts';
import type { UploadTicketLedger, UploadTicketRecord } from '../../ports/upload-ticket.ts';

/** Outstanding tickets are short-lived; this only stops a loop minting them without bound. */
const MAX_OUTSTANDING = 10_000;

export function createMemoryTicketLedger(): UploadTicketLedger {
  const records = new Map<string, UploadTicketRecord>();
  return {
    capabilities: { atomicTake: true },
    async put(record) {
      if (records.size >= MAX_OUTSTANDING) {
        const now = Math.floor(Date.now() / 1000);
        for (const [id, r] of records) if (r.expiresAt < now) records.delete(id);
        if (records.size >= MAX_OUTSTANDING) throw quotaExceeded('Too many outstanding upload tickets; use or wait out some');
      }
      records.set(record.id, record);
    },
    async take(id, nowSeconds) {
      const record = records.get(id);
      if (!record) return null;
      records.delete(id);
      return record.expiresAt >= nowSeconds ? record : null;
    },
  };
}
