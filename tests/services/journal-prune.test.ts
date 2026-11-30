import fs from 'fs';
import os from 'os';
import path from 'path';
import Database from 'better-sqlite3';
import { OperationJournal } from '../../src/central/operations';
import type { UplinkEvent } from '../../src/central/protocol';

const DAY = 86400000, HOUR = 3600000, now = Date.parse('2026-11-30T12:00:00Z');
const event = (id: string, devEui = '76913662fa0c823d', time?: string): UplinkEvent =>
  ({ deduplicationId: id, fPort: 2, deviceInfo: { devEui, applicationId: '257b5fe5-2a77-44ce-9244-047090f48e07' },
     data: Buffer.alloc(74).toString('base64'), ...(time ? { time } : {}) } as UplinkEvent);
const set = (j: OperationJournal, id: string, state: string, daysAgo: number, attempted = 0) =>
  j.db.prepare('UPDATE agent_operations SET state=?,receivedAt=?,attempted=? WHERE id=?').run(state, now - daysAgo * DAY, attempted, id);

test('settled reports older than the retention are removed; everything still needed is kept', () => {
  const j = new OperationJournal(':memory:', 100);
  try {
    for (const id of ['old-sent', 'old-replaced', 'old-uncertain', 'old-replay', 'old-unacked', 'old-acked', 'recent-sent', 'newest'])
      j.receive('gw', event(id));
    j.receive('gw', event('other-meter-newest', 'aaaaaaaaaaaaaaaa'));
    set(j, 'old-sent', 'enqueued', 10); set(j, 'old-replaced', 'superseded', 10);
    set(j, 'old-uncertain', 'uncertain', 10);                       // still unresolved
    set(j, 'old-replay', 'enqueued', 10); j.rememberReplay('central', { id: 'old-replay', state: 'decided', active: false, decision: null, snapshot: { meter: null, transactions: [] } });
    set(j, 'old-unacked', 'enqueued', 10, 1);                       // central hasn't acknowledged its result
    set(j, 'old-acked', 'enqueued', 10, 1); j.acknowledgeResult('old-acked', 'enqueued');
    set(j, 'recent-sent', 'enqueued', 0.5); set(j, 'newest', 'enqueued', 10); set(j, 'other-meter-newest', 'enqueued', 10);
    const totals = j.counts('gw');
    expect(j.prune(24 * HOUR, now)).toBe(3);
    const left = (j.db.prepare('SELECT id FROM agent_operations ORDER BY sequence').all() as Array<{ id: string }>).map(r => r.id);
    expect(left).toEqual(['old-uncertain', 'old-replay', 'old-unacked', 'recent-sent', 'newest', 'other-meter-newest']);
    expect(j.db.prepare('SELECT COUNT(*) n FROM agent_result_acks').get()).toEqual({ n: 0 }); // the removed report's ack went too
    const after = j.counts('gw');                                                              // running totals untouched
    expect([after.uncertain, after.reconciled, after.superseded]).toEqual([totals.uncertain, totals.reconciled, totals.superseded]);
  } finally { j.close(); }
});

test('a full journal refuses reports, and accepts them again once settled history is pruned', () => {
  const j = new OperationJournal(':memory:', 3);
  try {
    for (const id of ['a', 'b', 'c']) j.receive('gw', event(id));
    expect(() => j.receive('gw', event('d'))).toThrow('journal is full: 3 of 3 reports');
    set(j, 'a', 'superseded', 9); set(j, 'b', 'superseded', 9); set(j, 'c', 'enqueued', 9);
    expect(j.prune(24 * HOUR, now)).toBe(2);
    expect(() => j.receive('gw', event('d'))).not.toThrow();
  } finally { j.close(); }
});

test('an existing journal without arrival times gets them from the ChirpStack event time', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'journal-')), file = path.join(dir, 'operations.db');
  try {
    const old = new Database(file);
    old.exec(`CREATE TABLE agent_operations (sequence INTEGER PRIMARY KEY AUTOINCREMENT, id TEXT NOT NULL UNIQUE, gateway TEXT NOT NULL,
      devEui TEXT NOT NULL, fingerprint TEXT NOT NULL, event TEXT NOT NULL, owner TEXT, state TEXT NOT NULL, decision TEXT,
      attempted INTEGER NOT NULL DEFAULT 0, queueBefore TEXT NOT NULL DEFAULT '[]', queueId TEXT, uncertainCounted INTEGER NOT NULL DEFAULT 0)`);
    const insert = old.prepare("INSERT INTO agent_operations(id,gateway,devEui,fingerprint,event,state) VALUES (?,?,?,?,?,'enqueued')");
    insert.run('from-nov-18', 'gw', '76913662fa0c823d', 'f1', JSON.stringify(event('from-nov-18', undefined, '2026-11-18T13:41:38.990848714+00:00')));
    insert.run('latest', 'gw', '76913662fa0c823d', 'f2', JSON.stringify(event('latest', undefined, '2026-11-26T20:06:21+00:00')));
    old.close();
    const j = new OperationJournal(file, 10000);
    try {
      const at = (id: string) => (j.db.prepare('SELECT receivedAt FROM agent_operations WHERE id=?').get(id) as { receivedAt: number }).receivedAt;
      expect(at('from-nov-18')).toBe(Date.parse('2026-11-18T13:41:38.990Z'));
      expect(j.prune(24 * HOUR, now)).toBe(1); // Nov 18 is past retention; the meter's newest report is kept
    } finally { j.close(); }
  } finally { fs.rmSync(dir, { recursive: true, force: true }); }
});

test('near the limit, unacknowledged outcomes may go, but a handover central still needs never does', () => {
  const j = new OperationJournal(':memory:', 100);
  try {
    for (const id of ['unacked', 'handover', 'newest']) j.receive('gw', event(id));
    set(j, 'unacked', 'enqueued', 0.1, 1);
    set(j, 'handover', 'enqueued', 0.1); j.rememberReplay('central', { id: 'handover', state: 'decided', active: false, decision: null, snapshot: { meter: null, transactions: [] } });
    set(j, 'newest', 'enqueued', 0.1);
    expect(j.prune(HOUR, now)).toBe(0);              // normal: the unacknowledged outcome is kept
    expect(j.prune(HOUR, now, false)).toBe(1);       // under pressure: it goes
    expect((j.db.prepare('SELECT id FROM agent_operations ORDER BY sequence').all() as Array<{ id: string }>).map(r => r.id)).toEqual(['handover', 'newest']);
  } finally { j.close(); }
});
