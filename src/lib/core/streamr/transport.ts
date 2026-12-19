import { StreamrClient } from '@streamr/sdk';
import { actionBatches } from '../../action-batches';
import type { BatchTransactionPayload, TransactionRecord } from '../../../types';
import { retry } from '../../utils';

let client: StreamrClient | undefined;
export async function publishStream(id: string, records: TransactionRecord[]) {
  for (const batch of actionBatches(records)) await publishBatch(id, batch);
}
export async function publishBatch(id: string, batch: BatchTransactionPayload[]) {
  if (!process.env.ETHEREUM_PRIVATE_KEY) throw new Error('Streamr publishing requires ETHEREUM_PRIVATE_KEY');
  client ??= new StreamrClient({ auth: { privateKey: process.env.ETHEREUM_PRIVATE_KEY } });
  await retry(() => client!.publish(id, batch), 3, 2000);
}
