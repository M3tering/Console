import { ed25519 } from '@noble/curves/ed25519';
import { encodeAccount, decodeAccount, verifyAccount } from '../../src/lib/protocol/account';
import setupDatabase, {deleteDatabase, pendingAccounts, recordAccount, retireAccount} from '../../src/store/sqlite';
import { collectAccount, rebroadcastAccounts } from '../../src/lib/account-publisher';
import { rollup } from '../../src/services/contracts';
import { notifyHook } from '../../src/lib/utils';

jest.mock('../../src/services/contracts', () => ({
  contractsReady: jest.fn(), rollup: {ACCOUNT_UNIT_MWH: jest.fn(async () => 256n), ACCOUNT_BITS: jest.fn(async () => 56n), FORMAT: jest.fn(async () => 0n), publicKey: jest.fn(), account: jest.fn()}
}));
jest.mock('../../src/lib/utils', () => ({ notifyHook: jest.fn() }));

const vector = require('../account.json');
const key = Buffer.from(vector.key, 'hex');
const message = Buffer.from(vector.message, 'hex');
const signature = Buffer.from(vector.signature, 'hex');
const total = BigInt(vector.total);

test('format 0 round trips all eight account bytes, including values above Number precision', () => {
  expect(encodeAccount(total)).toEqual(message);
  expect(verifyAccount(message, signature, key)).toBe(total);
  for (const n of [0n, 1n, 600n, (1n << 64n) - 1n]) expect(decodeAccount(encodeAccount(n))).toBe(n);
  expect(() => encodeAccount(-1n)).toThrow();
  expect(() => encodeAccount(1n << 64n)).toThrow();
  for (const bytes of [message.subarray(1), Buffer.concat([message, Buffer.of(0)]), Buffer.from('010000000000000001','hex')]) {
    expect(() => decodeAccount(bytes)).toThrow();
  }
  expect(() => verifyAccount(encodeAccount(total-1n), signature, key)).toThrow();
  expect(() => verifyAccount(message, signature, Buffer.alloc(32))).toThrow();
});

test('publish authenticated maxima, ignore suffixes, and prune only a finalized account', async () => {
  const name = 'account-test-' + process.pid + '.db';
  setupDatabase(name);
  try {
    (rollup.publicKey as jest.Mock).mockResolvedValue('0x'+vector.key);
    const raw = Buffer.concat([message, signature]);
    await collectAccount(Buffer.concat([raw,Buffer.from('metadata')]), 'device', 7);
    await collectAccount(raw,'device',7);
    const small = encodeAccount(600n);
    await collectAccount(Buffer.concat([small, ed25519.sign(small,Buffer.alloc(32,42))]),'device',7);
    expect(notifyHook).toHaveBeenCalledTimes(1);
    expect(notifyHook).toHaveBeenCalledWith('onAccount',{m3ter_id:7,message:raw.toString('hex')});
    (rollup.account as jest.Mock).mockResolvedValueOnce((total & ~255n) - 256n).mockResolvedValueOnce(total & ~255n);
    await rebroadcastAccounts();
    expect(notifyHook).toHaveBeenCalledWith('onAccountBatch', [{m3ter_id:7,message:raw.toString('hex')}]);
    expect(notifyHook).toHaveBeenCalledTimes(3);
    expect(rollup.account).toHaveBeenCalledWith(7,{blockTag:'finalized'});
    await rebroadcastAccounts();
    expect(pendingAccounts()).toHaveLength(0);
    const older = {m3ter_id:7, message:small.toString('hex')+vector.signature, signer:vector.key};
    recordAccount(older,vector.key);
    recordAccount({m3ter_id:7,message:raw.toString('hex')},vector.key);
    retireAccount(older);
    expect(pendingAccounts()[0].message).toEqual(raw.toString('hex'));
  } finally { deleteDatabase(name); }
});
