import WebSocket, { WebSocketServer } from 'ws';
import type { AddressInfo } from 'net';
import { watchLink } from '../../src/agent/liveness';

async function serverThat(behaviour: (ws: WebSocket) => void) {
  const server = new WebSocketServer({ port: 0, host: '127.0.0.1' });
  await new Promise<void>(resolve => server.once('listening', () => resolve()));
  server.on('connection', behaviour);
  return { server, url: `ws://127.0.0.1:${(server.address() as AddressInfo).port}` };
}
const closed = (ws: WebSocket) => new Promise<number>(resolve => ws.once('close', () => resolve(Date.now())));

test('a connection that goes silent is treated as dead and closed, so the agent redials', async () => {
  // The server keeps the TCP connection open but never says anything: like a link that died without a close.
  const { server, url } = await serverThat(() => {});
  try {
    const ws = new WebSocket(url), dead = jest.fn(), start = Date.now();
    watchLink(ws, dead, 300, 50);
    const at = await closed(ws);
    expect(dead).toHaveBeenCalledWith(expect.any(Number));
    expect(dead.mock.calls[0][0]).toBeGreaterThanOrEqual(300);
    expect(at - start).toBeLessThan(2000);
  } finally { for (const c of server.clients) c.terminate(); server.close(); }
});

test('a connection that keeps hearing pings (central pings every 30 s) stays open', async () => {
  const { server, url } = await serverThat(ws => { const t = setInterval(() => ws.ping(), 100); ws.once('close', () => clearInterval(t)); });
  try {
    const ws = new WebSocket(url), dead = jest.fn();
    watchLink(ws, dead, 300, 50);
    await new Promise(resolve => setTimeout(resolve, 1000));
    expect(ws.readyState).toBe(WebSocket.OPEN); expect(dead).not.toHaveBeenCalled();
    ws.close(); await closed(ws);
  } finally { for (const c of server.clients) c.terminate(); server.close(); }
});
