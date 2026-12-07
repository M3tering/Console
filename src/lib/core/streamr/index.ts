import cron from 'node-cron';
import { getSyncedPendingTransactions } from '../../sync';
import { getTransactionByNonce } from '../../../store/sqlite';
import type { DecodedPayload, Hooks, TransactionRecord } from '../../../types';
import { publishStream } from './transport';
import { recordPublish } from './state';

export default class implements Hooks {
  private streamIds = (process.env.STREAMR_STREAM_ID || '').split(',').map(id => id.trim()).filter(Boolean);

  async onAfterInit() {
    if (process.env.CONSOLE_ROLE === 'gateway' || !this.streamIds.length) return;
    cron.schedule(process.env.ACTION_REBROADCAST_CRON || process.env.STREAMR_CRONSCHEDULE || '0 * * * *', async () => {
      const pending = await getSyncedPendingTransactions();
      if (pending.length) await this.publishActions(pending);
    }, { name: 'streamr-publish-pending-transactions', noOverlap: true });
  }
  async onTransactionDistribution(id: number, current: DecodedPayload) {
    const record = getTransactionByNonce(current.nonce, id);
    if (record) await this.publishActions([record]);
  }
  async publishPendingTransactionsToStreamr(id: string, records: TransactionRecord[]) {
    await publishStream(id, records);
  }
  async publishActions(records: TransactionRecord[]) {
    if (!this.streamIds.length) return;
    const results = await Promise.allSettled(this.streamIds.map(id => this.publishPendingTransactionsToStreamr(id, records)));
    if (results.some(result => result.status === 'rejected')) {
      recordPublish('error');
      throw new Error('Streamr publication failed for one or more streams');
    }
    recordPublish('success', records.length);
  }
}
