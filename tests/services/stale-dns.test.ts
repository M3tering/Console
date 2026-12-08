import fs from 'fs';
import os from 'os';
import path from 'path';
import { watchStaleDns, defaultGateway } from '../../src/utils/dns-watch';

const fail = (code: string) => Object.assign(new Error(code), { code });
const flush = async () => { for (let i = 0; i < 5; i++) await Promise.resolve(); };
beforeEach(() => jest.useFakeTimers());
afterEach(() => jest.useRealTimers());

function setup(state: { container: boolean; router: boolean; publicDns: boolean }, fallback = '1.1.1.1') {
  const onStale = jest.fn();
  const asked: string[] = [];
  watchStaleDns(onStale, {
    host: 'console.example.test', everyMs: 1000, confirm: 2, fallback, gateway: () => '172.21.108.1',
    lookup: async () => { if (!state.container) throw fail('EAI_AGAIN'); },
    resolveVia: async server => { asked.push(server); if (server === '172.21.108.1' ? !state.router : !state.publicDns) throw fail('ETIMEOUT'); },
  });
  const tick = async () => { jest.advanceTimersByTime(1000); await flush(); };
  return { onStale, asked, tick };
}

test('stale container DNS while the network works: restart after two checks in a row', async () => {
  const { onStale, tick } = setup({ container: false, router: true, publicDns: true });
  await tick(); expect(onStale).not.toHaveBeenCalled();
  await tick(); expect(onStale).toHaveBeenCalledTimes(1);
  expect(onStale.mock.calls[0][0]).toContain('resolves through 172.21.108.1');
  await tick(); await tick(); expect(onStale).toHaveBeenCalledTimes(1); // only once
});

test('the router has no DNS: the public resolver confirms it', async () => {
  const { onStale, tick } = setup({ container: false, router: false, publicDns: true });
  await tick(); await tick();
  expect(onStale.mock.calls[0][0]).toContain('resolves through 1.1.1.1');
});

test('the host is offline (nothing resolves): never restart', async () => {
  const { onStale, tick } = setup({ container: false, router: false, publicDns: false });
  for (let i = 0; i < 10; i++) await tick();
  expect(onStale).not.toHaveBeenCalled();
});

test('a single glitch does not restart; a working lookup resets the count', async () => {
  const state = { container: false, router: true, publicDns: true };
  const { onStale, tick } = setup(state);
  await tick(); state.container = true; await tick(); state.container = false; await tick();
  expect(onStale).not.toHaveBeenCalled();
});

test('with CONSOLE_DNS_FALLBACK=none only the router is asked', async () => {
  const { onStale, asked, tick } = setup({ container: false, router: false, publicDns: true }, 'none');
  await tick(); await tick(); await tick();
  expect(asked.every(s => s === '172.21.108.1')).toBe(true); expect(onStale).not.toHaveBeenCalled();
});

test('the default gateway is read from the routing table', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'route-')), file = path.join(dir, 'route');
  try {
    fs.writeFileSync(file, 'Iface\tDestination\tGateway \tFlags\nwlan0\t006CA8AC\t00000000\t0001\nwlan0\t00000000\t016C15AC\t0003\n');
    expect(defaultGateway(file)).toBe('172.21.108.1');
    expect(defaultGateway(path.join(dir, 'missing'))).toBeNull();
  } finally { fs.rmSync(dir, { recursive: true, force: true }); }
});

test('the built-in resolver path really asks the given server', async () => {
  jest.useRealTimers();
  const onStale = jest.fn();
  const stop = watchStaleDns(onStale, { host: 'example.com', everyMs: 50, confirm: 1, gateway: () => null,
    lookup: async () => { throw fail('EAI_AGAIN'); } });
  await new Promise(resolve => setTimeout(resolve, 4000)); stop();
  expect(onStale).toHaveBeenCalledWith(expect.stringContaining('example.com resolves through 1.1.1.1'));
}, 10000);
