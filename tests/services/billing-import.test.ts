jest.mock('../../src/store/sqlite', () => ({ getMeterByPublicKey: jest.fn(), mergeBillingSnapshot: jest.fn(), readBillingSnapshot: jest.fn(), setResumeHint: jest.fn(), getMeterNoncesAfter: jest.fn() }));
jest.mock('../../src/utils/contracts', () => ({ meterIdFromPublicKeyContractCall: jest.fn(async () => 7), meterLatestNonceContractCall: jest.fn(async () => 100) }));
jest.mock('../../src/lib/utils', () => ({ verifyPayloadSignature: jest.fn(() => true), distributeManaged: jest.fn(async () => {}) }));
jest.mock('../../src/services/mqtt', () => ({ handleMessage: jest.fn() }));
import { importBillingSnapshot } from '../../src/central/billing';
import { getMeterByPublicKey, mergeBillingSnapshot, setResumeHint } from '../../src/store/sqlite';
import { verifyPayloadSignature } from '../../src/lib/utils';
import type { BillingSnapshot } from '../../src/central/processor';

const publicKey = `0x${'a'.repeat(64)}`;
const record = (nonce: number) => { const raw = Buffer.alloc(74); raw.writeUInt32BE(nonce, 0); return { nonce, identifier: 7, receivedAt: 1, raw: raw.toString('hex') }; };
const snapshot = (...nonces: number[]): BillingSnapshot => ({ meter: { devEui: 'fadf417b946e25ef', publicKey, tokenId: 7, latestNonce: Math.max(...nonces) }, transactions: nonces.map(record) });
beforeEach(() => { jest.clearAllMocks(); jest.spyOn(console, 'log').mockImplementation(() => {}); });
afterEach(() => jest.restoreAllMocks());

test('a meter new to central starts its history at the oldest signed record, then gaps are refused again', async () => {
  (getMeterByPublicKey as jest.Mock).mockReturnValue(undefined);
  // The chain has nonce 100; the gateway, which ran standalone first, replays 1246.
  await importBillingSnapshot(snapshot(1246));
  expect(mergeBillingSnapshot).toHaveBeenCalledTimes(1);
  // Now central knows the meter at 1246: the next record must follow on.
  (getMeterByPublicKey as jest.Mock).mockReturnValue({ publicKey, tokenId: 7, devEui: 'fadf417b946e25ef', latestNonce: 1246 });
  await importBillingSnapshot(snapshot(1247));
  await expect(importBillingSnapshot(snapshot(1250))).rejects.toThrow('gap before nonce 1250 (central can confirm up to 1246)');
  expect(mergeBillingSnapshot).toHaveBeenCalledTimes(2);
});

test('first contact still checks signatures and the token', async () => {
  (getMeterByPublicKey as jest.Mock).mockReturnValue(undefined);
  (verifyPayloadSignature as jest.Mock).mockReturnValueOnce(false);
  await expect(importBillingSnapshot(snapshot(1246))).rejects.toThrow('Invalid signed reconciliation record');
  await expect(importBillingSnapshot({ ...snapshot(1246), meter: { ...snapshot(1246).meter!, tokenId: 8 } })).rejects.toThrow('token does not match');
  expect(mergeBillingSnapshot).not.toHaveBeenCalled();
});

describe('gateways follow central\'s resume point', () => {
  const role = process.env.CONSOLE_ROLE;
  afterEach(() => { if (role === undefined) delete process.env.CONSOLE_ROLE; else process.env.CONSOLE_ROLE = role; });
  test('a gateway stores the resume point central sends, even on first contact with a gap-filling reading', async () => {
    process.env.CONSOLE_ROLE = 'gateway';
    (getMeterByPublicKey as jest.Mock).mockReturnValue(undefined);
    // Central accepted 113 (filling a gap) while it holds up to 1246; it says the meter continues after 113.
    await importBillingSnapshot({ ...snapshot(113, 1246), resume: 113 });
    expect(mergeBillingSnapshot).toHaveBeenCalledTimes(1);
    expect(setResumeHint).toHaveBeenCalledWith(7, 113);
  });
  test('an older central sends no resume point: the gateway continues after the highest nonce', async () => {
    process.env.CONSOLE_ROLE = 'gateway';
    (getMeterByPublicKey as jest.Mock).mockReturnValue({ publicKey, tokenId: 7, devEui: 'fadf417b946e25ef', latestNonce: 1246 });
    await importBillingSnapshot(snapshot(1247));
    expect(setResumeHint).toHaveBeenCalledWith(7, 1247);
  });
  test('central ignores any resume point and stores none', async () => {
    process.env.CONSOLE_ROLE = 'central';
    (getMeterByPublicKey as jest.Mock).mockReturnValue({ publicKey, tokenId: 7, devEui: 'fadf417b946e25ef', latestNonce: 1246 });
    await importBillingSnapshot({ ...snapshot(1247), resume: 5 });
    expect(setResumeHint).not.toHaveBeenCalled();
  });
});
