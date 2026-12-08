import { StreamrClient } from '@streamr/sdk';
import { actionBatches } from '../../action-batches';
import type { TransactionRecord } from '../../../types';
import { retry } from '../../utils';

let client: StreamrClient | undefined;
export async function publishStream(id: string, records: TransactionRecord[]) {
  if (!process.env.ETHEREUM_PRIVATE_KEY) throw new Error('Streamr publishing requires ETHEREUM_PRIVATE_KEY');
  client ??= new StreamrClient({ auth: { privateKey: process.env.ETHEREUM_PRIVATE_KEY } });
  for (const batch of actionBatches(records)) await retry(() => client!.publish(id, batch), 3, 2000);
}
