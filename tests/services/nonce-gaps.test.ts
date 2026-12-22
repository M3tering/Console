import { resumePoint } from '../../src/lib/nonce-gaps';
import { handleMessage } from '../../src/services/mqtt';
import * as store from '../../src/store/sqlite';
import { getLatestTransactionNonce } from '../../src/lib/sync';
import { runHook, notifyHook, verifyPayloadSignature } from '../../src/lib/utils';
import { enqueue } from '../../src/services/grpc';
import { meterLatestNonceContractCall } from '../../src/utils/contracts';

jest.mock('mqtt', () => ({ connect: jest.fn() }));
jest.mock('../../src/services/grpc', () => ({ enqueue: jest.fn() }));
jest.mock('../../src/store/sqlite', () => ({ getAllTransactionRecords: jest.fn(), getMeterByDevEui: jest.fn(), getMeterByPublicKey: jest.fn(), getTransactionByNonce: jest.fn(), getReplyTransaction: jest.fn(), recordMeterTransaction: jest.fn(), recordMeterReading: jest.fn(), getMeterNoncesAfter: jest.fn(), getResumeHint: jest.fn(), saveMeter: jest.fn(), updateMeterDevEui: jest.fn(), updateMeterNonce: jest.fn() }));
jest.mock('../../src/lib/sync', () => ({ getLatestTransactionNonce: jest.fn() }));
jest.mock('../../src/utils/contracts', () => ({ meterIdFromPublicKeyContractCall: jest.fn(), meterLatestNonceContractCall: jest.fn() }));
jest.mock('../../src/lib/utils', () => ({ runHook: jest.fn(), notifyHook: jest.fn(), verifyPayloadSignature: jest.fn() }));

describe('resumePoint', () => {
  test('no gap: continue after the highest stored nonce, as before', () => {
    expect(resumePoint(10, 13, [11, 12, 13])).toEqual({ resume: 13, gap: false });
    expect(resumePoint(10, 10, [])).toEqual({ resume: 10, gap: false });
    expect(resumePoint(12, 10, [])).toEqual({ resume: 12, gap: false });
  });
  test('a gap after the chain nonce sends the meter back to the chain nonce', () => {
    expect(resumePoint(10, 20, [15, 16, 20])).toEqual({ resume: 10, gap: true });
  });
  test('while filling, continue after the end of the unbroken run; once closed, after the highest', () => {
    expect(resumePoint(10, 20, [11, 12, 15, 16])).toEqual({ resume: 12, gap: true });
    expect(resumePoint(10, 16, [11, 12, 13, 14, 15, 16])).toEqual({ resume: 16, gap: false });
  });
  test('readings removed while the meter nonce stayed: a gap with nothing stored beyond it', () => {
    expect(resumePoint(0, 1423, [])).toEqual({ resume: 0, gap: true });
  });
});

describe('meter reports with nonce gaps (central and standalone)', () => {
  const key = '0x' + 'ab'.repeat(32);
  const role = process.env.CONSOLE_ROLE;
  let meter: any, records: any[], chain: number;
  const uplink = (nonce: number, energy = 1000000) => {
    const data = Buffer.alloc(112);
    data.writeUInt32BE(nonce, 0); data.writeUInt32BE(energy, 4);
    Buffer.from(key.slice(2), 'hex').copy(data, 74);
    return Buffer.from(JSON.stringify({ deviceInfo: { devEui: 'device-a' }, data: data.toString('base64') }));
  };
  /** The nonce a reply tells the meter to continue after, if it carries one. */
  const replied = () => {
    const bytes: number[] = (enqueue as jest.Mock).mock.calls.at(-1)![1];
    return bytes.length === 13 ? Buffer.from(bytes.slice(1, 5)).readUInt32BE(0) : undefined;
  };
  const stored = () => records.map(r => r.nonce).sort((a, b) => a - b);
  beforeEach(() => {
    jest.resetAllMocks();
    process.env.CONSOLE_ROLE = 'standalone';
    chain = 10; records = [15, 16].map(nonce => ({ nonce, identifier: 1, raw: '00', receivedAt: 1 }));
    meter = { publicKey: key, tokenId: 1, latestNonce: 16, devEui: 'device-a' };
    (verifyPayloadSignature as jest.Mock).mockReturnValue(true);
    (runHook as jest.Mock).mockResolvedValue(true);
    (notifyHook as jest.Mock).mockResolvedValue(undefined);
    (enqueue as jest.Mock).mockResolvedValue(undefined);
    (meterLatestNonceContractCall as jest.Mock).mockImplementation(async () => chain);
    (store.getMeterByPublicKey as jest.Mock).mockImplementation(() => ({ ...meter }));
    (store.getMeterByDevEui as jest.Mock).mockImplementation(() => ({ ...meter }));
    (getLatestTransactionNonce as jest.Mock).mockImplementation(async () => meter.latestNonce);
    (store.updateMeterNonce as jest.Mock).mockReturnValue(true);
    (store.getAllTransactionRecords as jest.Mock).mockImplementation(() => records);
    (store.getTransactionByNonce as jest.Mock).mockImplementation(n => records.find(r => r.nonce === n));
    (store.getReplyTransaction as jest.Mock).mockImplementation(n => records.find(r => r.nonce === n));
    (store.getMeterNoncesAfter as jest.Mock).mockImplementation((_, after) => stored().filter(n => n > after));
    (store.recordMeterReading as jest.Mock).mockImplementation((_, record) => { records.push(record); meter.latestNonce = Math.max(meter.latestNonce, record.nonce); });
    (store.recordMeterTransaction as jest.Mock).mockImplementation((_, record) => { records.push(record); meter.latestNonce = record.nonce; });
  });
  afterAll(() => { if (role === undefined) delete process.env.CONSOLE_ROLE; else process.env.CONSOLE_ROLE = role; });

  test('asking for its nonce, the meter is told the chain nonce, not the highest stored one', async () => {
    await handleMessage(uplink(0));
    expect(replied()).toBe(10);
  });

  test('a reading past the gap is neither recorded nor answered, so the meter resets and asks', async () => {
    await handleMessage(uplink(17));
    expect(stored()).toEqual([15, 16]);
    expect(enqueue).not.toHaveBeenCalled();
    await handleMessage(uplink(0));
    expect(replied()).toBe(10);
  });

  test('the meter fills the gap; its next, already-held nonce goes unanswered until it asks, then it is sent past them', async () => {
    for (const nonce of [11, 12, 13, 14]) {
      await handleMessage(uplink(nonce));
      expect(replied()).toBeUndefined(); // a plain reply: the meter keeps counting
    }
    expect(stored()).toEqual([11, 12, 13, 14, 15, 16]);
    expect(store.recordMeterReading).toHaveBeenCalledTimes(4);
    (enqueue as jest.Mock).mockClear();
    await handleMessage(uplink(15)); // already held
    expect(enqueue).not.toHaveBeenCalled();
    await handleMessage(uplink(0));
    expect(replied()).toBe(16);
    await handleMessage(uplink(17)); // no gap any more: the normal path
    expect(store.recordMeterTransaction).toHaveBeenCalledTimes(1);
    expect(stored()).toContain(17);
  });

  test('a repeat of a gap-filling reading is acknowledged once', async () => {
    await handleMessage(uplink(11));
    await handleMessage(uplink(11));
    expect(stored().filter(n => n === 11)).toHaveLength(1);
    expect(enqueue).toHaveBeenCalledTimes(2);
    expect(replied()).toBeUndefined();
  });

  test('a gateway that holds the whole history (no word from central) detects the gap like central', async () => {
    process.env.CONSOLE_ROLE = 'gateway';
    (store.getResumeHint as jest.Mock).mockReturnValue(null);
    await handleMessage(uplink(17));
    expect(enqueue).not.toHaveBeenCalled();
    await handleMessage(uplink(0));
    expect(replied()).toBe(10);
    await handleMessage(uplink(11));
    expect(stored()).toEqual([11, 15, 16]);
  });

  test('a gateway follows where central said the meter continues, not holes in its partial view', async () => {
    process.env.CONSOLE_ROLE = 'gateway';
    // Central said: continue after 12 (13 and 14 are missing). The gateway holds only 15 and 16.
    (store.getResumeHint as jest.Mock).mockReturnValue(12);
    await handleMessage(uplink(0));
    expect(replied()).toBe(12);
    await handleMessage(uplink(13));
    await handleMessage(uplink(14));
    expect(stored()).toEqual([13, 14, 15, 16]);
    (enqueue as jest.Mock).mockClear();
    await handleMessage(uplink(0)); // gap closed: past the readings already held
    expect(replied()).toBe(16);
  });

  test('a gateway told by central there is no gap continues after the highest nonce', async () => {
    process.env.CONSOLE_ROLE = 'gateway';
    (store.getResumeHint as jest.Mock).mockReturnValue(16);
    await handleMessage(uplink(17));
    expect(stored()).toEqual([15, 16, 17]);
    expect(store.recordMeterTransaction).toHaveBeenCalledTimes(1);
  });

  test('when the chain cannot be read, nothing changes from before', async () => {
    (meterLatestNonceContractCall as jest.Mock).mockRejectedValue(new Error('RPC down'));
    await handleMessage(uplink(17));
    expect(stored()).toEqual([15, 16, 17]);
  });

  test('without a gap, out-of-sequence reports are still rejected without a reply', async () => {
    records = [11, 12].map(nonce => ({ nonce, identifier: 1, raw: '00', receivedAt: 1 })); meter.latestNonce = 12;
    await handleMessage(uplink(20));
    expect(enqueue).not.toHaveBeenCalled();
    expect(notifyHook).toHaveBeenCalledWith('onMessageError', expect.any(Error));
  });
});
