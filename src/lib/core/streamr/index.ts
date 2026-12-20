import { streamrStreamIds } from '../../modules';
import cron from 'node-cron';
import { getSyncedPendingTransactions } from '../../sync';
import type { BatchTransactionPayload, Hooks, TransactionRecord } from '../../../types';
import { publishRegisters, publishStreams } from './transport';
import { recordPublish } from './state';

/** Streamr receives readings only on the publication schedule (and from Publish Now), in batches,
 * never one by one as they arrive: each run starts a Streamr node, and that costs CPU and bandwidth. */
export default class implements Hooks {
  private streamIds = streamrStreamIds();

  async onAfterInit() {
    if (process.env.METER_FORMAT === '0' && (!process.env.CONSOLE_ROLE || process.env.CONSOLE_ROLE === 'standalone')) return;
    if (process.env.CONSOLE_ROLE === 'gateway' || !this.streamIds.length) return;
    cron.schedule(process.env.ACTION_REBROADCAST_CRON || process.env.STREAMR_CRONSCHEDULE || '0 * * * *', async () => {
      const pending = await getSyncedPendingTransactions();
      if (pending.length) await this.publishActions(pending);
    }, { name: 'streamr-publish-pending-transactions', noOverlap: true });
  }
  async onRegisterBatch(readings: BatchTransactionPayload[]) {
    if (!this.streamIds.length || !readings.length) return;
    try { await publishRegisters(this.streamIds, readings); }
    catch (error) { recordPublish('error'); throw error; }
    recordPublish('success', readings.length);
  }
  async publishActions(records: TransactionRecord[]) {
    if (!this.streamIds.length) return;
    try { await publishStreams(this.streamIds, records); }
    catch (error) { recordPublish('error'); throw error; }
    recordPublish('success', records.length);
  }
}
