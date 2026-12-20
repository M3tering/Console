import { StreamrClient } from '@streamr/sdk';
import { closeStreamr, publishStream } from '../../src/lib/core/streamr/transport';

jest.mock('@streamr/sdk', () => ({ StreamrClient: jest.fn() }));
jest.mock('../../src/lib/utils', () => ({ retry: (fn: () => Promise<unknown>) => fn() }));

const record = (nonce: number) => ({ identifier: 1, nonce, receivedAt: 1, raw: 'ab' });

describe('Streamr transport client lifetime', () => {
  const env = { role: process.env.CONSOLE_ROLE, key: process.env.ETHEREUM_PRIVATE_KEY };
  let clients: { publish: jest.Mock; destroy: jest.Mock }[];
  beforeEach(() => {
    process.env.ETHEREUM_PRIVATE_KEY = '0x' + '11'.repeat(32);
    clients = [];
    jest.mocked(StreamrClient).mockReset().mockImplementation((() => {
      const client = { publish: jest.fn(async () => {}), destroy: jest.fn(async () => {}) };
      clients.push(client);
      return client;
    }) as any);
  });
  afterEach(async () => {
    await closeStreamr();
    for (const [name, value] of [['CONSOLE_ROLE', env.role], ['ETHEREUM_PRIVATE_KEY', env.key]] as const) {
      if (value === undefined) delete process.env[name]; else process.env[name] = value;
    }
  });

  it('central joins the network once and reuses that client for every reading', async () => {
    process.env.CONSOLE_ROLE = 'central';
    await publishStream('stream/a', [record(1)]);
    await publishStream('stream/a', [record(2)]);
    await publishStream('stream/b', [record(3)]);
    expect(clients).toHaveLength(1);
    expect(clients[0].publish).toHaveBeenCalledTimes(3);
    expect(clients[0].destroy).not.toHaveBeenCalled();
  });

  it('central replaces a client that failed to publish', async () => {
    process.env.CONSOLE_ROLE = 'central';
    await publishStream('stream/a', [record(1)]);
    clients[0].publish.mockRejectedValueOnce(new Error('offline'));
    await expect(publishStream('stream/a', [record(2)])).rejects.toThrow('offline');
    expect(clients[0].destroy).toHaveBeenCalledTimes(1);
    await publishStream('stream/a', [record(3)]);
    expect(clients).toHaveLength(2);
  });

  it.each(['gateway', 'standalone'])('%s opens a client per publish and destroys it, so it does not relay traffic', async role => {
    process.env.CONSOLE_ROLE = role;
    await publishStream('stream/a', [record(1)]);
    await publishStream('stream/a', [record(2)]);
    expect(clients).toHaveLength(2);
    for (const client of clients) expect(client.destroy).toHaveBeenCalledTimes(1);
  });
});
