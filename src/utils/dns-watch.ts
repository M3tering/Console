import fs from 'fs';
import dns from 'dns';

/** Host-network containers get a copy of the host's /etc/resolv.conf when they start, and keep it.
 * If Docker starts them before the host's network has its DNS server (for example Wi-Fi that comes
 * up minutes after boot), the copy is empty and every lookup fails until the container restarts. */
export function hasNameserver(file = '/etc/resolv.conf'): boolean {
  try { return /^\s*nameserver\s+\S+/m.test(fs.readFileSync(file, 'utf8')); }
  catch { return true; } // No file to inspect (not in a container): nothing to repair.
}

export interface ResolverWatchOptions { file?: string; afterMs?: number; everyMs?: number; now?: () => number }

/** Calls onStuck once when the DNS configuration has been empty for afterMs (default 3 minutes,
 * CONSOLE_DNS_RESTART_MS). The caller exits so Docker restarts it with a fresh copy. */
export function watchResolver(onStuck: () => void, options: ResolverWatchOptions = {}): () => void {
  const file = options.file ?? '/etc/resolv.conf', now = options.now ?? Date.now;
  const afterMs = options.afterMs ?? (Number(process.env.CONSOLE_DNS_RESTART_MS) || 180000);
  let since: number | null = null;
  const check = () => {
    if (hasNameserver(file)) { since = null; return; }
    since ??= now();
    if (now() - since >= afterMs) { clearInterval(timer); onStuck(); }
  };
  const timer = setInterval(check, options.everyMs ?? 30000); timer.unref();
  check();
  return () => clearInterval(timer);
}

const NAME_FAILURES = new Set(['EAI_AGAIN', 'ENOTFOUND', 'ETIMEOUT', 'ESERVFAIL', 'ECONNREFUSED']);

/** The default route's gateway (usually the router, which normally answers DNS), from /proc/net/route. */
export function defaultGateway(routes = '/proc/net/route'): string | null {
  try {
    for (const line of fs.readFileSync(routes, 'utf8').split('\n').slice(1)) {
      const [, destination, gateway] = line.trim().split(/\s+/);
      if (destination === '00000000' && gateway && gateway !== '00000000') {
        const n = parseInt(gateway, 16);
        return [n & 255, (n >> 8) & 255, (n >> 16) & 255, (n >>> 24) & 255].join('.');
      }
    }
  } catch { /* not Linux, or no access */ }
  return null;
}

export interface StaleDnsOptions {
  host: string;                                   // a name this process needs (central, the RPC host)
  everyMs?: number; confirm?: number;             // check interval; consecutive stale results before acting
  fallback?: string;                              // public resolver to ask too ('none' to ask only the router)
  lookup?: (host: string) => Promise<unknown>;    // the system lookup (uses this container's resolv.conf)
  resolveVia?: (server: string, host: string) => Promise<unknown>;
  gateway?: () => string | null;
}

/** Calls onStale once when this container's DNS settings are stale while the host's network works: the
 * normal lookup of `host` fails, but the same name resolves through the router (or a public resolver).
 * That happens when the host moves to another network (new Wi-Fi) after the container started, because
 * Docker never refreshes a host-network container's copy of the DNS settings. If every resolver fails,
 * the host is simply offline and nothing is done, so there are no restarts without internet. */
export function watchStaleDns(onStale: (detail: string) => void, options: StaleDnsOptions): () => void {
  const lookup = options.lookup ?? (host => dns.promises.lookup(host));
  const resolveVia = options.resolveVia ?? (async (server, host) => {
    const resolver = new dns.promises.Resolver({ timeout: 3000, tries: 1 }); resolver.setServers([server]);
    return resolver.resolve4(host);
  });
  const fallback = options.fallback ?? process.env.CONSOLE_DNS_FALLBACK ?? '1.1.1.1';
  const confirm = options.confirm ?? 2;
  let stale = 0, busy = false, done = false;
  const check = async () => {
    if (busy || done) return; busy = true;
    try {
      try { await lookup(options.host); stale = 0; return; }
      catch (error) { if (!NAME_FAILURES.has((error as NodeJS.ErrnoException).code || '')) { stale = 0; return; } }
      const servers = [(options.gateway ?? defaultGateway)(), fallback === 'none' ? null : fallback].filter((s): s is string => !!s);
      for (const server of servers) {
        try {
          await resolveVia(server, options.host);
          if (++stale >= confirm) { done = true; clearInterval(timer); onStale(`${options.host} resolves through ${server}, but not with this container's DNS settings`); }
          return;
        } catch { /* try the next one */ }
      }
      stale = 0; // nothing resolves: the host is offline, a restart would not help
    } finally { busy = false; }
  };
  const timer = setInterval(() => { void check(); }, options.everyMs ?? 60000); timer.unref();
  return () => { done = true; clearInterval(timer); };
}
