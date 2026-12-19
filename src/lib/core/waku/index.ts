import cron from 'node-cron';
import { setTimeout as delay } from 'node:timers/promises';
import { actionBatches } from '../../action-batches';
import { getSyncedPendingTransactions } from '../../sync';
import { getTransactionByNonce } from '../../../store/sqlite';
import type { BatchTransactionPayload, DecodedPayload, Hooks, TransactionRecord } from '../../../types';

export default class implements Hooks {
  private url = process.env.WAKU_REST_URL?.trim();
  private topic = process.env.WAKU_CONTENT_TOPIC || '/m3tering/1/actions/raw';

  async onAfterInit() {
    if (process.env.METER_FORMAT === '0' && (!process.env.CONSOLE_ROLE || process.env.CONSOLE_ROLE === 'standalone')) return;
    if (!this.url || process.env.CONSOLE_ROLE === 'gateway') return;
    cron.schedule(process.env.ACTION_REBROADCAST_CRON || process.env.STREAMR_CRONSCHEDULE || '0 * * * *', async () => {
      await this.publishActions(await getSyncedPendingTransactions());
    }, { name: 'waku-publish-pending', noOverlap: true });
  }
  async onTransactionDistribution(id: number, current: DecodedPayload) {
    const record = getTransactionByNonce(current.nonce, id);
    if (record) await this.publishActions([record]);
  }
  async publishActions(records: TransactionRecord[]) {
    if (!this.url) return;
    for (const batch of actionBatches(records, true)) await this.send(batch, this.url);
  }
  async onRegister(reading: BatchTransactionPayload) {
    if (this.url) await this.send([reading], this.url);
  }
  private async send(batch: BatchTransactionPayload[], url: string) {
    const meter = Buffer.alloc(8);
    meter.writeBigUInt64BE(BigInt(batch[0].m3ter_id));
    const payload = Buffer.concat([meter, ...batch.map(a => Buffer.from(a.message, 'hex'))]).toString('base64');
    const response = await fetch(new URL('/messaging/v1/messages', url), {
      method: 'POST', headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ contentTopic: this.topic, payload, ephemeral: true }), signal: AbortSignal.timeout(10000)
    });
    if (!response.ok) throw new Error(`Waku submission returned HTTP ${response.status}`);
    const { messageHash } = await response.json() as {messageHash: string};
    if (!/^0x[0-9a-f]{64}$/i.test(messageHash)) throw new Error('Invalid Waku message hash');
    // The POST queues a local send. A "sent" event confirms handoff to a service peer.
    const deadline = Date.now() + 20000;
    let sent = false;
    while (!sent && Date.now() < deadline) {
      await delay(500);
      const status = await fetch(new URL('/messaging/v1/events/send/' + messageHash, url), {signal: AbortSignal.timeout(5000)});
      if (status.status === 404) continue;
      if (!status.ok) throw new Error(`Waku status returned HTTP ${status.status}`);
      const { events } = await status.json() as {events: {kind: string}[]};
      if (events.some(e => e.kind === 'error')) throw new Error('Waku peer delivery failed');
      sent = events.some(e => e.kind === 'sent' || e.kind === 'propagated');
    }
    if (!sent) throw new Error('Waku peer delivery is unconfirmed');
  }
}
