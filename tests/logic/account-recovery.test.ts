import { ed25519 } from '@noble/curves/ed25519';
import { encodeAccount, parseAccount } from '../../src/lib/protocol/account';
import { collectAccount, rebroadcastAccounts } from '../../src/lib/account-publisher';
import Database from 'better-sqlite3';
import { enqueue } from '../../src/services/grpc';
import { handleMessage } from '../../src/services/mqtt';
import { rollup } from '../../src/services/contracts';
import { notifyHook } from '../../src/lib/utils';
import { describeReply } from '../../src/utils/report-log';
import setupDatabase, {
  deleteDatabase, pendingAccounts, recordAccount, accountDeviceId,
} from '../../src/store/sqlite';

jest.mock('../../src/services/contracts', () => ({
  contractsReady: jest.fn(), rollup: {
    ACCOUNT_UNIT_MWH: jest.fn(), ACCOUNT_BITS: jest.fn(), FORMAT: jest.fn(), publicKey: jest.fn(), account: jest.fn(), m3terId: jest.fn(),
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
const name = 'account-recovery-' + process.pid + '.db';
const previous = process.env.METER_FORMAT;
const max = (1n << 64n) - 1n;

function payload(total: bigint, withKey = false) {
  const data = encodeAccount(total);
  return Buffer.concat([data, ed25519.sign(data, seed), withKey ? key : Buffer.alloc(0)]);
}
function uplink(bytes: Buffer) {
  return Buffer.from(JSON.stringify({deviceInfo: {devEui}, fPort: 2, data: bytes.toString('base64')}));
}

beforeEach(() => {
  process.env.METER_FORMAT = '0';
  jest.resetAllMocks();
  (rollup.ACCOUNT_BITS as jest.Mock).mockResolvedValue(56n);
  (rollup.ACCOUNT_UNIT_MWH as jest.Mock).mockResolvedValue(256n);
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

test('first contact resolves ID zero without echoing a request, signed recovery survives restart', async () => {
  const sink = jest.fn();
  const boot = payload(0n, true);
  expect(boot).toHaveLength(105);
  await handleMessage(uplink(boot), sink);
  expect(rollup.m3terId).toHaveBeenCalledWith(keyHex);
  expect(sink).not.toHaveBeenCalled();
  expect(pendingAccounts()).toHaveLength(0);
  expect(notifyHook).not.toHaveBeenCalledWith('onAccount', expect.anything());

  setupDatabase(name);
  expect(accountDeviceId(devEui.toUpperCase())).toBe(0);
  const reading = payload(max);
  await handleMessage(uplink(reading), sink);
  expect(notifyHook).toHaveBeenCalledWith('onAccount', {m3ter_id: 0, message: reading.toString('hex')});
  expect(sink).not.toHaveBeenCalled();
  await handleMessage(uplink(payload(0n)), sink);
  expect(rollup.m3terId).toHaveBeenCalledTimes(1);
  expect(sink).toHaveBeenCalledTimes(1);
  expect(sink).toHaveBeenCalledWith({devEui, fPort: 4, confirmed: false, bytes: [...reading]});
  const bytes = sink.mock.calls[0][0].bytes;
  expect(ed25519.verify(Buffer.from(bytes.slice(9)), Buffer.from(bytes.slice(0, 9)), key)).toBe(true);
  expect(describeReply(bytes)).toBe('account recovery=' + max + 'mWh');
  expect(pendingAccounts()).toHaveLength(1);
});

test('settled evidence survives restart without rebroadcast and higher evidence replaces it', async () => {
  const raw = Buffer.concat([payload(23999n, true), Buffer.from('telemetry')]);
  expect(parseAccount(raw).payload).toEqual(payload(23999n));
  expect(await collectAccount(raw, devEui)).toBeUndefined();
  expect(pendingAccounts()[0].message).toBe(payload(23999n).toString('hex'));
  (rollup.account as jest.Mock).mockResolvedValue(23808n);
  await rebroadcastAccounts();
  setupDatabase(name);
  await collectAccount(payload(22999n), devEui);
  await collectAccount(payload(23999n), devEui);
  expect(pendingAccounts()).toHaveLength(0);
  await handleMessage(uplink(payload(0n)), undefined);
  expect(enqueue).toHaveBeenCalledWith(devEui, [...payload(23999n)], 4);
  expect(pendingAccounts()).toHaveLength(0);
  await collectAccount(payload(24000n), devEui);
  expect(pendingAccounts()).toHaveLength(1);
  expect(await collectAccount(payload(0n), devEui)).toEqual(payload(24000n));
});

test('a higher onchain total cannot be synthesized from a lower signed reading', async () => {
  const sink = jest.fn();
  (rollup.account as jest.Mock).mockResolvedValue(max & ~255n);
  await handleMessage(uplink(payload(0n, true)), sink);
  await collectAccount(payload(23999n), devEui);
  await handleMessage(uplink(payload(0n)), sink);
  await rebroadcastAccounts();
  await handleMessage(uplink(payload(0n)), sink);
  expect(sink).not.toHaveBeenCalled();
  await collectAccount(payload(max), devEui);
  await handleMessage(uplink(payload(0n)), sink);
  expect(sink).toHaveBeenCalledTimes(1);
  expect(sink.mock.calls[0][0].bytes).toEqual([...payload(max)]);
});

test('existing pending rows remain recoverable after upgrading SQLite', async () => {
  deleteDatabase(name);
  const db = new Database('./.data/' + name);
  db.exec('CREATE TABLE registers (identifier INTEGER, signer TEXT, raw TEXT, PRIMARY KEY(identifier,signer))');
  db.prepare('INSERT INTO registers VALUES (0,?,?)').run(keyHex, payload(11n).toString('hex'));
  db.close();
  setupDatabase(name);
  expect(pendingAccounts()).toHaveLength(1);
  expect(await collectAccount(payload(0n, true), devEui)).toEqual(payload(11n));
});

test('upgrading preserves account routing and settled evidence across restarts', async () => {
  deleteDatabase(name);
  const db = new Database('./.data/' + name);
  db.exec(`CREATE TABLE registers (identifier INTEGER, signer TEXT, raw TEXT, pending INTEGER,
    PRIMARY KEY(identifier,signer));
    CREATE TABLE register_devices (devEui TEXT PRIMARY KEY COLLATE NOCASE, identifier INTEGER NOT NULL)`);
  db.prepare('INSERT INTO registers VALUES (0,?,?,0)').run(keyHex, payload(max).toString('hex'));
  db.prepare('INSERT INTO register_devices VALUES (?,0)').run(devEui);
  db.close();
  setupDatabase(name);
  setupDatabase(name);
  expect(accountDeviceId(devEui.toUpperCase())).toBe(0);
  expect(pendingAccounts()).toHaveLength(0);
  expect(await collectAccount(payload(0n), devEui)).toEqual(payload(max));
  expect(rollup.m3terId).not.toHaveBeenCalled();
});

test('historical ID zero does not authorize enrollment, new evidence or recovery after rotation', async () => {
  (rollup.publicKey as jest.Mock).mockResolvedValue('0x' + '11'.repeat(32));
  for (const total of [512n, 0n]) {
    await expect(collectAccount(payload(total, true), devEui)).rejects.toThrow('Inactive meter key');
  }
  expect(rollup.m3terId).toHaveBeenCalledWith(keyHex);
  expect(rollup.publicKey).toHaveBeenCalledWith(0);
  expect(accountDeviceId(devEui)).toBeUndefined();
  expect(pendingAccounts()).toHaveLength(0);
  expect(rollup.account).not.toHaveBeenCalled();
});

test('only signed data for the current key can seed recovery', async () => {
  const boot = payload(0n, true);
  const invalid = Buffer.from(boot);
  invalid[18] ^= 1;
  for (const bad of [invalid, boot.subarray(0, 72), boot.subarray(0, 104), payload(0n)]) {
    await expect(collectAccount(bad, devEui)).rejects.toThrow();
  }
  expect(rollup.m3terId).not.toHaveBeenCalled();
  (rollup.m3terId as jest.Mock).mockRejectedValueOnce(new Error('KeyNotFound'));
  await expect(collectAccount(boot, devEui)).rejects.toThrow('KeyNotFound');
  (rollup.publicKey as jest.Mock).mockResolvedValueOnce('0x' + '00'.repeat(32));
  await expect(collectAccount(boot, devEui)).rejects.toThrow();
  expect(accountDeviceId(devEui)).toBeUndefined();
  expect(rollup.account).not.toHaveBeenCalled();
  await collectAccount(boot, devEui);
  await expect(collectAccount(boot, devEui, 1)).rejects.toThrow('Conflicting');
  (rollup.publicKey as jest.Mock).mockResolvedValueOnce(keyHex).mockResolvedValueOnce('0x'+'11'.repeat(32));
  await expect(collectAccount(boot, devEui)).rejects.toThrow('key changed');
  expect(pendingAccounts()).toHaveLength(0);
});

test('RPC failure sends no guess and a retry observes a concurrent higher reading', async () => {
  const sink = jest.fn();
  (rollup.account as jest.Mock).mockRejectedValueOnce(new Error('RPC unavailable'));
  await handleMessage(uplink(payload(0n, true)), sink);
  expect(sink).not.toHaveBeenCalled();
  (rollup.account as jest.Mock).mockImplementationOnce(async () => {
    await collectAccount(payload(12345n), devEui);
    return 12288n;
  });
  await handleMessage(uplink(payload(0n)), sink);
  expect(Buffer.from(sink.mock.calls[0][0].bytes)).toEqual(payload(12345n));
});

test('ignore another signer and reject corrupt local evidence', async () => {
  const raw = payload(max);
  recordAccount({m3ter_id: 0, message: raw.toString('hex')}, '0x' + '23'.repeat(32));
  expect(await collectAccount(payload(0n, true), devEui)).toBeUndefined();
  raw[10] ^= 1;
  recordAccount({m3ter_id: 0, message: raw.toString('hex')}, keyHex);
  await expect(collectAccount(payload(0n), devEui)).rejects.toThrow('Invalid account signature');
});

test('sub-unit evidence is recoverable after settlement and cannot replace a higher chain floor', async () => {
  await collectAccount(payload(255n, true), devEui);
  await rebroadcastAccounts();
  expect(pendingAccounts()).toHaveLength(0);
  expect(await collectAccount(payload(0n), devEui)).toEqual(payload(255n));
  (rollup.account as jest.Mock).mockResolvedValue(256n);
  expect(await collectAccount(payload(0n), devEui)).toBeUndefined();
  await collectAccount(payload(1999n), devEui);
  (rollup.ACCOUNT_BITS as jest.Mock).mockResolvedValue(64n);
  await rebroadcastAccounts();
  expect(pendingAccounts()).toHaveLength(1);
  await expect(collectAccount(payload(2000n), devEui)).rejects.toThrow('Incompatible Rollup');
});

test('a finalized mWh floor retires only its own interval and preserves exact recovery evidence', async () => {
  await collectAccount(payload(511n, true), devEui);
  (rollup.account as jest.Mock).mockResolvedValue(256n);
  await rebroadcastAccounts();
  expect(pendingAccounts()).toHaveLength(0);
  expect(await collectAccount(payload(0n), devEui)).toEqual(payload(511n));
  await collectAccount(payload(512n), devEui);
  await rebroadcastAccounts();
  expect(pendingAccounts()).toHaveLength(1);
  (rollup.ACCOUNT_UNIT_MWH as jest.Mock).mockResolvedValue(1000n);
  (rollup.account as jest.Mock).mockResolvedValue(1024n);
  await rebroadcastAccounts();
  expect(pendingAccounts()).toHaveLength(1);
  await expect(collectAccount(payload(0n), devEui)).rejects.toThrow('Incompatible Rollup');
});

test('the last 256 mWh interval preserves all 64 signed bits through settlement and recovery', async () => {
  const max = (1n << 64n) - 1n;
  await collectAccount(payload(max, true), devEui);
  (rollup.account as jest.Mock).mockResolvedValue(max - 511n);
  await rebroadcastAccounts();
  expect(pendingAccounts()).toHaveLength(1);
  (rollup.account as jest.Mock).mockResolvedValue(max - 255n);
  await rebroadcastAccounts();
  expect(pendingAccounts()).toHaveLength(0);
  expect(await collectAccount(payload(0n), devEui)).toEqual(payload(max));
});
