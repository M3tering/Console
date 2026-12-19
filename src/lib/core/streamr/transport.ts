import { StreamrClient } from '@streamr/sdk';
import { actionBatches } from '../../action-batches';
import type { TransactionRecord } from '../../../types';
import { retry } from '../../utils';
import { createLogger } from '../../../utils/logger';

const logger = createLogger('[streamr]');

// A client is opened per publish and destroyed afterwards. A long-lived client stays joined to the
// Streamr network and relays other peers' traffic, which costs a gateway gigabytes of data a day.
export async function publishStream(id: string, records: TransactionRecord[]) {
  if (!process.env.ETHEREUM_PRIVATE_KEY) throw new Error('Streamr publishing requires ETHEREUM_PRIVATE_KEY');
  const client = new StreamrClient({ auth: { privateKey: process.env.ETHEREUM_PRIVATE_KEY } });
  try {
    for (const batch of actionBatches(records)) await retry(() => client.publish(id, batch), 3, 2000);
  } finally {
    await client.destroy().catch(error => logger.error('Error destroying Streamr client:', error));
  }
}
