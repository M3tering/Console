import { StreamrClient } from '@streamr/sdk';
import { actionBatches } from '../../action-batches';
import type { BatchTransactionPayload, TransactionRecord } from '../../../types';
import { retry } from '../../utils';
import { createLogger } from '../../../utils/logger';

const logger = createLogger('[streamr]');

// Readings go to Streamr only on the publication schedule, never one by one, and a client lives only
// for one scheduled run: a client that stays joined keeps a full network node running (CPU) and
// relays other peers' traffic (bandwidth, gigabytes a day on a metered gateway).
// Telemetry is off, the node accepts no inbound connections and acts as no one's proxy.
const clientConfig = () => ({
  auth: { privateKey: process.env.ETHEREUM_PRIVATE_KEY! },
  metrics: false,
  network: {
    controlLayer: { websocketPortRange: null, maxConnections: 16 },
    node: { acceptProxyConnections: false },
  },
});

/** Streams here have one partition; publishing names it so the joined part is the one published to. */
const PARTITION = 0;
// publish() returns once a message is handed to the network layer, which keeps offering it to
// neighbours for up to 10 s (until two have it). So: join with a neighbour first, and after the last
// message give delivery that long (less if two neighbours are already there) before destroying.
const timing = { joinTimeoutMs: 30000, propagationMs: 10000, settleMs: 2000, pollMs: 250 };
export function setStreamrTiming(next: Partial<typeof timing>) { Object.assign(timing, next); }
const sleep = (ms: number) => new Promise(resolve => setTimeout(resolve, ms));

/** Publishes the records to every stream with one client, then waits for delivery and closes it. */
export async function publishStreams(ids: string[], records: TransactionRecord[]): Promise<void> {
  if (records.length) await publishBatches(ids, () => actionBatches(records));
}

// Registers have no nonce. Keep each complete 73-byte reading and its own routing ID.
export async function publishRegisters(ids: string[], readings: BatchTransactionPayload[]) {
  if (!readings.length) return;
  await publishBatches(ids, function* () {
    for (let i = 0; i < readings.length; i += 100) yield readings.slice(i, i + 100);
  });
}

async function publishBatches(ids: string[], batches: () => Iterable<BatchTransactionPayload[]>) {
  if (!ids.length) return;
  if (!process.env.ETHEREUM_PRIVATE_KEY) throw new Error('Streamr publishing requires ETHEREUM_PRIVATE_KEY');
  const client = new StreamrClient(clientConfig() as any);
  const failures: unknown[] = [];
  try {
    const node = client.getNode();
    const parts: string[] = [];
    for (const id of ids) {
      const part = `${id}#${PARTITION}`;
      try {
        // A message broadcast with no neighbours is lost when the client closes.
        await node.join(part as any, { minCount: 1, timeout: timing.joinTimeoutMs });
        parts.push(part);
        for (const batch of batches()) await retry(() => client.publish({ id, partition: PARTITION }, batch), 3, 2000);
      } catch (error) {
        failures.push(error);
        logger.error(`Streamr publication to ${id} failed: ${error instanceof Error ? error.message : String(error)}`);
      }
    }
    if (parts.length) {
      const until = Date.now() + timing.propagationMs;
      while (Date.now() < until) {
        const counts = await Promise.all(parts.map(part => node.getNeighbors(part as any).then(n => n.length, () => 0)));
        if (counts.every(count => count >= 2)) break;
        await sleep(timing.pollMs);
      }
      await sleep(timing.settleMs);
    }
  } finally {
    await client.destroy().catch(error => logger.error('Error destroying Streamr client:', error));
  }
  if (failures.length) throw new Error(`Streamr publication failed for ${failures.length} of ${ids.length} stream(s)`);
}

export async function publishStream(id: string, records: TransactionRecord[]) {
  await publishStreams([id], records);
}
