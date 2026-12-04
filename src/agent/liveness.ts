import WebSocket from 'ws';

/** Central pings every agent every 30 s. A connection that hears nothing (no ping, no message) for
 * `silentMs` is dead even if it still looks open: networks often drop without a clean close (Wi-Fi
 * reconnecting, a new address, an operator's equipment forgetting the connection), and the kernel can
 * take a very long time to notice. Terminate it so the agent's normal reconnect redials at once. */
export function watchLink(ws: WebSocket, onDead: (silentFor: number) => void, silentMs = 75000, checkMs = 5000): () => void {
  let heard = Date.now();
  const touch = () => { heard = Date.now(); };
  ws.on('open', touch); ws.on('ping', touch); ws.on('pong', touch); ws.on('message', touch);
  // Second line of defence: let the operating system probe an idle connection too.
  ws.on('open', () => { (ws as unknown as { _socket?: { setKeepAlive?: (on: boolean, ms: number) => void } })._socket?.setKeepAlive?.(true, 15000); });
  const timer = setInterval(() => {
    if (ws.readyState !== WebSocket.OPEN) return;
    const silent = Date.now() - heard;
    if (silent >= silentMs) { clearInterval(timer); onDead(silent); ws.terminate(); }
  }, checkMs);
  timer.unref();
  const stop = () => clearInterval(timer);
  ws.once('close', stop);
  return stop;
}
