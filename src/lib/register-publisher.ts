import cron from 'node-cron';
import { contractsReady, rollup } from '../services/contracts';
import {
  getMeterByDevEui, pendingRegister, pendingRegisters, recordRegister,
  registerDeviceId, rememberRegisterDevice, retireRegister,
} from '../store/sqlite';
import { notifyHook } from './utils';
import { parseRegister, verifyRegister } from './protocol/register';
import { createLogger } from '../utils/logger';

const log = createLogger('[registers]');

function pendingTotal(id: number, key: string): bigint {
  const raw = pendingRegister(id, key);
  if (!raw) return 0n;
  // A bad local value must never seed the next meter signature.
  const { message, signature } = parseRegister(Buffer.from(raw, 'hex'));
  return verifyRegister(message, signature, Buffer.from(key.slice(2), 'hex'));
}

// FPort 2 recovery reply: uint64 BE mWh followed by the receiving meter's key.
// The device checks the key and accepts this only while awaiting recovery.
async function recoveryReply(id: number, key: string): Promise<Buffer> {
  const before = pendingTotal(id, key);
  const chain: bigint = await rollup.account(id);
  if (await rollup.publicKey(id) !== key) throw new Error('Register key changed during recovery');
  // Pruning or a higher uplink may have raced the RPC.
  const after = pendingTotal(id, key);
  const reply = Buffer.alloc(40);
  reply.writeBigUInt64BE([before, chain, after].reduce((a, b) => a > b ? a : b));
  Buffer.from(key.slice(2), 'hex').copy(reply, 8);
  return reply;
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
