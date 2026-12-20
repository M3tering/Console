import { getSyncedPendingTransactions } from '../../src/lib/sync';
import * as store from '../../src/store/sqlite';
import { meterLatestNonceContractCall } from '../../src/utils/contracts';
jest.mock('../../src/services/contracts', () => ({}));
jest.mock('../../src/utils/contracts', () => ({ meterLatestNonceContractCall: jest.fn() }));
jest.mock('../../src/store/sqlite', () => ({ getAllMeterRecords: jest.fn(), getAllTransactionRecords: jest.fn(), getMeterByPublicKey: jest.fn(), getMeterByTokenId: jest.fn(), pruneTransactionsBefore: jest.fn(), updateMeterNonce: jest.fn() }));
test('batch reads wait for pruning and exclude failed meters and already confirmed nonces', async () => {
  const meters = [{ publicKey: 'a', tokenId: 1, latestNonce: 4 }, { publicKey: 'b', tokenId: 2, latestNonce: 4 }];
  (store.getAllMeterRecords as jest.Mock).mockReturnValue(meters);
  (store.getMeterByPublicKey as jest.Mock).mockImplementation(key => meters.find(meter => meter.publicKey === key));
  (store.getAllTransactionRecords as jest.Mock).mockReturnValue([{ identifier: 1, nonce: 2 }, { identifier: 1, nonce: 3 }, { identifier: 2, nonce: 3 }]);
  let resume!: (nonce: number) => void;
  (meterLatestNonceContractCall as jest.Mock).mockImplementationOnce(() => new Promise(resolve => { resume = resolve; })).mockRejectedValueOnce(new Error('RPC unavailable'));
  const batch = getSyncedPendingTransactions();
  expect(store.getAllTransactionRecords).not.toHaveBeenCalled();
  resume(2);
  await expect(batch).resolves.toEqual([{ identifier: 1, nonce: 3 }]);
  expect(store.pruneTransactionsBefore).toHaveBeenCalledWith(2, 1);
  expect((store.pruneTransactionsBefore as jest.Mock).mock.invocationCallOrder[0]).toBeLessThan((store.getAllTransactionRecords as jest.Mock).mock.invocationCallOrder[0]);
});

test('gateway rebroadcast scans unconfirmed rows without pruning retained gateway history', async () => {
  const { getPendingGatewayActions } = await import('../../src/lib/sync');
  jest.clearAllMocks();
  (store.getAllMeterRecords as jest.Mock).mockReturnValue([{tokenId: 7}]);
  (meterLatestNonceContractCall as jest.Mock).mockResolvedValue(10);
  (store.getAllTransactionRecords as jest.Mock).mockReturnValue([{identifier:7,nonce:10}, {identifier:7,nonce:11}]);
  expect(await getPendingGatewayActions()).toEqual([{identifier:7,nonce:11}]);
  expect(meterLatestNonceContractCall).toHaveBeenCalledWith(7, 'finalized');
  expect(store.pruneTransactionsBefore).not.toHaveBeenCalled();
});
test('backlogs are emitted in bounded per-meter nonce order with the original Streamr bytes', async () => {
  const { actionBatches } = await import('../../src/lib/action-batches');
  const raw = 'ab'.repeat(74);
  const records = Array.from({length: 1002}, (_, i) => ({identifier: 33, nonce: 1002-i, receivedAt:0,
    raw:(1002-i).toString(16).padStart(8,'0')+raw.slice(8)}));
  records.push({...records[0], identifier:32});
  const batches=[...actionBatches(records)];
  expect(batches.map(b=>b.length)).toEqual([1,...Array(10).fill(100),2]);
  expect(batches[1][0].message).toBe(records[1001].raw);
  expect([...actionBatches(records,true)][1][0].message).toBe(records[1001].raw.slice(0,144));
});

test('central and standalone publish only the unbroken run after the chain nonce; readings past a gap wait', async () => {
  jest.clearAllMocks();
  const meters = [{ publicKey: 'a', tokenId: 1, latestNonce: 9 }, { publicKey: 'b', tokenId: 2, latestNonce: 3 }];
  (store.getAllMeterRecords as jest.Mock).mockReturnValue(meters);
  (store.getMeterByPublicKey as jest.Mock).mockImplementation(key => meters.find(meter => meter.publicKey === key));
  // Meter 1: chain 4, so 5 and 6 can be proven; 8 and 9 sit past the missing 7. Meter 2: chain 1, 2 is missing.
  (store.getAllTransactionRecords as jest.Mock).mockReturnValue([9, 5, 8, 6].map(nonce => ({ identifier: 1, nonce })).concat([{ identifier: 2, nonce: 3 }]));
  (meterLatestNonceContractCall as jest.Mock).mockImplementation(async (id: number) => id === 1 ? 4 : 1);
  expect(await getSyncedPendingTransactions()).toEqual([{ identifier: 1, nonce: 5 }, { identifier: 1, nonce: 6 }]);
});

test('a gateway sees only part of the history, so its rebroadcast is not cut at holes', async () => {
  const { getPendingGatewayActions } = await import('../../src/lib/sync');
  jest.clearAllMocks();
  (store.getAllMeterRecords as jest.Mock).mockReturnValue([{ tokenId: 7 }]);
  (meterLatestNonceContractCall as jest.Mock).mockResolvedValue(10);
  (store.getAllTransactionRecords as jest.Mock).mockReturnValue([{ identifier: 7, nonce: 14 }, { identifier: 7, nonce: 15 }]);
  expect(await getPendingGatewayActions()).toEqual([{ identifier: 7, nonce: 14 }, { identifier: 7, nonce: 15 }]);
});
