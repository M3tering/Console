import { ed25519 } from '@noble/curves/ed25519';
import { encodeAccount } from '../../src/lib/protocol/account';
import { createBillingProcessor } from '../../src/central/billing';
import { OperationJournal } from '../../src/central/operations';
import { UplinkCoordinator } from '../../src/central/coordinator';
import { Replication } from '../../src/central/replication';
import { parseOperation, serveOperation, OperationRequest } from '../../src/central/rpc';
import { checkAccountOutcome } from '../../src/central/account-receipt';
import { UplinkEvent, validReply } from '../../src/central/protocol';
import { Decider, DurableProcessor } from '../../src/central/processor';
import { rollup } from '../../src/services/contracts';
import { notifyHook } from '../../src/lib/utils';
import { rebroadcastAccounts } from '../../src/lib/account-publisher';
import setupDatabase, { deleteDatabase, pendingAccounts, accountDeviceId } from '../../src/store/sqlite';

jest.mock('../../src/services/contracts', () => ({
  contractsReady: jest.fn(), rollup: {
    ACCOUNT_UNIT_MWH: jest.fn(), ACCOUNT_BITS: jest.fn(), FORMAT: jest.fn(), publicKey: jest.fn(), account: jest.fn(), m3terId: jest.fn(),
  },
}));
jest.mock('../../src/lib/utils', () => ({ notifyHook: jest.fn() }));
jest.mock('../../src/services/grpc', () => ({ enqueue: jest.fn() }));
jest.mock('../../src/lib/sync', () => ({}));
jest.mock('mqtt', () => ({ connect: jest.fn() }));

const seed = Buffer.alloc(32, 21);
const key = Buffer.from(ed25519.getPublicKey(seed));
const devEui = 'aabbccddeeff1234';
const gateway = 'test-gateway';
const env = { METER_FORMAT: process.env.METER_FORMAT, CONSOLE_ROLE: process.env.CONSOLE_ROLE };
type Role = 'central' | 'gateway';
const file = (role: Role) => `accounts-${process.pid}-${role}.db`;
function select(role: Role) {
  process.env.CONSOLE_ROLE = role;
  setupDatabase(file(role));
}
function signed(total: bigint) {
  const message = encodeAccount(total);
  return Buffer.concat([message, ed25519.sign(message, seed)]);
}
function report(id: string, total: bigint, extension = Buffer.alloc(0)): UplinkEvent {
  return { deduplicationId: id, fPort: 2, deviceInfo: { devEui, applicationId: '11111111-1111-4111-8111-111111111111' },
    dataHex: Buffer.concat([signed(total), extension]).toString('hex') };
}

// Exercise both RPC decoders. Each serial request opens the receiving role's own SQLite store.
function channel(role: Role, processor: DurableProcessor): Decider {
  async function send(action: OperationRequest['action'], id: string, fields = {}) {
    select(role);
    const input = parseOperation(JSON.stringify({ v: 1, type: 'operation', requestId: 'req', action, id, ...fields }));
    if (input.type !== 'operation') throw new Error('Expected request');
    const response = parseOperation(JSON.stringify(await serveOperation(processor, gateway, input)));
    if (response.type !== 'operation-result' || response.error) throw new Error('RPC refused');
    return response.outcome;
  }
  return {
    offer: async (_, event) => { await send('offer', event.deduplicationId!, { event }); },
    commit: async (_, id) => (await send('commit', id))!,
    outcome: (_, id) => send('outcome', id),
    reconcile: async (_, event, outcome) => { await send('reconcile', outcome.id, { event, outcome }); },
  };
}

let healthy: boolean, central: DurableProcessor, local: DurableProcessor, journal: OperationJournal;
let replication: Replication, coordinator: UplinkCoordinator;
const queue = { list: jest.fn(async () => []), enqueue: jest.fn(async () => 'queue-1') };
beforeEach(() => {
  jest.clearAllMocks();
  process.env.METER_FORMAT = '0';
  (rollup.ACCOUNT_BITS as jest.Mock).mockResolvedValue(56n);
  (rollup.ACCOUNT_UNIT_MWH as jest.Mock).mockResolvedValue(256n);
  (rollup.FORMAT as jest.Mock).mockResolvedValue(0n);
  (rollup.publicKey as jest.Mock).mockResolvedValue('0x' + key.toString('hex'));
  (rollup.m3terId as jest.Mock).mockResolvedValue(0n);
  (rollup.account as jest.Mock).mockResolvedValue(0n);
  healthy = true;
  central = createBillingProcessor(':memory:');
  local = createBillingProcessor(':memory:');
  journal = new OperationJournal(':memory:');
  replication = new Replication(journal, channel('central', central), channel('gateway', local), () => healthy);
  coordinator = new UplinkCoordinator(journal, replication.guarded('central'), replication.guarded('local'), queue, {
    centralHealthy: () => healthy, timeoutMs: 5000,
    reconcileSnapshot: (owner, outcome) => replication.observe(owner, outcome),
  });
});
afterEach(async () => {
  await coordinator.stop();
  journal.close(); central.close(); local.close();
  for (const role of ['central', 'gateway'] as const) { select(role); deleteDatabase(file(role)); }
  for (const [k,v] of Object.entries(env)) if (v === undefined) delete process.env[k]; else process.env[k] = v;
});

test('central ingestion, gateway fallback, signed recovery and catch-up preserve the maximum', async () => {
  const initial = report('first', 1500n, key);
  await coordinator.receive(gateway, initial);
  expect(journal.get('first')).toMatchObject({ state: 'accepted', owner: 'central' });
  expect(queue.list).not.toHaveBeenCalled();
  expect(notifyHook).toHaveBeenCalledTimes(1);
  select('gateway');
  expect(accountDeviceId(devEui)).toBe(0);
  expect(pendingAccounts()[0].message).toEqual(signed(1500n).toString('hex'));
  healthy = false;
  await coordinator.receive(gateway, report('recover', 0n));
  expect(queue.enqueue).toHaveBeenCalledWith({devEui, fPort: 4, confirmed: false, bytes: [...signed(1500n)]});
  const update = report('offline', 9999n);
  await coordinator.receive(gateway, update);
  await coordinator.receive(gateway, update);
  expect(journal.get('offline')).toMatchObject({ state: 'accepted', owner: 'local' });
  expect(journal.replayCount('central')).toBe(2);
  expect(notifyHook).toHaveBeenCalledTimes(2);
  await rebroadcastAccounts();
  expect(notifyHook).toHaveBeenCalledWith('onAccountBatch', [{m3ter_id: 0, message: signed(9999n).toString('hex')}]);
  select('central');
  expect(pendingAccounts()[0].message).toEqual(signed(1500n).toString('hex'));
  healthy = true;
  await replication.flush('central');
  expect(journal.replayCount('central')).toBe(0);
  await coordinator.receive(gateway, report('lower', 1600n));
  await coordinator.receive(gateway, report('boot', 0n));
  expect(queue.enqueue).toHaveBeenLastCalledWith({devEui, fPort: 4, confirmed: false, bytes: [...signed(9999n)]});
  expect(queue.enqueue).toHaveBeenCalledTimes(2);
  expect(journal.counts(gateway)).toMatchObject({uncertain: 0, pending: 0});
});

test('signed zero without evidence is complete and silent, invalid signatures never replicate', async () => {
  healthy = false;
  await coordinator.receive(gateway, {...report('empty', 0n), m3ter_id: 0});
  expect(journal.get('empty')?.state).toBe('accepted');
  const bad = report('forged', 23n);
  bad.dataHex = signed(22n).subarray(0,9).toString('hex') + bad.dataHex!.slice(18);
  await coordinator.receive(gateway, bad);
  expect(journal.get('forged')?.state).toBe('rejected');
  expect(journal.replayCount('central')).toBe(1);
  expect(queue.enqueue).not.toHaveBeenCalled();
  expect(pendingAccounts()).toEqual([]);
  expect(notifyHook).not.toHaveBeenCalled();
});

test('managed recovery is bound to the signer, zero request, device and port', async () => {
  const event = report('test', 0n, key);
  const bytes = [...signed(200n)];
  const decision = {devEui, fPort: 4 as const, confirmed: false as const, bytes};
  const outcome = {id: 'test', active: false, state: 'decided' as const, decision,
    snapshot: {account: {id: 0, key: '0x'+key.toString('hex')}, meter: null, transactions: []}};
  expect(checkAccountOutcome(event,outcome).evidence).toEqual(signed(200n));
  expect(() => checkAccountOutcome(report('test', 1n), outcome)).toThrow();
  expect(() => checkAccountOutcome(event, {...outcome, decision:{...decision,devEui:'1122334455667788'}})).toThrow();
  bytes[10] ^= 1;
  expect(() => checkAccountOutcome(event,outcome)).toThrow();
  expect(validReply(2, Buffer.alloc(9).toString('base64'))).toBe(false);
  expect(validReply(4, signed(0n).toString('base64'))).toBe(false);
  expect(() => journal.receive(gateway, {...event, m3ter_id: 2**34})).toThrow();
  expect(() => journal.receive(gateway, {...event, dataHex: '01'+event.dataHex!.slice(2)})).toThrow();
});

test('a later report cannot cancel an unprocessed maximum or cause a second enqueue', async () => {
  journal.receive(gateway, report('max', 4500n, key));
  journal.receive(gateway, report('older', 100n, key));
  (rollup.publicKey as jest.Mock).mockRejectedValueOnce(new Error('RPC unavailable'));
  await coordinator.drain();
  expect(journal.get('max')?.state).toEqual('uncertain');
  await coordinator.drain();
  expect(journal.get('max')?.state).toEqual('accepted');
  select('central');
  expect(pendingAccounts()[0].message).toEqual(signed(4500n).toString('hex'));
  expect(queue.enqueue).not.toHaveBeenCalled();
});
