import type { BatchTransactionPayload } from '../types';
import cron from 'node-cron';
import { contractsReady, rollup } from '../services/contracts';
import {
  getMeterByDevEui, latestSignedAccount, pendingAccounts, recordAccount,
  accountDeviceId, rememberAccountDevice, retireAccount,
} from '../store/sqlite';
import { notifyHook } from './utils';
import { InvalidAccount, parseAccount, PAYLOAD_BYTES, verifyAccount } from './protocol/account';
import { createLogger } from '../utils/logger';

const log = createLogger('[accounts]');
const ACCOUNT_UNIT_MWH = 256n;

async function checkLayout() {
  const [format, bits, unit] = await Promise.all([rollup.FORMAT(), rollup.ACCOUNT_BITS(), rollup.ACCOUNT_UNIT_MWH()]);
  if (format !== 0n || bits !== 56n || unit !== ACCOUNT_UNIT_MWH) throw new Error('Incompatible Rollup');
}

// The Rollup supplies a lower bound, never a replacement for signed evidence.
// Read SQLite last so reports arriving during the RPC are included.
async function recoveryReply(id: number, key: string): Promise<Buffer | undefined> {
  const minimum = BigInt(await rollup.account(id));
  if (await rollup.publicKey(id) !== key) throw new Error('Meter key changed during recovery');
  const raw = latestSignedAccount(id, key);
  if (raw === undefined) {
    log.warn('No signed recovery checkpoint for meter ' + id);
    return;
  }
  if (raw.length !== 2 * PAYLOAD_BYTES) throw new Error('Malformed account checkpoint');
  const { message, signature, payload } = parseAccount(Buffer.from(raw, 'hex'));
  const total = verifyAccount(message, signature, Buffer.from(key.slice(2), 'hex'));
  if (total === 0n || total < minimum) {
    log.warn('No current signed recovery checkpoint for meter ' + id);
    return;
  }
  return payload;
}

export async function collectAccount(data: Buffer, devEui: string, suppliedId?: number): Promise<Buffer | undefined> {
  return (await acceptAccount(data, devEui, suppliedId)).reply;
}

// Managed replicas also need the authenticated route for subsequent keyless frames.
export async function acceptAccount(data: Buffer, devEui: string, suppliedId?: number) {
  const { message, signature, payload, extra, total } = parseAccount(data);
  const cached = accountDeviceId(devEui);
  const known = cached ?? getMeterByDevEui(devEui)?.tokenId;
  if (known !== undefined && suppliedId !== undefined && suppliedId !== known) {
    throw new InvalidAccount('Conflicting meter ID');
  }
  let id = suppliedId ?? known;
  // This adapter recognizes a 32-byte key extension. Longer telemetry is opaque
  // once routed. A first contact without an ID needs the key before any telemetry.
  const keyHint = extra.length === 32 || (id === undefined && extra.length > 32)
    ? extra.subarray(0, 32) : undefined;
  if (id === undefined && !keyHint) throw new InvalidAccount('Missing meter ID or key');
  if (keyHint) verifyAccount(message, signature, keyHint);
  await contractsReady();
  await checkLayout();
  // Reverse lookup only supplies a candidate ID, even for retired keys. Always check
  // the active signer below, including for IDs supplied by an envelope or the cache.
  if (id === undefined) id = Number(await rollup.m3terId('0x' + keyHint!.toString('hex')));
  if (!Number.isSafeInteger(id) || id < 0 || id >= 2 ** 34) throw new InvalidAccount('Invalid meter ID');
  const key: string = await rollup.publicKey(id);
  if (keyHint) {
    if (key !== '0x' + keyHint.toString('hex')) throw new InvalidAccount('Inactive meter key');
  } else {
    verifyAccount(message, signature, Buffer.from(key.slice(2), 'hex'));
  }
  if (cached === undefined) rememberAccountDevice(devEui, id);
  if (total === 0n) return { id, key, reply: await recoveryReply(id, key) };
  storeAccount(id, key, payload, true);
  return { id, key };
}

function storeAccount(id: number, key: string, payload: Buffer, publish: boolean) {
  const reading = { m3ter_id: id, message: payload.toString('hex') };
  if (recordAccount(reading, key) && publish) void notifyHook('onAccount', reading);
}

// The caller verifies both signatures against the receipt key before this lookup.
// An old, rotated key cannot supply new state or stall the replay queue forever.
export async function mirrorAccount(id: number, key: string, devEui: string, evidence?: Buffer) {
  await contractsReady();
  await checkLayout();
  if (await rollup.publicKey(id) !== key) return;
  rememberAccountDevice(devEui, id);
  if (evidence) storeAccount(id, key, evidence, process.env.CONSOLE_ROLE === 'central');
}

export async function unsettledAccounts() {
  const readings: BatchTransactionPayload[] = [];
  await contractsReady();
  const pending = pendingAccounts();
  if (!pending.length) return readings;
  // Never apply settlement rules to a deployment using a different layout.
  try { await checkLayout(); }
  catch {
    log.warn('Deferring account pruning until the Rollup layout is verified');
    return pending.map(({m3ter_id, message}) => ({m3ter_id, message}));
  }
  for (const reading of pending) {
    const id = reading.m3ter_id;
    try {
      const confirmed: bigint = await rollup.account(id, { blockTag: 'finalized' });
      const total = BigInt('0x' + reading.message.slice(2, 18));
      if (confirmed >= total - total % ACCOUNT_UNIT_MWH) {
        retireAccount(reading);
        continue;
      }
      if (await rollup.publicKey(id) !== reading.signer) continue;
    } catch {
      // A previously authenticated reading can still be relayed during an RPC outage.
      log.warn('Deferring account pruning for meter ' + id);
    }
    readings.push({ m3ter_id: id, message: reading.message });
  }
  return readings;
}

export async function rebroadcastAccounts() {
  const readings = await unsettledAccounts();
  if (!readings.length) return;
  // Start scheduled transports once, independently of slow HTTP or Waku deliveries.
  const scheduled = notifyHook('onAccountBatch', readings);
  for (const reading of readings) await notifyHook('onAccount', reading);
  await scheduled;
}

export function startAccountPublisher() {
  let running = false;
  const run = async () => {
    if (running) return;
    running = true;
    try { await rebroadcastAccounts(); }
    catch { log.error('Account rebroadcast deferred'); }
    finally { running = false; }
  };
  cron.schedule(process.env.ACTION_REBROADCAST_CRON || '0 * * * *', run, {name:'accounts', noOverlap:true});
  void run();
}
