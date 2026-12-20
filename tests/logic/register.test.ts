import { ed25519 } from '@noble/curves/ed25519';
import { encodeRegister, decodeRegister, verifyRegister } from '../../src/lib/protocol/register';
import setupDatabase, {deleteDatabase, pendingRegisters, recordRegister, retireRegister} from '../../src/store/sqlite';
import { collectRegister, rebroadcastRegisters } from '../../src/lib/register-publisher';
import { rollup } from '../../src/services/contracts';
import { notifyHook } from '../../src/lib/utils';

jest.mock('../../src/services/contracts', () => ({
  contractsReady: jest.fn(), rollup: {FORMAT: jest.fn(async () => 0n), publicKey: jest.fn(), account: jest.fn()}
}));
jest.mock('../../src/lib/utils', () => ({ notifyHook: jest.fn() }));

const vector = require('../register.json');
const key = Buffer.from(vector.key, 'hex');
const message = Buffer.from(vector.message, 'hex');
const signature = Buffer.from(vector.signature, 'hex');
const total = BigInt(vector.total);

test('format 0 round trips all eight register bytes, including values above Number precision', () => {
  expect(encodeRegister(total)).toEqual(message);
  expect(verifyRegister(message, signature, key)).toBe(total);
  for (const n of [0n, 1n, 600n, (1n << 64n) - 1n]) expect(decodeRegister(encodeRegister(n))).toBe(n);
  expect(() => encodeRegister(-1n)).toThrow();
  expect(() => encodeRegister(1n << 64n)).toThrow();
  for (const bytes of [message.subarray(1), Buffer.concat([message, Buffer.of(0)]), Buffer.from('010000000000000001','hex')]) {
    expect(() => decodeRegister(bytes)).toThrow();
  }
  expect(() => verifyRegister(encodeRegister(total-1n), signature, key)).toThrow();
  expect(() => verifyRegister(message, signature, Buffer.alloc(32))).toThrow();
});

test('publish authenticated maxima, ignore suffixes, and prune only a finalized register', async () => {
  const name = 'register-test-' + process.pid + '.db';
  setupDatabase(name);
  try {
    (rollup.publicKey as jest.Mock).mockResolvedValue('0x'+vector.key);
    const raw = Buffer.concat([message, signature]);
    await collectRegister(Buffer.concat([raw,Buffer.from('metadata')]), 'device', 7);
    await collectRegister(raw,'device',7);
    const small = encodeRegister(600n);
    await collectRegister(Buffer.concat([small, ed25519.sign(small,Buffer.alloc(32,42))]),'device',7);
    expect(notifyHook).toHaveBeenCalledTimes(1);
    expect(notifyHook).toHaveBeenCalledWith('onRegister',{m3ter_id:7,message:raw.toString('hex')});
    (rollup.account as jest.Mock).mockResolvedValueOnce(total-1n).mockResolvedValueOnce(total);
    await rebroadcastRegisters();
    expect(notifyHook).toHaveBeenCalledWith('onRegisterBatch', [{m3ter_id:7,message:raw.toString('hex')}]);
    expect(notifyHook).toHaveBeenCalledTimes(3);
    expect(rollup.account).toHaveBeenCalledWith(7,{blockTag:'finalized'});
    await rebroadcastRegisters();
    expect(pendingRegisters()).toHaveLength(0);
    const older = {m3ter_id:7, message:small.toString('hex')+vector.signature, signer:vector.key};
    recordRegister(older,vector.key);
    recordRegister({m3ter_id:7,message:raw.toString('hex')},vector.key);
    retireRegister(older);
    expect(pendingRegisters()[0].message).toEqual(raw.toString('hex'));
  } finally { deleteDatabase(name); }
});
