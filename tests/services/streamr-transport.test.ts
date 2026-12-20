import { StreamrClient } from '@streamr/sdk';
import { publishRegisters, publishStreams, setStreamrTiming } from '../../src/lib/core/streamr/transport';

jest.mock('@streamr/sdk', () => ({ StreamrClient: jest.fn() }));
jest.mock('../../src/lib/utils', () => ({ retry: (fn: () => Promise<unknown>) => fn() }));

const record = (nonce: number) => ({ identifier: 1, nonce, receivedAt: 1, raw: 'ab' });

describe('Streamr transport: one short-lived client per scheduled run', () => {
  const key = process.env.ETHEREUM_PRIVATE_KEY;
  let clients: { config: any; events: string[]; publish: jest.Mock; destroy: jest.Mock; node: { join: jest.Mock; getNeighbors: jest.Mock } }[];
  let neighbours: number;
  beforeEach(() => {
    process.env.ETHEREUM_PRIVATE_KEY = '0x' + '11'.repeat(32);
    setStreamrTiming({ joinTimeoutMs: 50, propagationMs: 40, settleMs: 1, pollMs: 5 });
    clients = []; neighbours = 2;
    jest.mocked(StreamrClient).mockReset().mockImplementation(((config: any) => {
      const events: string[] = [];
      const client = {
        config, events,
        publish: jest.fn(async (definition: any) => { events.push(`publish ${definition.id}#${definition.partition}`); }),
        destroy: jest.fn(async () => { events.push('destroy'); }),
        node: {
          join: jest.fn(async (part: string, requirement: any) => { events.push(`join ${part} min ${requirement.minCount}`); }),
          getNeighbors: jest.fn(async () => Array(neighbours).fill('peer')),
        },
      };
      clients.push(client);
      return { ...client, getNode: () => client.node };
    }) as any);
  });
  afterEach(() => { if (key === undefined) delete process.env.ETHEREUM_PRIVATE_KEY; else process.env.ETHEREUM_PRIVATE_KEY = key; });

  it('joins with a neighbour before publishing, uses one client for every stream, and closes it after', async () => {
    await publishStreams(['stream/a', 'stream/b'], [record(1), record(2)]);
    expect(clients).toHaveLength(1);
    expect(clients[0].events).toEqual(['join stream/a#0 min 1', 'publish stream/a#0', 'join stream/b#0 min 1', 'publish stream/b#0', 'destroy']);
  });

  it('turns telemetry off and accepts no inbound or proxy connections', async () => {
    await publishStreams(['stream/a'], [record(1)]);
    expect(clients[0].config).toMatchObject({ metrics: false,
      network: { controlLayer: { websocketPortRange: null, maxConnections: 16 }, node: { acceptProxyConnections: false } } });
  });

  it('keeps the client for the propagation window when fewer than two neighbours have the message', async () => {
    neighbours = 1;
    const started = Date.now();
    await publishStreams(['stream/a'], [record(1)]);
    expect(Date.now() - started).toBeGreaterThanOrEqual(35);
    expect(clients[0].node.getNeighbors.mock.calls.length).toBeGreaterThan(1);
    expect(clients[0].destroy).toHaveBeenCalledTimes(1);
  });

  it('a stream with no neighbours fails without stopping the others, and the client is still closed', async () => {
    jest.mocked(StreamrClient).mockImplementationOnce(((config: any) => {
      const events: string[] = [];
      const node = { join: jest.fn(async (part: string) => { if (part.startsWith('stream/a')) throw new Error('no neighbours'); events.push(`join ${part}`); }), getNeighbors: jest.fn(async () => ['p', 'q']) };
      const client = { config, events, publish: jest.fn(async (d: any) => { events.push(`publish ${d.id}`); }), destroy: jest.fn(async () => { events.push('destroy'); }), node };
      clients.push(client as any);
      return { ...client, getNode: () => node };
    }) as any);
    await expect(publishStreams(['stream/a', 'stream/b'], [record(1)])).rejects.toThrow('1 of 2 stream(s)');
    expect(clients[0].events).toEqual(['join stream/b#0', 'publish stream/b', 'destroy']);
  });

  it('batches complete register envelopes across meters and streams without creating a client per reading', async () => {
    const { message, signature } = require('../register.json');
    const readings = Array.from({ length: 101 }, (_, m3ter_id) => ({ m3ter_id, message: message + signature }));
    await publishRegisters(['stream/a'], []);
    await publishRegisters(['stream/a', 'stream/b'], readings);
    expect(clients).toHaveLength(1);
    expect(clients[0].publish.mock.calls.map(([, batch]) => batch)).toEqual([
      readings.slice(0, 100), readings.slice(100), readings.slice(0, 100), readings.slice(100),
    ]);
    expect(clients[0].destroy).toHaveBeenCalledTimes(1);
  });

  it('does nothing without records or streams', async () => {
    await publishStreams([], [record(1)]);
    await publishStreams(['stream/a'], []);
    expect(clients).toHaveLength(0);
  });
});
