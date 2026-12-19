import { ed25519 } from '@noble/curves/ed25519';
import { encodeRegister, parseRegister } from '../../src/lib/protocol/register';
import { collectRegister, rebroadcastRegisters } from '../../src/lib/register-publisher';
import { handleMessage } from '../../src/services/mqtt';
import { rollup } from '../../src/services/contracts';
import { notifyHook } from '../../src/lib/utils';
import { describeReply } from '../../src/utils/report-log';
import setupDatabase, {
  deleteDatabase, pendingRegisters, recordRegister, registerDeviceId,
} from '../../src/store/sqlite';

jest.mock('../../src/services/contracts', () => ({
  contractsReady: jest.fn(), rollup: {
    FORMAT: jest.fn(), publicKey: jest.fn(), account: jest.fn(), m3terId: jest.fn(),
  },
}));
jest.mock('../../src/lib/utils', () => ({ notifyHook: jest.fn() }));
jest.mock('../../src/services/grpc', () => ({ enqueue: jest.fn() }));
jest.mock('../../src/lib/sync', () => ({ getLatestTransactionNonce: jest.fn() }));
jest.mock('mqtt', () => ({ connect: jest.fn() }));

const seed = Buffer.alloc(32, 42);
const key = Buffer.from(ed25519.getPublicKey(seed));
const keyHex = '0x' + key.toString('hex');
const devEui = 'aabbccddeeff1234';
const name = 'register-recovery-' + process.pid + '.db';
const previous = process.env.METER_FORMAT;
const max = (1n << 64n) - 1n;

function payload(total: bigint, withKey = false) {
  const data = encodeRegister(total);
  return Buffer.concat([data, ed25519.sign(data, seed), withKey ? key : Buffer.alloc(0)]);
}
function uplink(bytes: Buffer) {
  return Buffer.from(JSON.stringify({deviceInfo: {devEui}, fPort: 2, data: bytes.toString('base64')}));
}

beforeEach(() => {
  process.env.METER_FORMAT = '0';
  jest.resetAllMocks();
  (rollup.FORMAT as jest.Mock).mockResolvedValue(0n);
  (rollup.publicKey as jest.Mock).mockResolvedValue(keyHex);
  (rollup.m3terId as jest.Mock).mockResolvedValue(0n);
  (rollup.account as jest.Mock).mockResolvedValue(0n);
  setupDatabase(name);
});
afterEach(() => {
  deleteDatabase(name);
  if (previous === undefined) delete process.env.METER_FORMAT;
  else process.env.METER_FORMAT = previous;
});

test('first contact resolves ID zero, replies on FPort 2 and survives a Console restart', async () => {
  const sink = jest.fn();
  const boot = payload(0n, true);
  expect(boot).toHaveLength(105);
  await handleMessage(uplink(boot), sink);
  expect(rollup.m3terId).toHaveBeenCalledWith(keyHex);
  expect(sink).toHaveBeenCalledWith({
    devEui, fPort: 2, confirmed: false, bytes: [...Buffer.alloc(8), ...key],
  });
  expect(pendingRegisters()).toHaveLength(0);
  expect(notifyHook).not.toHaveBeenCalledWith('onRegister', expect.anything());

  setupDatabase(name);
  expect(registerDeviceId(devEui.toUpperCase())).toBe(0);
  const reading = payload(max);
  await handleMessage(uplink(reading), sink);
  expect(notifyHook).toHaveBeenCalledWith('onRegister', {m3ter_id: 0, message: reading.toString('hex')});
  expect(sink).toHaveBeenCalledTimes(1);
  await handleMessage(uplink(payload(0n)), sink);
  expect(rollup.m3terId).toHaveBeenCalledTimes(1);
  expect(sink).toHaveBeenCalledTimes(2);
  const bytes = sink.mock.calls[1][0].bytes;
  expect(Buffer.from(bytes).readBigUInt64BE()).toBe(max);
  expect(describeReply(bytes)).toBe('register recovery=' + max + 'mWh');
  expect(pendingRegisters()).toHaveLength(1);
});

test('nonzero first contact relays only the portable payload and recovers a higher chain total after pruning', async () => {
  const raw = Buffer.concat([payload(23n, true), Buffer.from('telemetry')]);
  expect(parseRegister(raw).payload).toEqual(payload(23n));
  expect(await collectRegister(raw, devEui)).toBeUndefined();
  expect(pendingRegisters()[0].message).toBe(payload(23n).toString('hex'));
  (rollup.account as jest.Mock).mockResolvedValue(max);
  expect((await collectRegister(payload(0n), devEui))!.readBigUInt64BE()).toBe(max);
  await rebroadcastRegisters();
  expect(pendingRegisters()).toHaveLength(0);
  expect((await collectRegister(payload(0n), devEui))!.readBigUInt64BE()).toBe(max);
});

test('only signed data for the current key can seed recovery', async () => {
  const boot = payload(0n, true);
  const invalid = Buffer.from(boot);
  invalid[18] ^= 1;
  for (const bad of [invalid, boot.subarray(0, 72), boot.subarray(0, 104), payload(0n)]) {
    await expect(collectRegister(bad, devEui)).rejects.toThrow();
  }
  expect(rollup.m3terId).not.toHaveBeenCalled();
  (rollup.m3terId as jest.Mock).mockRejectedValueOnce(new Error('KeyNotFound'));
  await expect(collectRegister(boot, devEui)).rejects.toThrow('KeyNotFound');
  (rollup.publicKey as jest.Mock).mockResolvedValueOnce('0x' + '00'.repeat(32));
  await expect(collectRegister(boot, devEui)).rejects.toThrow();
  expect(registerDeviceId(devEui)).toBeUndefined();
  expect(rollup.account).not.toHaveBeenCalled();
  await collectRegister(boot, devEui);
  await expect(collectRegister(boot, devEui, 1)).rejects.toThrow('Conflicting');
  (rollup.publicKey as jest.Mock).mockResolvedValueOnce(keyHex).mockResolvedValueOnce('0x'+'11'.repeat(32));
  await expect(collectRegister(boot, devEui)).rejects.toThrow('key changed');
  expect(pendingRegisters()).toHaveLength(0);
});

test('RPC failure sends no guess and a retry observes a concurrent higher reading', async () => {
  const sink = jest.fn();
  (rollup.account as jest.Mock).mockRejectedValueOnce(new Error('RPC unavailable'));
  await handleMessage(uplink(payload(0n, true)), sink);
  expect(sink).not.toHaveBeenCalled();
  (rollup.account as jest.Mock).mockImplementationOnce(async () => {
    await collectRegister(payload(12345n), devEui);
    return 345n;
  });
  await handleMessage(uplink(payload(0n)), sink);
  expect(Buffer.from(sink.mock.calls[0][0].bytes).readBigUInt64BE()).toBe(12345n);
});

test('ignore another signer and reject corrupt local evidence', async () => {
  const raw = payload(max);
  recordRegister({m3ter_id: 0, message: raw.toString('hex')}, '0x' + '23'.repeat(32));
  expect((await collectRegister(payload(0n, true), devEui))!.readBigUInt64BE()).toBe(0n);
  raw[10] ^= 1;
  recordRegister({m3ter_id: 0, message: raw.toString('hex')}, keyHex);
  await expect(collectRegister(payload(0n), devEui)).rejects.toThrow('Invalid register signature');
});
