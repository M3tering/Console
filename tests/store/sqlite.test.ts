import setupDatabase, {
  saveMeter,
  getMeterByPublicKey,
  getAllMeterRecords,
  deleteMeterByPublicKey,
  updateMeterNonce,
  insertTransaction,
  deleteDatabase,
  getMeterByDevEui,
  updateMeterDevEui,
  getAllTransactionRecords,
  pruneTransactionsBefore,
  readBillingSnapshot,
  getResumeHint,
  setResumeHint,
} from "../../src/store/sqlite";

beforeEach(() => {
  setupDatabase("test.db");
});

afterEach(() => {
  // Clean up test database
  deleteDatabase("test.db");
});

it("should have no meters and transactions", () => {
  const meters = getAllMeterRecords();
  const transactions = getAllTransactionRecords();
  expect(meters).toHaveLength(0);
  expect(transactions).toHaveLength(0);
});

it("should insert meter without devEui", () => {
  const meterData = {
    publicKey: "test_public_key",
    tokenId: 1,
    latestNonce: 0,
    devEui: null,
  };
  saveMeter(meterData);

  const meters = getAllMeterRecords();
  expect(meters).toHaveLength(1);
});

it("should insert meter with devEui", () => {
  const meterData = {
    publicKey: "test_public_key",
    tokenId: 1,
    latestNonce: 0,
    devEui: "test_dev_eui",
  };
  saveMeter(meterData);

  const meters = getAllMeterRecords();
  expect(meters).toHaveLength(1);
  expect(meters[0].devEui).toBe("test_dev_eui");
});

it("should get meter by public key", () => {
  const meterData = {
    publicKey: "test_public_key",
    tokenId: 1,
    latestNonce: 0,
    devEui: "test_dev_eui",
  };
  saveMeter(meterData);

  const retrievedMeter = getMeterByPublicKey(meterData.publicKey);
  expect(retrievedMeter).toEqual(meterData);
});

it("should get meter by device EUI", () => {
  const meterData = {
    publicKey: "test_public_key",
    tokenId: 1,
    latestNonce: 0,
    devEui: "test_dev_eui",
  };
  saveMeter(meterData);

  const retrievedMeter = getMeterByDevEui(meterData.devEui);
  expect(retrievedMeter).toEqual(meterData);
});

it("should delete meter", () => {
  const meterData = {
    publicKey: "test_public_key",
    tokenId: 1,
    latestNonce: 0,
    devEui: "test_dev_eui",
  };
  saveMeter(meterData);
  const deleted = deleteMeterByPublicKey(meterData.publicKey);
  expect(deleted).toBe(true);
  const meters = getAllMeterRecords();
  expect(meters).toHaveLength(0);
});

it("should update meter nonce", () => {
  const meterData = {
    publicKey: "test_public_key",
    tokenId: 1,
    latestNonce: 0,
    devEui: "test_dev_eui",
  };
  saveMeter(meterData);

  const updated = updateMeterNonce(meterData.publicKey, 5);
  expect(updated).toBe(true);

  const updatedMeter = getMeterByPublicKey(meterData.publicKey);
  expect(updatedMeter?.latestNonce).toBe(5);
});

it("should update meter devEui", () => {
  const meterData = {
    publicKey: "test_public_key",
    tokenId: 1,
    latestNonce: 0,
    devEui: "test_dev_eui",
  };
  saveMeter(meterData);

  const updated = updateMeterDevEui(meterData.publicKey, "new_dev_eui");
  expect(updated).toBe(true);

  const updatedMeter = getMeterByPublicKey(meterData.publicKey);
  expect(updatedMeter?.devEui).toBe("new_dev_eui");
});

it("should insert transaction", () => {
  const transactionData = {
    nonce: 1,
    identifier: 0, // meter token ID
    receivedAt: Date.now(),
    raw: "",
  };
  insertTransaction(transactionData);

  const transactions = getAllTransactionRecords();
  expect(transactions).toHaveLength(1);
  expect(transactions[0]).toEqual({ ...transactionData });
});

it("should prune transactions before a given nonce for a specific meter", () => {
  const meterTokenId = 1;
  const nonceToPrune = 5;

  // Insert some transactions for the meter
  for (let i = 0; i < 10; i++) {
    insertTransaction({
      nonce: i,
      identifier: meterTokenId,
      receivedAt: Date.now(),
      raw: "",
    });
  }

  let transactions = getAllTransactionRecords();
  expect(transactions).toHaveLength(10);

  // Prune transactions
  pruneTransactionsBefore(nonceToPrune, meterTokenId);

  transactions = getAllTransactionRecords();
  expect(transactions).toHaveLength(5);
  expect(transactions.every((tx) => tx.nonce >= nonceToPrune)).toBe(true);
});

it('commits transaction and nonce together, rolling back when the nonce is stale', () => {
  const { recordMeterTransaction } = require('../../src/store/sqlite');
  saveMeter({ publicKey: 'atomic-meter', tokenId: 7, latestNonce: 0, devEui: 'dev' });
  recordMeterTransaction('atomic-meter', { identifier: 7, nonce: 1, receivedAt: 1, raw: '01' });
  expect(getMeterByPublicKey('atomic-meter')?.latestNonce).toBe(1);
  expect(() => recordMeterTransaction('atomic-meter', { identifier: 7, nonce: 3, receivedAt: 2, raw: '03' })).toThrow();
  expect(getAllTransactionRecords().map(tx => tx.nonce)).toEqual([1]);
  expect(getMeterByPublicKey('atomic-meter')?.latestNonce).toBe(1);
});

it("a billing snapshot carries the reading just decided as well as the latest one", () => {
  saveMeter({ publicKey: 'snap-meter', tokenId: 9, latestNonce: 20, devEui: 'aa00000000000009' } as any);
  for (const nonce of [12, 20]) insertTransaction({ identifier: 9, nonce, receivedAt: 1, raw: `0${nonce}` } as any);
  expect(readBillingSnapshot('aa00000000000009', 12).transactions.map(tx => tx.nonce)).toEqual([12, 20]);
  expect(readBillingSnapshot('aa00000000000009', 20).transactions.map(tx => tx.nonce)).toEqual([20]);
  expect(readBillingSnapshot('aa00000000000009').transactions.map(tx => tx.nonce)).toEqual([20]);
});

it("keeps one resume hint per meter", () => {
  expect(getResumeHint(9)).toBeNull();
  setResumeHint(9, 12); setResumeHint(9, 14);
  expect(getResumeHint(9)).toBe(14);
});
