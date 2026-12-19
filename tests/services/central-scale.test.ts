// Central with many gateways: paged search, indexed lookups, batched heartbeats,
// the 30-minute enrollment token and a catch-up pass that never stalls the server.
import express from 'express';
import http from 'http';
import { SqliteIdentityStore, ENROLLMENT_TTL_MS } from '../../src/central/identity-store';
import { CentralAuth, RateLimit } from '../../src/central/auth';
import { GatewayHub } from '../../src/central/hub';
import { DurableProcessor } from '../../src/central/processor';
import { hashPassword } from '../../src/central/secrets';
import { PublicationStore } from '../../src/central/distribution';
import { watchEventLoop } from '../../src/utils/loop-monitor';

const health = { version: '2.0.0', uptime: 1, mqtt: 'connected' as const, fallback: false, queueDepth: 0, uncertain: 0, reconciled: 0, superseded: 0, updatesEnabled: false, lastError: 'none' as const };

describe('identity store with many gateways', () => {
  let store: SqliteIdentityStore, now: number;
  beforeEach(() => { now = 10000; store = new SqliteIdentityStore(':memory:', () => now); });
  afterEach(() => store.close());

  test('enrollment tokens last 30 minutes by default', () => {
    expect(ENROLLMENT_TTL_MS).toBe(30 * 60000);
    const a = store.createGateway('A', 'admin'), b = store.createGateway('B', 'admin');
    const early = store.enrollment(a.id, 'admin'), late = store.enrollment(b.id, 'admin');
    now += 29 * 60000;
    expect(store.exchange(early)?.gateway).toBe(a.id);
    now += 60000 + 1;
    expect(store.exchange(late)).toBeNull();
  });

  test('pages are ordered by name and searched by part of a name or the start of an ID', () => {
    for (let i = 0; i < 120; i++) store.createGateway(`Site ${String(i).padStart(3, '0')}`, 'admin');
    const roof = store.createGateway('Rooftop 50%_off', 'admin');
    const first = store.findGateways({ limit: 50 });
    expect(first.gateways).toHaveLength(50);expect(first.hasMore).toBe(true);
    expect(first.gateways[0].name).toBe('Rooftop 50%_off');expect(first.gateways[1].name).toBe('Site 000');
    const last = store.findGateways({ offset: 100, limit: 50 });
    expect(last.gateways).toHaveLength(21);expect(last.hasMore).toBe(false);
    expect(store.findGateways({ search: 'site 01' }).gateways.map(g => g.name)).toEqual([...Array(10)].map((_, i) => `Site 01${i}`));
    expect(store.findGateways({ search: roof.id.slice(0, 8) }).gateways.map(g => g.id)).toContain(roof.id);
    // LIKE wildcards in the search text are literal.
    expect(store.findGateways({ search: '%_' }).gateways.map(g => g.id)).toEqual([roof.id]);
    expect(store.findGateways({ search: '_' }).gateways.map(g => g.id)).toEqual([roof.id]);
    // Limits are bounded whatever the caller asks for.
    expect(store.findGateways({ limit: 100000 }).gateways).toHaveLength(121);
    expect(store.findGateways({ limit: 100000, offset: -5 }).gateways).toHaveLength(121);
    expect(store.findGateways({ limit: 0 }).gateways).toHaveLength(50);
  });

  test('status filters follow enrollment, revocation and live connections', () => {
    const waiting = store.createGateway('Waiting', 'admin'), live = store.createGateway('Live', 'admin'), idle = store.createGateway('Idle', 'admin'), gone = store.createGateway('Gone', 'admin');
    for (const g of [live, idle, gone]) store.exchange(store.enrollment(g.id, 'admin'));
    store.revoke(gone.id, 'admin');
    store.setConnected(live.id, true);
    const names = (status: 'active' | 'online' | 'offline' | 'pending' | 'revoked') => store.findGateways({ status }).gateways.map(g => g.name);
    expect(names('online')).toEqual(['Live']);
    expect(names('offline')).toEqual(['Idle']);
    expect(names('pending')).toEqual(['Waiting']);
    expect(names('revoked')).toEqual(['Gone']);
    expect(names('active')).toEqual(['Idle', 'Live', 'Waiting']);
    store.setConnected(live.id, false);
    expect(names('online')).toEqual([]);
    expect(waiting.enrolled).toBe(false);
  });

  test('single lookups, counts and device lists do not need the whole table', () => {
    const a = store.createGateway('A', 'admin'), b = store.createGateway('B', 'admin');
    expect(store.gateway(a.id)?.name).toBe('A');
    expect(store.gateway('missing')).toBeNull();
    expect(store.gateway('x'.repeat(65))).toBeNull();
    expect(store.countGateways()).toBe(2);
    store.createGateway('C', 'admin');expect(store.countGateways()).toBe(3);
    store.deleteGateway(b.id, 'admin');expect(store.countGateways()).toBe(2);expect(store.gateway(b.id)).toBeNull();
    store.observeDevice('0011223344556677', a.id);store.observeDevice('8899aabbccddeeff', a.id);
    store.assignDevice('8899aabbccddeeff', null, 'admin');
    expect(store.devicesFor(a.id).sort()).toEqual(['0011223344556677', '8899aabbccddeeff']);
    const c = store.findGateways({ search: 'C' }).gateways[0];
    store.assignDevice('8899aabbccddeeff', c.id, 'admin');
    expect(store.devicesFor(a.id)).toEqual(['0011223344556677']);
    expect(store.devicesFor(c.id)).toEqual(['8899aabbccddeeff']);
    expect(store.renameGateway(a.id, 'Renamed', 'admin').name).toBe('Renamed');
  });

  test('heartbeats are visible at once and written together', () => {
    const g = store.createGateway('Beating', 'admin');
    store.exchange(store.enrollment(g.id, 'admin'));
    now = 50000;store.heartbeat(g.id, { ...health, version: '9.9.9' });
    // Readable before the batch is written...
    expect(store.health(g.id)?.version).toBe('9.9.9');
    expect(store.gateway(g.id)).toMatchObject({ lastHeartbeat: 50000, version: '9.9.9' });
    store.flush();
    // ...and identical after it.
    expect(store.gateway(g.id)).toMatchObject({ lastHeartbeat: 50000, version: '9.9.9' });
    expect(store.health(g.id)?.version).toBe('9.9.9');
    // A revoked gateway's buffered heartbeat is dropped.
    store.heartbeat(g.id, { ...health, version: '10.0.0' });store.revoke(g.id, 'admin');store.flush();
    expect(store.gateway(g.id)?.version).toBe('9.9.9');
  });

  test('buffered heartbeats survive a restart through close()', () => {
    const fs = require('fs') as typeof import('fs'), os = require('os') as typeof import('os'), path = require('path') as typeof import('path');
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'central-flush-')), file = path.join(dir, 'central.db');
    try {
      const first = new SqliteIdentityStore(file), g = first.createGateway('G', 'admin');
      first.exchange(first.enrollment(g.id, 'admin'));first.heartbeat(g.id, health);first.setConnected(g.id, true);first.close();
      const second = new SqliteIdentityStore(file);
      expect(second.health(g.id)?.version).toBe('2.0.0');
      // Nothing is connected to a process that has just started.
      expect(second.findGateways({ status: 'online' }).gateways).toEqual([]);
      second.close();
    } finally { fs.rmSync(dir, { recursive: true, force: true }); }
  });

  test('searching 100,000 gateways stays fast', () => {
    const insert = (store as unknown as { db: import('better-sqlite3').Database }).db.prepare('INSERT INTO central_gateways (id,name) VALUES (?,?)');
    (store as unknown as { db: import('better-sqlite3').Database }).db.transaction(() => {
      for (let i = 0; i < 100000; i++) insert.run(`id-${i}`, `Gateway ${i}`);
    })();
    let started = Date.now();
    expect(store.findGateways({ limit: 50 }).gateways).toHaveLength(50);
    expect(store.findGateways({ search: 'Gateway 99999' }).gateways.map(g => g.id)).toEqual(['id-99999']);
    expect(store.findGateways({ search: 'no such gateway' }).gateways).toEqual([]);
    expect(store.gateway('id-12345')?.name).toBe('Gateway 12345');
    expect(Date.now() - started).toBeLessThan(2000);
    started = Date.now();for (let i = 0; i < 1000; i++) store.gateway(`id-${i * 97}`);
    expect(Date.now() - started).toBeLessThan(500);
  });
});

test('the rate limiter still limits and expires keys, and copes with many keys', () => {
  let now = 0;const limit = new RateLimit(2, 1000, 3, () => now);
  expect([limit.allow('a'), limit.allow('a'), limit.allow('a')]).toEqual([true, true, false]);
  expect(limit.allow('b')).toBe(true);expect(limit.allow('c')).toBe(true);
  expect(limit.allow('d')).toBe(false);// Full.
  now = 1000;expect(limit.allow('d')).toBe(true);expect(limit.allow('a')).toBe(true);
  const large = new RateLimit(30, 60000, 500000);
  const started = Date.now();for (let i = 0; i < 100000; i++) large.allow(`10.0.${i >> 8}.${i & 255}`);
  expect(Date.now() - started).toBeLessThan(2000);
});

test('already-published readings are skipped without a disk write, and new ones are still claimed once', async () => {
  const store = new PublicationStore(':memory:');
  const records = [...Array(500)].map((_, i) => ({ identifier: 7, nonce: i, receivedAt: 0, raw: '00' }));
  const send = jest.fn(async (claimed: unknown[]) => claimed.length);
  expect(await store.publish('hook:core/prover', records, send)).toBe(500);
  expect(await store.publish('hook:core/prover', records, send)).toBeNull();
  expect(await store.publish('hook:core/prover', [...records, { identifier: 7, nonce: 500, receivedAt: 0, raw: '00' }], send)).toBe(1);
  expect(send).toHaveBeenCalledTimes(2);
  const started = Date.now();
  for (const record of records) await store.publish('hook:core/prover', [record], send);
  expect(Date.now() - started).toBeLessThan(500);
  store.close();
});

test('the event-loop watch reports a stall once, then stays quiet for 30 seconds', () => {
  jest.useFakeTimers();
  try {
    let clock = 0;const warn = jest.fn();
    const stop = watchEventLoop({ warn, info: jest.fn(), error: jest.fn(), debug: jest.fn() }, 2000, 500, () => clock);
    clock += 500;jest.advanceTimersByTime(500);expect(warn).not.toHaveBeenCalled();
    clock += 5500;jest.advanceTimersByTime(500);expect(warn).toHaveBeenCalledTimes(1);
    expect(warn.mock.calls[0][0]).toContain('unresponsive for 5.0 s');
    clock += 4500;jest.advanceTimersByTime(500);expect(warn).toHaveBeenCalledTimes(1);
    stop();
  } finally { jest.useRealTimers(); }
});

describe('gateway API', () => {
  let server: http.Server, base: string, cookie: string, store: SqliteIdentityStore, processor: DurableProcessor;
  beforeAll(async () => {
    store = new SqliteIdentityStore(':memory:');store.addUser('test', await hashPassword('test-only-password-long'));
    cookie = `console_dev_session=${store.createSession(store.user('test')!.id)}`;
    const auth = new CentralAuth(store, { development: true, trustedProxies: [] });
    processor = new DurableProcessor(':memory:', async () => {});
    const hub = new GatewayHub(store, auth, () => processor, true), app = express();server = http.createServer(app);
    auth.mount(app, hub.machineRoutes);app.use(express.json());hub.mount(app, server);
    await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve));
    base = `http://127.0.0.1:${(server.address() as import('net').AddressInfo).port}`;
    for (let i = 0; i < 60; i++) store.createGateway(`Site ${String(i).padStart(2, '0')}`, 'test');
  });
  afterAll(async () => { server.closeAllConnections();await new Promise<void>(resolve => server.close(() => resolve()));processor.close();store.close(); });
  const get = (path: string) => fetch(base + path, { headers: { cookie } });

  test('lists one page with a summary, searches and filters', async () => {
    const page = await (await get('/api/gateways')).json();
    expect(page.gateways).toHaveLength(50);expect(page.hasMore).toBe(true);
    expect(page.summary).toEqual({ total: 60, online: 0 });
    expect(page.gateways[0]).toMatchObject({ name: 'Site 00', online: false, health: null, updates: [] });
    const next = await (await get('/api/gateways?offset=50&limit=50')).json();
    expect(next.gateways).toHaveLength(10);expect(next.hasMore).toBe(false);
    const found = await (await get('/api/gateways?search=site%205')).json();
    expect(found.gateways.map((g: { name: string }) => g.name)).toEqual([...Array(10)].map((_, i) => `Site 5${i}`));
    expect((await (await get('/api/gateways?status=pending&limit=5')).json()).gateways).toHaveLength(5);
    expect((await get('/api/gateways?status=everything')).status).toBe(400);
    expect(await (await get('/api/gateways/summary')).json()).toEqual({ total: 60, online: 0 });
  });

  test('reads one gateway and gives enrollment tokens a 30-minute lifetime', async () => {
    const id = store.findGateways({ search: 'Site 07' }).gateways[0].id;
    expect((await (await get(`/api/gateways/${id}`)).json()).gateway).toMatchObject({ id, name: 'Site 07', online: false });
    expect((await get('/api/gateways/not-a-gateway')).status).toBe(404);
    const post = (path: string, body: unknown) => fetch(base + path, { method: 'POST', headers: { cookie, origin: base, 'Content-Type': 'application/json' }, body: JSON.stringify(body) });
    const created = await (await post('/api/gateways', { name: 'Brand new' })).json();
    expect(created).toMatchObject({ name: 'Brand new', lifetimeMs: 30 * 60000 });
    expect(created.token).toMatch(/^[A-Za-z0-9_-]{43}$/);
    expect(created.expiresAt).toBeGreaterThan(Date.now() + 29 * 60000);
    expect(await (await post(`/api/gateways/${created.id}/enrollment`, {})).json()).toMatchObject({ lifetimeMs: 30 * 60000 });
  });
});
