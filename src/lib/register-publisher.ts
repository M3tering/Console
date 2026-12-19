import cron from 'node-cron';
import { contractsReady, rollup } from '../services/contracts';
import { getMeterByDevEui, pendingRegisters, recordRegister, retireRegister } from '../store/sqlite';
import { notifyHook } from './utils';
import { MESSAGE_BYTES, verifyRegister } from './protocol/register';
import { createLogger } from '../utils/logger';

const log = createLogger('[registers]');

// This Console adapter accepts message || signature || optional telemetry.
// Changing the envelope does not change encodeRegister or verifyRegister.
export async function collectRegister(data: Buffer, devEui: string, suppliedId?: number) {
  const id = suppliedId ?? getMeterByDevEui(devEui)?.tokenId;
  if (id === undefined || !Number.isSafeInteger(id) || id < 0 || id >= 2 ** 34) {
    throw new Error('Missing or invalid register meter ID');
  }
  await contractsReady();
  if (await rollup.FORMAT() !== 0n) throw new Error('Incompatible Rollup');
  const key: string = await rollup.publicKey(id);
  const message = data.subarray(0, MESSAGE_BYTES);
  const signature = data.subarray(MESSAGE_BYTES, MESSAGE_BYTES + 64);
  const total = verifyRegister(message, signature, Buffer.from(key.slice(2), 'hex'));
  if (!total) return;
  const reading = { m3ter_id: id, message: Buffer.concat([message, signature]).toString('hex') };
  if (recordRegister(reading, key)) void notifyHook('onRegister', reading);
}

export async function rebroadcastRegisters() {
  await contractsReady();
  for (const reading of pendingRegisters()) {
    const id = reading.m3ter_id;
    try {
      const confirmed: bigint = await rollup.account(id, { blockTag: 'finalized' });
      const total = BigInt('0x' + reading.message.slice(2, 18));
      if (confirmed >= total) {
        retireRegister(reading);
        continue;
      }
      if (await rollup.publicKey(id) !== reading.signer) continue;
    } catch {
      // A previously authenticated reading can still be relayed during an RPC outage.
      log.warn('Deferring register pruning for meter ' + id);
    }
    await notifyHook('onRegister', {m3ter_id: id, message: reading.message});
  }
}

export function startRegisters() {
  const run = () => rebroadcastRegisters().catch(() => log.error('Register rebroadcast deferred'));
  cron.schedule(process.env.ACTION_REBROADCAST_CRON || '0 * * * *', run, {name:'registers', noOverlap:true});
  void run();
}
