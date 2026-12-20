import { StreamrClient } from '@streamr/sdk';
import { actionBatches } from '../../action-batches';
import type { TransactionRecord } from '../../../types';
import { retry } from '../../utils';
import { createLogger } from '../../../utils/logger';

const logger = createLogger('[streamr]');

// Starting a client joins the Streamr network: seconds of CPU during which the event loop is
// blocked (central froze for 5–40 s on every new reading). Joining once and staying joined also
// relays other peers' traffic, which costs a metered gateway gigabytes of data a day.
// So central keeps one client open; every other role opens a client per publish and destroys it.
const keepClient = () => process.env.CONSOLE_ROLE === 'central';

let shared: StreamrClient | undefined;

function newClient(): StreamrClient {
  if (!process.env.ETHEREUM_PRIVATE_KEY) throw new Error('Streamr publishing requires ETHEREUM_PRIVATE_KEY');
  return new StreamrClient({ auth: { privateKey: process.env.ETHEREUM_PRIVATE_KEY } });
}

async function destroy(client: StreamrClient): Promise<void> {
  await client.destroy().catch(error => logger.error('Error destroying Streamr client:', error));
}

export async function publishStream(id: string, records: TransactionRecord[]) {
  if (!keepClient()) {
    const client = newClient();
    try {
      for (const batch of actionBatches(records)) await retry(() => client.publish(id, batch), 3, 2000);
    } finally {
      await destroy(client);
    }
    return;
  }
  const client = shared ??= newClient();
  try {
    for (const batch of actionBatches(records)) await retry(() => client.publish(id, batch), 3, 2000);
  } catch (error) {
    // A client that cannot publish after its retries may be wedged: start afresh next time.
    if (shared === client) {
      shared = undefined;
      await destroy(client);
    }
    throw error;
  }
}

/** Closes central's long-lived client; tests and shutdown only. */
export async function closeStreamr(): Promise<void> {
  const client = shared;
  shared = undefined;
  if (client) await destroy(client);
}
