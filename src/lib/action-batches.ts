import type { BatchTransactionPayload, TransactionRecord } from '../types';

// Group one meter per message so Waku can encode its ID once. Keep both legacy JSON paths intact.
export function* actionBatches(records: TransactionRecord[], signedOnly = false) {
  const sorted = [...records].sort((a, b) => a.identifier - b.identifier || a.nonce - b.nonce);
  let batch: BatchTransactionPayload[] = [];
  let size = 2;
  for (const record of sorted) {
    const message = signedOnly ? record.raw.replace(/^0x/i, '').slice(0, 144) : record.raw;
    if (signedOnly && !/^[0-9a-f]{144}$/i.test(message)) throw new Error('Invalid stored signed action');
    const item = { m3ter_id: record.identifier, message };
    const bytes = Buffer.byteLength(JSON.stringify(item)) + 1;
    if (batch.length && (batch[0].m3ter_id !== record.identifier || batch.length >= 100 || size + bytes > 64 * 1024)) {
      yield batch;
      batch = [];
      size = 2;
    }
    batch.push(item);
    size += bytes;
  }
  if (batch.length) yield batch;
}
