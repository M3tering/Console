import fs from "fs";
import Database from "better-sqlite3";
import type { Database as DatabaseType, Statement as DatabaseStatementType } from "better-sqlite3";
import { MeterRecord, TransactionRecord } from "../types";
import { createLogger } from "../utils/logger";
import type { BillingSnapshot } from '../central/processor';

const logger = createLogger("[sqlite]");

// meter queries
let db: DatabaseType;
let insertMeterQuery: DatabaseStatementType;
let getMeterByPublicKeyQuery: DatabaseStatementType;
let getMeterByDevEuiQuery: DatabaseStatementType;
let getMeterByTokenIdQuery: DatabaseStatementType;
let getAllMetersQuery: DatabaseStatementType;
let deleteMeterByPublicKeyQuery: DatabaseStatementType;
let updateMeterNonceQuery: DatabaseStatementType;
let updateMeterDevEuiQuery: DatabaseStatementType;
// transaction queries
let createTransactionQuery: DatabaseStatementType;
let getTransactionByNonceQuery: DatabaseStatementType;

/** The meter each target's last history batch came from. Batches take turns between meters, so a
 * meter central keeps refusing (for example one whose key the contract has since moved to another
 * token) cannot hold every other meter's history, and with it pruning, on the gateway forever. */
const historyTurn = new Map<string, number>();

/**
 * setup database
 *
 * @param databaseName name of the database file
 */
export default function setupDatabase(databaseName = "m3tering.db") {
  if (db?.open) db.close();
  historyTurn.clear();
  fs.mkdirSync("./.data", { recursive: true });
  db = new Database(`./.data/${databaseName}`, {});
  if(process.env.CONSOLE_ROLE==='central'||process.env.CONSOLE_ROLE==='gateway'){
    db.pragma('journal_mode = WAL');db.pragma('synchronous = FULL');db.pragma('busy_timeout = 5000');
  }

  // Preserve pending and settled evidence and device routing from earlier
  // Dénoncer databases. Rename both tables atomically before creating fresh ones.
  db.transaction(() => {
    const table = db.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name=?");
    if (table.get('registers')) db.exec('ALTER TABLE registers RENAME TO accounts');
    if (table.get('register_devices')) db.exec('ALTER TABLE register_devices RENAME TO account_devices');
    db.exec(`CREATE TABLE IF NOT EXISTS accounts (
      identifier INTEGER NOT NULL, signer TEXT NOT NULL, raw TEXT NOT NULL,
      pending INTEGER NOT NULL DEFAULT 1, PRIMARY KEY(identifier,signer));
      CREATE TABLE IF NOT EXISTS account_devices (
        devEui TEXT PRIMARY KEY COLLATE NOCASE, identifier INTEGER NOT NULL)`);
    // Older format-zero databases contain only pending readings.
    if (!db.prepare("SELECT 1 FROM pragma_table_info('accounts') WHERE name='pending'").get()) {
      db.exec('ALTER TABLE accounts ADD COLUMN pending INTEGER NOT NULL DEFAULT 1');
    }
  }).immediate();
  initializeTransactionsTable();
  initializeMetersTable();
  db.exec(`CREATE TABLE IF NOT EXISTS gateway_history_receipts (
    target TEXT NOT NULL, identifier INTEGER NOT NULL, nonce INTEGER NOT NULL, raw TEXT NOT NULL,
    PRIMARY KEY(target, identifier, nonce));
    -- Where the deciding Console (central) last said a meter continues, so a gateway that holds only
    -- part of the history steers the meter the same way when it has to decide alone (see resumePoint).
    CREATE TABLE IF NOT EXISTS meter_resume_hints (
    identifier INTEGER PRIMARY KEY, resume INTEGER NOT NULL, updatedAt INTEGER NOT NULL);
    CREATE TABLE IF NOT EXISTS gateway_reply_checkpoints (
    identifier INTEGER PRIMARY KEY, nonce INTEGER NOT NULL, receivedAt INTEGER NOT NULL, raw TEXT NOT NULL);
    -- Lookups by meter. Without these every per-meter prune, history read and DevEUI lookup
    -- scanned the whole table, which grows with every reading central keeps.
    CREATE INDEX IF NOT EXISTS transactions_by_meter ON transactions(identifier, nonce);
    CREATE INDEX IF NOT EXISTS meters_by_token ON meters(tokenId);
    CREATE INDEX IF NOT EXISTS meters_by_deveui ON meters(devEui);`);
  prepareQueries();
}

export function deleteDatabase(databaseName = "m3tering.db") {
  try {
    db.exec(`DROP TABLE IF EXISTS meters`);
    db.exec(`DROP TABLE IF EXISTS transactions`);
    db.close();
    fs.unlinkSync(`./.data/${databaseName}`);
  } catch (err: any) {
    logger.error("Failed to delete database:", err);
  }
}

/**
 * Initialize the transactions table.
 *
 * @notice `identifier` can be either its public key or a specific Token ID.
 */
function initializeTransactionsTable() {
  return db.exec(`
        CREATE TABLE IF NOT EXISTS transactions (
            nonce INTEGER,
            identifier INTEGER, -- Meter token ID
            receivedAt INTEGER,
            raw TEXT,

            UNIQUE(nonce, identifier)
        )
    `);
}

/**
 * Initialize the meters table.
 */
function initializeMetersTable() {
  return db.exec(`
        CREATE TABLE IF NOT EXISTS meters (
            publicKey TEXT,
            devEui TEXT,
            tokenId INTEGER,
            latestNonce INTEGER DEFAULT -1,

            UNIQUE(publicKey, tokenId)
        )
    `);
}

// Prepared statements for meter operations
function prepareQueries() {
  // meter queries
  insertMeterQuery = db.prepare(`
    INSERT OR REPLACE INTO meters (publicKey, devEui, tokenId, latestNonce)
    VALUES (@publicKey, @devEui, @tokenId, @latestNonce)
  `);

  getMeterByPublicKeyQuery = db.prepare(`
    SELECT publicKey, devEui, tokenId, latestNonce FROM meters WHERE publicKey = ?
  `);

  getMeterByDevEuiQuery = db.prepare(`
    SELECT publicKey, devEui, tokenId, latestNonce FROM meters WHERE devEui = ?
  `);

  getMeterByTokenIdQuery = db.prepare(`
    SELECT publicKey, devEui, tokenId, latestNonce FROM meters WHERE tokenId = ?
  `);

  getAllMetersQuery = db.prepare(`
    SELECT publicKey, devEui, tokenId, latestNonce FROM meters
  `);

  deleteMeterByPublicKeyQuery = db.prepare(`
    DELETE FROM meters WHERE publicKey = ?
  `);

  updateMeterNonceQuery = db.prepare(`
    UPDATE meters SET latestNonce = ? WHERE publicKey = ?
  `);

  updateMeterDevEuiQuery = db.prepare(`
    UPDATE meters SET devEui = ? WHERE publicKey = ?
  `);

  // transaction queries
  createTransactionQuery = db.prepare(`
    INSERT INTO transactions (nonce, identifier, receivedAt, raw)
    VALUES (@nonce, @identifier, @receivedAt, @raw)
  `);

  getTransactionByNonceQuery = db.prepare(`
    SELECT * FROM transactions WHERE nonce = ? AND identifier = ?
  `);
}

// Meter management functions
export function saveMeter(meterData: MeterRecord): void {
  try {
    insertMeterQuery.run({
      publicKey: meterData.publicKey,
      tokenId: meterData.tokenId,
      latestNonce: meterData.latestNonce,
      devEui: meterData.devEui ?? null,
    });
  } catch (err: any) {
    logger.error("Failed to save meter:", err);
    throw err;
  }
}

export function getMeterByPublicKey(publicKey: string): MeterRecord | null {
  try {
    const result = getMeterByPublicKeyQuery.get(publicKey) as MeterRecord | undefined;
    return result || null;
  } catch (err: any) {
    logger.error("Failed to get meter:", err);
    return null;
  }
}

export function getMeterByDevEui(devEui: string): MeterRecord | null {
  try {
    const result = getMeterByDevEuiQuery.get(devEui) as MeterRecord | undefined;
    return result || null;
  } catch (err: any) {
    logger.error("Failed to get meter by DevEui:", err);
    return null;
  }
}

export function getMeterByTokenId(tokenId: number): MeterRecord | null {
  try {
    const result = getMeterByTokenIdQuery.get(tokenId) as MeterRecord | undefined;
    return result || null;
  } catch (err: any) {
    logger.error("Failed to get meter:", err);
    return null;
  }
}

export function getAllMeterRecords(): MeterRecord[] {
  try {
    const results = getAllMetersQuery.all() as MeterRecord[];
    return results;
  } catch (err: any) {
    logger.error("Failed to get all meters:", err);
    return [];
  }
}

export function deleteMeterByPublicKey(publicKey: string): boolean {
  try {
    const result = deleteMeterByPublicKeyQuery.run(publicKey);
    const deleted = result.changes > 0;
    if (!deleted) {
      logger.info("Meter not found for deletion:", { publicKey });
    }
    return deleted;
  } catch (err: any) {
    logger.error("Failed to delete meter:", err);
    return false;
  }
}

export function updateMeterNonce(publicKey: string, nonce: number): boolean {
  try {
    const result = updateMeterNonceQuery.run(nonce, publicKey);
    const updated = result.changes > 0;
    if (!updated) {
      logger.info("Meter not found for nonce update:", { publicKey });
    }
    return updated;
  } catch (err: any) {
    logger.error("Failed to update meter nonce:", err);
    return false;
  }
}

export function updateMeterDevEui(publicKey: string, devEui: string): boolean {
  try {
    const result = updateMeterDevEuiQuery.run(devEui, publicKey);
    const updated = result.changes > 0;
    if (!updated) {
      logger.info("Meter not found for DevEui update:", { publicKey });
    }
    return updated;
  } catch (err: any) {
    logger.error("Failed to update meter DevEui:", err);
    return false;
  }
}

export function getTransactionByNonce(nonce: number, identifier: number): TransactionRecord | null {
  try {
    const result = getTransactionByNonceQuery.get(nonce, identifier) as
      | TransactionRecord
      | undefined;
    return result || null;
  } catch (err: any) {
    logger.error("Failed to get transaction by nonce:", err);
    return null;
  }
}

// Transaction insertion function
export function insertTransaction(transactionData: TransactionRecord): void {
  try {
    const existingTransaction = getTransactionByNonce(
      transactionData.nonce,
      transactionData.identifier
    );

    if (existingTransaction) {
      throw new Error(`Transaction with nonce ${transactionData.nonce} already exists`);
    }

    createTransactionQuery.run(transactionData);
  } catch (err: any) {
    logger.error("Failed to insert transaction:", err);
    throw err;
  }
}

/** Persist a transaction and advance its meter nonce as one SQLite commit. */
export function recordMeterTransaction(publicKey: string, record: TransactionRecord): void {
  db.transaction(() => {
    createTransactionQuery.run(record);
    const result = db.prepare(`UPDATE meters SET latestNonce = ?
      WHERE publicKey = ? AND tokenId = ? AND latestNonce = ?`)
      .run(record.nonce, publicKey, record.identifier, record.nonce - 1);
    if (result.changes !== 1) throw new Error('Meter nonce changed or meter was not found');
  })();
}

/** Persist a reading that may fill a nonce gap: the meter's latest nonce only ever rises. */
export function recordMeterReading(publicKey: string, record: TransactionRecord): void {
  db.transaction(() => {
    createTransactionQuery.run(record);
    const result = db.prepare(`UPDATE meters SET latestNonce = MAX(latestNonce, ?) WHERE publicKey = ? AND tokenId = ?`)
      .run(record.nonce, publicKey, record.identifier);
    if (result.changes !== 1) throw new Error('Meter was not found');
  })();
}

/** Stored reading nonces above `nonce` for one meter, ascending. */
export function getMeterNoncesAfter(tokenId: number, nonce: number): number[] {
  return db.prepare(`SELECT nonce FROM transactions WHERE identifier = ? AND nonce > ? ORDER BY nonce`).pluck().all(tokenId, nonce) as number[];
}

export function getAllTransactionRecords(): TransactionRecord[] {
  try {
    const results = db.prepare(`SELECT * FROM transactions`).all() as TransactionRecord[];
    return results;
  } catch (err: any) {
    logger.error("Failed to get all transactions:", err);
    return [];
  }
}

/** Managed reconciliation must distinguish an absent meter from a database
 * failure; unlike legacy UI lookups, errors here are deliberately propagated. */
export function readBillingSnapshot(devEui:string, decided?:number):BillingSnapshot {
  const meter=getMeterByDevEuiQuery.get(devEui) as MeterRecord|undefined;
  if(!meter)return {meter:null,transactions:[]};
  const transactions:TransactionRecord[]=[];
  // The reading just decided travels too: while a nonce gap is being filled it is not the latest one,
  // and the other decider needs it to know where the meter really is.
  if(decided!==undefined&&decided>0&&decided!==meter.latestNonce){
    const filled=getReplyTransaction(decided,meter.tokenId);if(filled)transactions.push(filled);
  }
  const transaction=getReplyTransaction(meter.latestNonce,meter.tokenId);if(transaction)transactions.push(transaction);
  return {meter,transactions};
}

/** Where the deciding Console last said this meter continues; null when it never said. */
export function getResumeHint(tokenId:number):number|null {
  const row=db.prepare('SELECT resume FROM meter_resume_hints WHERE identifier=?').get(tokenId) as {resume:number}|undefined;
  return row?row.resume:null;
}
export function setResumeHint(tokenId:number,resume:number):void {
  db.prepare(`INSERT INTO meter_resume_hints(identifier,resume,updatedAt) VALUES (?,?,?)
    ON CONFLICT(identifier) DO UPDATE SET resume=excluded.resume,updatedAt=excluded.updatedAt`).run(tokenId,resume,Date.now());
}

/** Authenticated managed-role reconciliation only. Validation of signatures and
 * token ownership happens in the caller before this all-or-nothing merge. */
export function mergeBillingSnapshot(snapshot: BillingSnapshot): void {
  if (!snapshot.meter) return;
  const meter = snapshot.meter;
  db.transaction(() => {
    const existing = getMeterByPublicKeyQuery.get(meter.publicKey) as MeterRecord|undefined;
    if (existing && existing.tokenId !== meter.tokenId) throw new Error('Conflicting meter registration.');
    for (const record of snapshot.transactions) {
      const previous = getReplyTransaction(record.nonce, record.identifier);
      if (previous && previous.raw !== record.raw) throw new Error('Conflicting transaction requires reconciliation; data was not overwritten.');
      if (!previous) createTransactionQuery.run(record);
    }
    insertMeterQuery.run({ ...meter, latestNonce: Math.max(existing?.latestNonce ?? -1, meter.latestNonce) });
  })();
}

/** Keep the last acknowledged reading outside the pending transaction table so
 * a confirmed, pruned report can still be acknowledged if the device retries it. */
export function getReplyTransaction(nonce: number, identifier: number): TransactionRecord | null {
  return (getTransactionByNonceQuery.get(nonce, identifier) as TransactionRecord | undefined)
    ?? (db.prepare('SELECT identifier,nonce,receivedAt,raw FROM gateway_reply_checkpoints WHERE identifier=? AND nonce=?')
      .get(identifier, nonce) as TransactionRecord | undefined) ?? null;
}

/** One meter per bounded batch; ascending nonces let central fill old gaps first.
 * Batches take turns between meters (see historyTurn). */
export function readGatewayHistory(target: string): BillingSnapshot | null {
  const next = (after: number) => db.prepare(`SELECT t.identifier FROM transactions t
    JOIN meters m ON m.tokenId=t.identifier
    WHERE t.identifier>? AND NOT EXISTS (SELECT 1 FROM gateway_history_receipts r
      WHERE r.target=? AND r.identifier=t.identifier AND r.nonce=t.nonce AND r.raw=t.raw)
    ORDER BY t.identifier,t.nonce LIMIT 1`).get(after, target) as {identifier:number} | undefined;
  const first = next(historyTurn.get(target) ?? -1) ?? next(-1);
  if (!first) return null;
  historyTurn.set(target, first.identifier);
  const meter = getMeterByTokenIdQuery.get(first.identifier) as MeterRecord;
  const transactions = db.prepare(`SELECT t.* FROM transactions t WHERE t.identifier=? AND NOT EXISTS
    (SELECT 1 FROM gateway_history_receipts r WHERE r.target=? AND r.identifier=t.identifier AND r.nonce=t.nonce AND r.raw=t.raw)
    ORDER BY t.nonce LIMIT 100`).all(first.identifier, target) as TransactionRecord[];
  return { meter: {...meter, latestNonce: transactions[transactions.length - 1].nonce}, transactions };
}

/** An acknowledgment applies to the exact bytes central accepted, not a watermark. */
export function acknowledgeGatewayHistory(target: string, snapshot: BillingSnapshot): void {
  db.transaction(() => {
    for (const record of snapshot.transactions) {
      const local = getTransactionByNonceQuery.get(record.nonce, record.identifier) as TransactionRecord | undefined;
      if (!local || local.raw !== record.raw) continue;
      db.prepare(`INSERT INTO gateway_history_receipts VALUES (?,?,?,?)
        ON CONFLICT(target,identifier,nonce) DO UPDATE SET raw=excluded.raw`)
        .run(target, record.identifier, record.nonce, record.raw);
    }
  })();
}

/** Delete only chain-confirmed records whose exact contents reached this central. */
export function pruneGatewayHistory(target: string, tokenId: number, confirmedNonce: number): number {
  if (!Number.isSafeInteger(confirmedNonce) || confirmedNonce < 0) throw new Error('Invalid confirmed nonce.');
  return db.transaction(() => {
    const meter = getMeterByTokenIdQuery.get(tokenId) as MeterRecord | undefined;
    if (!meter) return 0;
    const latest = getTransactionByNonceQuery.get(meter.latestNonce, tokenId) as TransactionRecord | undefined;
    if (latest && latest.nonce <= confirmedNonce) {
      db.prepare(`INSERT INTO gateway_reply_checkpoints(identifier,nonce,receivedAt,raw) VALUES (@identifier,@nonce,@receivedAt,@raw)
        ON CONFLICT(identifier) DO UPDATE SET nonce=excluded.nonce,receivedAt=excluded.receivedAt,raw=excluded.raw`).run(latest);
    }
    const count = db.prepare(`DELETE FROM transactions WHERE identifier=? AND nonce<=? AND EXISTS
      (SELECT 1 FROM gateway_history_receipts r WHERE r.target=? AND r.identifier=transactions.identifier
        AND r.nonce=transactions.nonce AND r.raw=transactions.raw)`).run(tokenId, confirmedNonce, target).changes;
    db.prepare(`DELETE FROM gateway_history_receipts WHERE identifier=? AND NOT EXISTS
      (SELECT 1 FROM transactions t WHERE t.identifier=gateway_history_receipts.identifier AND t.nonce=gateway_history_receipts.nonce)`)
      .run(tokenId);
    return count;
  })();
}

export function pruneTransactionsBefore(nonce: number, meterNumber: number) {
  try {
    const result = db
      .prepare(`DELETE FROM transactions WHERE identifier = ? AND nonce < ?`)
      .run(meterNumber, nonce);
    // Runs for every meter on each catch-up pass; only report actual deletions.
    if (result.changes) logger.info(
      `Pruned ${result.changes} transactions for meter ${meterNumber} with nonce < ${nonce}`
    );
  } catch (err: any) {
    logger.error("Failed to prune transactions:", err);
  }
}

export function pruneTransactionsAfter(nonce: number, meterNumber: number) {
  try {
    const result = db
      .prepare(`DELETE FROM transactions WHERE identifier = ? AND nonce > ?`)
      .run(meterNumber, nonce);
    // Runs for every meter on each catch-up pass; only report actual deletions.
    if (result.changes) logger.info(
      `Pruned ${result.changes} transactions for meter ${meterNumber} with nonce > ${nonce}`
    );
  } catch (err: any) {
    logger.error("Failed to prune transactions:", err);
  }
}

type Reading = import('../types').BatchTransactionPayload;

// Keep format-zero routing independent of the legacy nonce and billing records.
export function accountDeviceId(devEui: string): number | undefined {
  return db.prepare('SELECT identifier FROM account_devices WHERE devEui=?')
    .pluck().get(devEui) as number | undefined;
}

export function rememberAccountDevice(devEui: string, id: number) {
  // Concurrent first reports cannot silently replace an established binding.
  const result = db.prepare('INSERT INTO account_devices VALUES (?, ?) ON CONFLICT(devEui) DO NOTHING')
    .run(devEui, id);
  if (!result.changes && accountDeviceId(devEui) !== id) throw new Error('Conflicting account device ID');
}

export function latestSignedAccount(id: number, signer: string): string | undefined {
  return db.prepare('SELECT raw FROM accounts WHERE identifier=? AND signer=?')
    .pluck().get(id, signer) as string | undefined;
}

// Fixed-width big-endian hex sorts in unsigned account order, even beyond
// SQLite's signed 64-bit integer limit. Keep rotations independent.
export function recordAccount(reading: Reading, signer: string): boolean {
  return db.prepare(`INSERT INTO accounts (identifier, signer, raw) VALUES (?, ?, ?)
    ON CONFLICT(identifier, signer) DO UPDATE SET raw=excluded.raw, pending=1
    WHERE substr(excluded.raw,3,16) > substr(accounts.raw,3,16)`)
    .run(reading.m3ter_id, signer, reading.message).changes === 1;
}

export function pendingAccounts() {
  return db.prepare('SELECT identifier AS m3ter_id, raw AS message, signer FROM accounts WHERE pending=1 ORDER BY identifier')
    .all() as (Reading & { signer: string })[];
}

export function retireAccount(reading: Reading & { signer: string }) {
  // Retain the signed checkpoint. Only stop relaying the exact settled report.
  db.prepare('UPDATE accounts SET pending=0 WHERE identifier=? AND signer=? AND raw=?')
    .run(reading.m3ter_id, reading.signer, reading.message);
}
