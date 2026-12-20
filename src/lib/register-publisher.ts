import type { BatchTransactionPayload } from '../types';
import cron from 'node-cron';
import { contractsReady, rollup } from '../services/contracts';
import {
  getMeterByDevEui, latestSignedRegister, pendingRegisters, recordRegister,
  registerDeviceId, rememberRegisterDevice, retireRegister,
} from '../store/sqlite';
import { notifyHook } from './utils';
import { parseRegister, PAYLOAD_BYTES, verifyRegister } from './protocol/register';
import { createLogger } from '../utils/logger';

const log = createLogger('[registers]');

// The Rollup supplies a lower bound, never a replacement for signed evidence.
// Read SQLite last so reports arriving during the RPC are included.
async function recoveryReply(id: number, key: string): Promise<Buffer | undefined> {
  const minimum: bigint = await rollup.account(id);
  if (await rollup.publicKey(id) !== key) throw new Error('Register key changed during recovery');
  const raw = latestSignedRegister(id, key);
  if (raw === undefined) {
    log.warn('No signed recovery checkpoint for meter ' + id);
    return;
  }
  if (raw.length !== 2 * PAYLOAD_BYTES) throw new Error('Malformed register checkpoint');
  const { message, signature, payload } = parseRegister(Buffer.from(raw, 'hex'));
  const total = verifyRegister(message, signature, Buffer.from(key.slice(2), 'hex'));
  if (total === 0n || total < minimum) {
    log.warn('No current signed recovery checkpoint for meter ' + id);
    return;
  }
  return payload;
}

export async function collectRegister(data: Buffer, devEui: string, suppliedId?: number): Promise<Buffer | undefined> {
  const { message, signature, payload, extra, total } = parseRegister(data);
  const cached = registerDeviceId(devEui);
  const known = cached ?? getMeterByDevEui(devEui)?.tokenId;
  if (known !== undefined && suppliedId !== undefined && suppliedId !== known) {
    throw new Error('Conflicting register meter ID');
  }
  let id = suppliedId ?? known;
  // This adapter recognizes a 32-byte key extension. Longer telemetry is opaque
  // once routed. A first contact without an ID needs the key before any telemetry.
  const keyHint = extra.length === 32 || (id === undefined && extra.length > 32)
    ? extra.subarray(0, 32) : undefined;
  if (id === undefined && !keyHint) throw new Error('Missing register meter ID or key');
  if (keyHint) verifyRegister(message, signature, keyHint);
  await contractsReady();
  if (await rollup.FORMAT() !== 0n) throw new Error('Incompatible Rollup');
  if (id === undefined) id = Number(await rollup.m3terId('0x' + keyHint!.toString('hex')));
  if (!Number.isSafeInteger(id) || id < 0 || id >= 2 ** 34) throw new Error('Invalid register meter ID');
  const key: string = await rollup.publicKey(id);
  if (keyHint) {
    if (key !== '0x' + keyHint.toString('hex')) throw new Error('Unregistered register key');
  } else {
    verifyRegister(message, signature, Buffer.from(key.slice(2), 'hex'));
  }
  if (cached === undefined) rememberRegisterDevice(devEui, id);
  if (total === 0n) return recoveryReply(id, key);
  const reading = { m3ter_id: id, message: payload.toString('hex') };
  if (recordRegister(reading, key)) void notifyHook('onRegister', reading);
}

export async function unsettledRegisters() {
  const readings: BatchTransactionPayload[] = [];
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
    readings.push({ m3ter_id: id, message: reading.message });
  }
  return readings;
}

export async function rebroadcastRegisters() {
  const readings = await unsettledRegisters();
  if (!readings.length) return;
  // Start scheduled transports once, independently of slow HTTP or Waku deliveries.
  const scheduled = notifyHook('onRegisterBatch', readings);
  for (const reading of readings) await notifyHook('onRegister', reading);
  await scheduled;
}

export function startRegisters() {
  let running = false;
  const run = async () => {
    if (running) return;
    running = true;
    try { await rebroadcastRegisters(); }
    catch { log.error('Register rebroadcast deferred'); }
    finally { running = false; }
  };
  cron.schedule(process.env.ACTION_REBROADCAST_CRON || '0 * * * *', run, {name:'registers', noOverlap:true});
  void run();
}
