import Database from 'better-sqlite3';
import { randomUUID } from 'crypto';
import { hashSecret, newSecret } from './secrets';
import type { UpdateStatus } from '../updater/controller';
import { validImageDigest } from './protocol';
import type { Health } from './protocol';

export type AuditAction = 'login-success' | 'login-failure' | 'logout' | 'enrolment-created' | 'enrolled' |
  'credential-rotated' | 'credential-rotation-acknowledged' | 'credential-revoked' | 'gateway-renamed' | 'gateway-deleted' |
  'password-changed' | 'password-change-failure' |
  'device-assignment' | 'state-downlink-uncertain' | 'terminal-start' | 'terminal-end' | 'state-downlink' | 'update-status';
export interface GatewayIdentity { id: string; name: string; revoked: boolean; enrolled: boolean; lastHeartbeat: number | null; version: string | null }
export interface GatewayUpdate {id:string;gateway:string;image:string;status:UpdateStatus;history:Array<{status:UpdateStatus;time:number}>}
export interface DeviceGateway { devEui:string; gateway:string; observedGateway:string; overridden:boolean; lastSeen:number }
export interface UserIdentity { id: string; username: string; passwordHash: string }
/** How long a new enrollment token stays valid: long enough for a gateway to download and
 * start its Console image (./auto-compose.sh) on a slow connection. Single use either way. */
export const ENROLLMENT_TTL_MS = 30 * 60000;
export type GatewayStatus = 'active' | 'online' | 'offline' | 'pending' | 'revoked';
export interface GatewayQuery { search?: string; status?: GatewayStatus; offset?: number; limit?: number }
export interface GatewayPage { gateways: GatewayIdentity[]; hasMore: boolean }
export interface SessionIdentity { id: string; username: string; expires: number }
export interface IdentityStore {
  createGateway(name: string, actor: string): GatewayIdentity;
  /** Every gateway. Fine for tests and small fleets; the UI and API use findGateways. */
  gateways(): GatewayIdentity[];
  /** One gateway by ID (indexed), or null if unknown or deleted. */
  gateway(id: string): GatewayIdentity | null;
  /** A page of gateways, by name, optionally filtered by search text and status. */
  findGateways(query: GatewayQuery): GatewayPage;
  /** Number of gateways that are not deleted. */
  countGateways(): number;
  /** Which gateways have a live agent connection, for the status filter. */
  setConnected(gateway: string, connected: boolean): void;
  /** Gateways observed serving a meter (or pinned to it). */
  devicesFor(gateway: string): string[];
  renameGateway(gateway: string, name: string, actor: string): GatewayIdentity;
  deleteGateway(gateway: string, actor: string): void;
  enrollment(gateway: string, actor: string, ttlMs?: number): string;
  exchange(token: string): { gateway: string; credential: string } | null;
  authenticateAgent(credential: string): string | null;
  rotate(gateway: string, actor: string): string;
  acknowledgeRotation(gateway: string, credential: string): boolean;
  revoke(gateway: string, actor: string): void;
  addUser(username: string, passwordHash: string): void;
  changePassword(user: string, passwordHash: string, keepSession: string): void;
  user(username: string): UserIdentity | null;
  createSession(user: string, ttlMs?: number): string;
  session(token: string): SessionIdentity | null;
  endSession(token: string): void;
  audit(actor: string, action: AuditAction, gateway?: string, subject?: string): void;
  heartbeat(gateway:string,health:Health):void;
  health(gateway:string):Health|null;
  verifyHostKey(gateway:string,hash:string):boolean;
  queueUpdate(gateway:string,image:string,actor:string):GatewayUpdate;
  updateStatus(gateway:string,id:string,status:UpdateStatus):void;
  updates(gateway:string):GatewayUpdate[];
  recordDownlink(gateway:string,id:string,outcome:string):void;
  observeDevice(devEui:string,gateway:string):void;
  assignDevice(devEui:string,gateway:string|null,actor:string):void;
  devices():DeviceGateway[];
  close(): void;
}

/** SQLite WAL is sufficient for the first single central process. The interface
 * keeps credential/session operations independent of a future server database.
 * Secrets only leave this class on creation; persisted material is always hashed. */
export class SqliteIdentityStore implements IdentityStore {
  private db: Database.Database;
  constructor(filename: string, private now: () => number = Date.now) {
    this.db = new Database(filename);
    this.db.pragma('journal_mode = WAL');
    this.db.pragma('foreign_keys = ON');
    this.db.pragma('busy_timeout = 5000');
    this.db.transaction(() => this.db.exec(`
      CREATE TABLE IF NOT EXISTS central_schema (version INTEGER PRIMARY KEY);
      CREATE TABLE IF NOT EXISTS central_gateways (
        id TEXT PRIMARY KEY, name TEXT NOT NULL, credentialHash TEXT UNIQUE,
        previousHash TEXT UNIQUE, previousUntil INTEGER, revoked INTEGER NOT NULL DEFAULT 0,
        lastHeartbeat INTEGER, version TEXT);
      CREATE TABLE IF NOT EXISTS central_enrollments (
        tokenHash TEXT PRIMARY KEY, gateway TEXT NOT NULL REFERENCES central_gateways(id),
        expires INTEGER NOT NULL, consumed INTEGER NOT NULL DEFAULT 0);
      CREATE TABLE IF NOT EXISTS central_users (
        id TEXT PRIMARY KEY, username TEXT NOT NULL UNIQUE, passwordHash TEXT NOT NULL);
      CREATE TABLE IF NOT EXISTS central_sessions (
        tokenHash TEXT PRIMARY KEY, userId TEXT NOT NULL REFERENCES central_users(id), expires INTEGER NOT NULL);
      CREATE INDEX IF NOT EXISTS central_session_expiry ON central_sessions(expires);
      CREATE TABLE IF NOT EXISTS central_audit (
        id INTEGER PRIMARY KEY, timestamp INTEGER NOT NULL, actor TEXT NOT NULL,
        action TEXT NOT NULL, gateway TEXT, subject TEXT);
      CREATE TABLE IF NOT EXISTS central_health (gateway TEXT PRIMARY KEY REFERENCES central_gateways(id), health TEXT NOT NULL);
      CREATE TABLE IF NOT EXISTS central_updates(id TEXT PRIMARY KEY,gateway TEXT NOT NULL REFERENCES central_gateways(id),image TEXT NOT NULL,status TEXT NOT NULL,history TEXT NOT NULL);
      CREATE TABLE IF NOT EXISTS central_downlinks(gateway TEXT NOT NULL REFERENCES central_gateways(id),id TEXT NOT NULL,outcome TEXT NOT NULL,PRIMARY KEY(gateway,id,outcome));
      CREATE TABLE IF NOT EXISTS central_devices(devEui TEXT PRIMARY KEY,observedGateway TEXT NOT NULL REFERENCES central_gateways(id),overrideGateway TEXT REFERENCES central_gateways(id),lastSeen INTEGER NOT NULL);
      CREATE TABLE IF NOT EXISTS central_hostkeys(gateway TEXT PRIMARY KEY REFERENCES central_gateways(id),hash TEXT NOT NULL);
      INSERT OR IGNORE INTO central_schema VALUES (1);
    `))();
    // Version 2: deleted gateways are hidden and fenced, but their history is kept.
    const columns = (this.db.prepare('PRAGMA table_info(central_gateways)').all() as Array<{ name: string }>).map(column => column.name);
    if (!columns.includes('deleted')) this.db.transaction(() => {
      this.db.exec('ALTER TABLE central_gateways ADD COLUMN deleted INTEGER NOT NULL DEFAULT 0');
      this.db.exec('INSERT OR IGNORE INTO central_schema VALUES (2)');
    })();
    // Version 3: large fleets. A connection flag for the status filter, and indexes so that
    // listing, searching and per-gateway lookups never scan every gateway or device.
    if (!columns.includes('connected')) this.db.transaction(() => {
      this.db.exec('ALTER TABLE central_gateways ADD COLUMN connected INTEGER NOT NULL DEFAULT 0');
      this.db.exec('INSERT OR IGNORE INTO central_schema VALUES (3)');
    })();
    this.db.exec(`
      CREATE INDEX IF NOT EXISTS central_gateways_by_name ON central_gateways(deleted, name COLLATE NOCASE, id);
      CREATE INDEX IF NOT EXISTS central_updates_by_gateway ON central_updates(gateway);
      CREATE INDEX IF NOT EXISTS central_enrollments_by_gateway ON central_enrollments(gateway);
      CREATE INDEX IF NOT EXISTS central_devices_by_observed ON central_devices(observedGateway);
      CREATE INDEX IF NOT EXISTS central_devices_by_override ON central_devices(overrideGateway);
      CREATE INDEX IF NOT EXISTS central_devices_by_seen ON central_devices(lastSeen);`);
    // No agent is connected to a process that is just starting.
    this.db.exec('UPDATE central_gateways SET connected=0 WHERE connected<>0');
    this.selectGateway = this.db.prepare(`SELECT ${SqliteIdentityStore.columns} FROM central_gateways WHERE id=? AND deleted=0`);
  }
  private static columns = 'id,name,revoked,credentialHash IS NOT NULL AS enrolled,lastHeartbeat,version';
  private selectGateway: Database.Statement;
  private gatewayCount: { value: number; at: number } | null = null;
  /** Heartbeats and connection changes arrive from every gateway every few seconds. Writing each
   * one durably (one disk flush each) does not scale to thousands of gateways, so they are kept
   * here and written together in one transaction. Losing a second of them in a crash is harmless:
   * the next heartbeat replaces them. Credentials, enrollments and audit are still written at once. */
  private pendingHealth = new Map<string, { health: Health; time: number }>();
  private pendingConnected = new Map<string, boolean>();
  private flushTimer: ReturnType<typeof setTimeout> | null = null;
  private scheduleFlush(): void {
    if (this.flushTimer) return;
    this.flushTimer = setTimeout(() => { this.flushTimer = null; try { this.flush(); } catch { /* retried on the next change */ } }, 1000);
    this.flushTimer.unref?.();
  }
  /** Writes buffered heartbeats and connection changes now. */
  flush(): void {
    if (this.flushTimer) { clearTimeout(this.flushTimer); this.flushTimer = null; }
    if (!this.pendingHealth.size && !this.pendingConnected.size) return;
    const health = [...this.pendingHealth], connected = [...this.pendingConnected];
    this.db.transaction(() => {
      const beat = this.db.prepare('UPDATE central_gateways SET lastHeartbeat=?,version=? WHERE id=? AND revoked=0');
      const store = this.db.prepare('INSERT INTO central_health VALUES (?,?) ON CONFLICT(gateway) DO UPDATE SET health=excluded.health');
      for (const [gateway, entry] of health) {
        // A deleted gateway keeps its row (soft delete), so the reference stays valid.
        beat.run(entry.time, entry.health.version, gateway);
        store.run(gateway, JSON.stringify(entry.health));
      }
      const link = this.db.prepare('UPDATE central_gateways SET connected=? WHERE id=?');
      for (const [gateway, value] of connected) link.run(value ? 1 : 0, gateway);
    })();
    // Only drop what was written: newer entries that arrived meanwhile stay queued.
    for (const [gateway, entry] of health) if (this.pendingHealth.get(gateway) === entry) this.pendingHealth.delete(gateway);
    for (const [gateway, value] of connected) if (this.pendingConnected.get(gateway) === value) this.pendingConnected.delete(gateway);
  }
  private row(row: (Omit<GatewayIdentity, 'revoked' | 'enrolled'> & { revoked: number; enrolled: number }) | undefined): GatewayIdentity | null {
    if (!row) return null;
    const gateway = { ...row, revoked: !!row.revoked, enrolled: !!row.enrolled };
    // A buffered heartbeat is newer than the stored one.
    const beat = this.pendingHealth.get(gateway.id);
    if (beat && !gateway.revoked) { gateway.lastHeartbeat = beat.time; gateway.version = beat.health.version; }
    return gateway;
  }
  private static gatewayName(name: string): string {
    if (!name.trim() || name.length > 100 || /[\x00-\x1f]/.test(name)) throw new Error('Gateway name must contain 1–100 printable characters.');
    return name.trim();
  }
  createGateway(name: string, actor: string): GatewayIdentity {
    const clean = SqliteIdentityStore.gatewayName(name);
    const id = randomUUID();
    this.db.prepare('INSERT INTO central_gateways (id,name) VALUES (?,?)').run(id, clean);
    this.audit(actor, 'enrolment-created', id);
    this.gatewayCount = null;
    return { id, name: clean, revoked: false, enrolled: false, lastHeartbeat: null, version: null };
  }
  gateways(): GatewayIdentity[] {
    return (this.db.prepare(`SELECT ${SqliteIdentityStore.columns}
      FROM central_gateways WHERE deleted=0 ORDER BY name COLLATE NOCASE, id`).all() as
      Array<Omit<GatewayIdentity, 'revoked' | 'enrolled'> & { revoked: number; enrolled: number }>)
      .map(row => this.row(row)!);
  }
  gateway(id: string): GatewayIdentity | null {
    if (typeof id !== 'string' || !id || id.length > 64) return null;
    return this.row(this.selectGateway.get(id) as never);
  }
  findGateways(query: GatewayQuery): GatewayPage {
    const limit = Math.min(200, Math.max(1, Math.floor(Number(query.limit) || 50)));
    const offset = Math.min(10_000_000, Math.max(0, Math.floor(Number(query.offset) || 0)));
    const where = ['deleted=0'], params: Array<string | number> = [];
    const search = (query.search || '').trim().slice(0, 100);
    if (search) {
      // Case-insensitive part of the name, or the start of the gateway ID.
      const pattern = search.replace(/[\\%_]/g, character => `\\${character}`);
      where.push(`(name LIKE ? ESCAPE '\\' OR id LIKE ? ESCAPE '\\')`);
      params.push(`%${pattern}%`, `${pattern}%`);
    }
    if (query.status === 'active') where.push('revoked=0');
    else if (query.status === 'online') where.push('connected=1 AND revoked=0');
    else if (query.status === 'offline') where.push('connected=0 AND revoked=0 AND credentialHash IS NOT NULL');
    // "+" keeps SQLite on the name index (already in display order) instead of the credential index.
    else if (query.status === 'pending') where.push('revoked=0 AND +credentialHash IS NULL');
    else if (query.status === 'revoked') where.push('revoked=1');
    // Pending connection changes decide the status filter, so write them first.
    if (query.status && query.status !== 'active' && this.pendingConnected.size) this.flush();
    const rows = this.db.prepare(`SELECT ${SqliteIdentityStore.columns} FROM central_gateways
      WHERE ${where.join(' AND ')} ORDER BY name COLLATE NOCASE, id LIMIT ? OFFSET ?`).all(...params, limit + 1, offset) as never[];
    return { gateways: rows.slice(0, limit).map(row => this.row(row)!), hasMore: rows.length > limit };
  }
  countGateways(): number {
    // Counting a large table on every poll is wasteful; a few seconds of staleness is fine.
    if (this.gatewayCount && this.now() - this.gatewayCount.at < 10000) return this.gatewayCount.value;
    const value = this.db.prepare('SELECT COUNT(*) FROM central_gateways WHERE deleted=0').pluck().get() as number;
    this.gatewayCount = { value, at: this.now() };
    return value;
  }
  setConnected(gateway: string, connected: boolean): void {
    this.pendingConnected.set(gateway, connected); this.scheduleFlush();
  }
  devicesFor(gateway: string): string[] {
    return this.db.prepare(`SELECT devEui FROM central_devices WHERE overrideGateway=?
      UNION SELECT devEui FROM central_devices WHERE observedGateway=? AND overrideGateway IS NULL`).pluck().all(gateway, gateway) as string[];
  }
  renameGateway(gateway: string, name: string, actor: string): GatewayIdentity {
    const clean = SqliteIdentityStore.gatewayName(name);
    return this.db.transaction(() => {
      if (!this.db.prepare('UPDATE central_gateways SET name=? WHERE id=? AND deleted=0').run(clean, gateway).changes) throw new Error('Gateway not found.');
      this.audit(actor, 'gateway-renamed', gateway, clean);
      return this.gateway(gateway)!;
    })();
  }
  /** Removes a gateway from use: its credential and pending enrollments are destroyed
   * and device pins released. Rows are kept so billing, audit and outcome history stay intact. */
  deleteGateway(gateway: string, actor: string): void {
    this.db.transaction(() => {
      const result = this.db.prepare(`UPDATE central_gateways SET deleted=1,revoked=1,credentialHash=NULL,previousHash=NULL,previousUntil=NULL
        WHERE id=? AND deleted=0`).run(gateway);
      if (!result.changes) throw new Error('Gateway not found.');
      this.db.prepare('DELETE FROM central_enrollments WHERE gateway=?').run(gateway);
      this.db.prepare('UPDATE central_devices SET overrideGateway=NULL WHERE overrideGateway=?').run(gateway);
      this.audit(actor, 'gateway-deleted', gateway);
    })();
    this.pendingHealth.delete(gateway); this.pendingConnected.delete(gateway); this.gatewayCount = null;
  }
  enrollment(gateway: string, actor: string, ttlMs = ENROLLMENT_TTL_MS): string {
    if (!Number.isInteger(ttlMs) || ttlMs < 1000 || ttlMs > 3600000) throw new Error('Invalid enrollment lifetime.');
    const token = newSecret();
    this.db.transaction(() => {
      const row = this.db.prepare('SELECT credentialHash,revoked FROM central_gateways WHERE id=? AND deleted=0').get(gateway) as { credentialHash: string | null; revoked: number } | undefined;
      if (!row || (row.credentialHash && !row.revoked)) throw new Error('Revoke an enrolled gateway before replacing its identity.');
      this.db.prepare('DELETE FROM central_enrollments WHERE gateway=? OR expires<=?').run(gateway, this.now());
      this.db.prepare('INSERT INTO central_enrollments (tokenHash,gateway,expires) VALUES (?,?,?)').run(hashSecret(token), gateway, this.now() + ttlMs);
      this.audit(actor, 'enrolment-created', gateway);
    })();
    return token;
  }
  exchange(token: string): { gateway: string; credential: string } | null {
    if (!/^[A-Za-z0-9_-]{43}$/.test(token)) return null;
    return this.db.transaction(() => {
      const row = this.db.prepare('SELECT gateway FROM central_enrollments WHERE tokenHash=? AND consumed=0 AND expires>?').get(hashSecret(token), this.now()) as { gateway: string } | undefined;
      if (!row) return null;
      const credential = newSecret();
      this.db.prepare('UPDATE central_enrollments SET consumed=1 WHERE tokenHash=?').run(hashSecret(token));
      this.db.prepare('UPDATE central_gateways SET credentialHash=?, previousHash=NULL,previousUntil=NULL,revoked=0 WHERE id=?').run(hashSecret(credential), row.gateway);
      this.audit('agent', 'enrolled', row.gateway);
      return { gateway: row.gateway, credential };
    })();
  }
  authenticateAgent(credential: string): string | null {
    if (!/^[A-Za-z0-9_-]{43}$/.test(credential)) return null;
    const digest = hashSecret(credential);
    const row = this.db.prepare(`SELECT id FROM central_gateways WHERE revoked=0 AND
      (credentialHash=? OR (previousHash=? AND previousUntil>?))`).get(digest, digest, this.now()) as { id: string } | undefined;
    return row?.id || null;
  }
  rotate(gateway: string, actor: string): string {
    const credential = newSecret();
    this.db.transaction(() => {
      const result = this.db.prepare(`UPDATE central_gateways SET previousHash=credentialHash,previousUntil=?,credentialHash=?
        WHERE id=? AND revoked=0 AND credentialHash IS NOT NULL AND (previousHash IS NULL OR previousUntil<=?)`)
        .run(this.now() + 120000, hashSecret(credential), gateway, this.now());
      if (!result.changes) throw new Error('Gateway cannot rotate now; another rotation may be pending.');
      this.audit(actor, 'credential-rotated', gateway);
    })();
    return credential;
  }
  acknowledgeRotation(gateway: string, credential: string): boolean {
    return this.db.transaction(() => {
      const result = this.db.prepare('UPDATE central_gateways SET previousHash=NULL,previousUntil=NULL WHERE id=? AND credentialHash=? AND revoked=0 AND previousHash IS NOT NULL')
        .run(gateway, hashSecret(credential));
      if (result.changes) this.audit('agent', 'credential-rotation-acknowledged', gateway);
      return !!result.changes;
    })();
  }
  revoke(gateway: string, actor: string): void {
    this.pendingHealth.delete(gateway);
    this.db.transaction(() => {
      this.db.prepare('UPDATE central_gateways SET revoked=1,credentialHash=NULL,previousHash=NULL,previousUntil=NULL WHERE id=?').run(gateway);
      this.db.prepare('DELETE FROM central_enrollments WHERE gateway=?').run(gateway);
      this.audit(actor, 'credential-revoked', gateway);
    })();
    // The connection registry must synchronously close this gateway's live link.
  }
  addUser(username: string, passwordHash: string): void {
    if (!/^[A-Za-z0-9_.@-]{1,100}$/.test(username) || !/^scrypt\$[a-f0-9]{32}\$[a-f0-9]{128}$/.test(passwordHash)) throw new Error('Invalid user or password hash.');
    this.db.prepare('INSERT INTO central_users VALUES (?,?,?)').run(randomUUID(), username, passwordHash);
  }
  /** Replaces a password hash and ends every other session of that user; keepSession stays signed in. */
  changePassword(user: string, passwordHash: string, keepSession: string): void {
    if (!/^scrypt\$[a-f0-9]{32}\$[a-f0-9]{128}$/.test(passwordHash)) throw new Error('Invalid password hash.');
    this.db.transaction(() => {
      if (!this.db.prepare('UPDATE central_users SET passwordHash=? WHERE id=?').run(passwordHash, user).changes) throw new Error('User not found.');
      this.db.prepare('DELETE FROM central_sessions WHERE userId=? AND tokenHash<>?').run(user, hashSecret(keepSession));
      this.audit(user, 'password-changed');
    })();
  }
  user(username: string): UserIdentity | null {
    return this.db.prepare('SELECT * FROM central_users WHERE username=?').get(username) as UserIdentity | undefined || null;
  }
  createSession(user: string, ttlMs = 8 * 3600000): string {
    if (!Number.isInteger(ttlMs) || ttlMs < 1000 || ttlMs > 86400000) throw new Error('Invalid session lifetime.');
    const token = newSecret();
    this.db.prepare('DELETE FROM central_sessions WHERE expires<=?').run(this.now());
    this.db.prepare('INSERT INTO central_sessions VALUES (?,?,?)').run(hashSecret(token), user, this.now() + ttlMs);
    return token;
  }
  session(token: string): SessionIdentity | null {
    if (!/^[A-Za-z0-9_-]{43}$/.test(token)) return null;
    return this.db.prepare(`SELECT u.id,u.username,s.expires FROM central_sessions s
      JOIN central_users u ON s.userId=u.id WHERE s.tokenHash=? AND s.expires>?`).get(hashSecret(token), this.now()) as SessionIdentity | undefined || null;
  }
  endSession(token: string): void { this.db.prepare('DELETE FROM central_sessions WHERE tokenHash=?').run(hashSecret(token)); }
  audit(actor: string, action: AuditAction, gateway?: string, subject?: string): void {
    // Callers supply identity IDs and fixed statuses only, never request bodies.
    if ([actor, gateway, subject].some(value => value !== undefined && (value.length > 128 || /[\x00-\x1f]/.test(value)))) throw new Error('Invalid audit identity.');
    this.db.prepare('INSERT INTO central_audit(timestamp,actor,action,gateway,subject) VALUES (?,?,?,?,?)').run(this.now(), actor, action, gateway ?? null, subject ?? null);
  }
  close(): void { try { this.flush(); } finally { this.db.close(); } }
  heartbeat(gateway:string,health:Health):void {
    this.pendingHealth.set(gateway,{health,time:this.now()});this.scheduleFlush();
  }
  health(gateway:string):Health|null {
    const pending=this.pendingHealth.get(gateway);if(pending)return pending.health;
    const row=this.db.prepare('SELECT health FROM central_health WHERE gateway=?').get(gateway) as {health:string}|undefined;return row?JSON.parse(row.health) as Health:null;
  }
  updates(gateway:string):GatewayUpdate[]{return (this.db.prepare('SELECT * FROM central_updates WHERE gateway=? ORDER BY rowid DESC LIMIT 100').all(gateway) as Array<Omit<GatewayUpdate,'history'>&{history:string}>).map(row=>({...row,history:JSON.parse(row.history) as GatewayUpdate['history']}));}
  queueUpdate(gateway:string,image:string,actor:string):GatewayUpdate{
    if(!validImageDigest(image)||!this.health(gateway)?.updatesEnabled)throw new Error('Updates disabled or invalid digest.');
    if(this.updates(gateway).some(job=>['queued','verifying','downloading','restarting'].includes(job.status)))throw new Error('Gateway already has an update.');
    const job:GatewayUpdate={id:randomUUID(),gateway,image,status:'queued',history:[{status:'queued',time:this.now()}]};
    this.db.prepare('INSERT INTO central_updates VALUES (?,?,?,?,?)').run(job.id,gateway,image,job.status,JSON.stringify(job.history));this.audit(actor,'update-status',gateway,job.id);return job;
  }
  updateStatus(gateway:string,id:string,status:UpdateStatus):void{
    const job=this.updates(gateway).find(job=>job.id===id);if(!job||job.status===status)return;
    if(['succeeded','rolled-back','cancelled'].includes(job.status))return;
    job.history.push({status,time:this.now()});this.db.prepare('UPDATE central_updates SET status=?,history=? WHERE id=? AND gateway=?').run(status,JSON.stringify(job.history),id,gateway);this.audit('agent','update-status',gateway,id);
  }
  recordDownlink(gateway:string,id:string,outcome:string):void{
    this.db.transaction(()=>{const result=this.db.prepare('INSERT OR IGNORE INTO central_downlinks VALUES (?,?,?)').run(gateway,id,outcome);
      if(result.changes)this.audit('agent',outcome==='enqueued'?'state-downlink':'state-downlink-uncertain',gateway,id);
    })();
  }
  devices():DeviceGateway[]{
    return (this.db.prepare('SELECT devEui,observedGateway,COALESCE(overrideGateway,observedGateway) AS gateway,overrideGateway IS NOT NULL AS overridden,lastSeen FROM central_devices ORDER BY lastSeen DESC').all() as Array<Omit<DeviceGateway,'overridden'>&{overridden:number}>).map(row=>({...row,overridden:!!row.overridden}));
  }
  observeDevice(devEui:string,gateway:string):void{
    if(!/^[a-fA-F0-9]{16}$/.test(devEui))throw new Error('Invalid device identifier.');
    this.db.prepare('INSERT INTO central_devices VALUES (?,?,NULL,?) ON CONFLICT(devEui) DO UPDATE SET observedGateway=excluded.observedGateway,lastSeen=excluded.lastSeen').run(devEui.toLowerCase(),gateway,this.now());
  }
  assignDevice(devEui:string,gateway:string|null,actor:string):void{
    if(!/^[a-fA-F0-9]{16}$/.test(devEui)||gateway!==null&&!(this.gateway(gateway)&&!this.gateway(gateway)!.revoked))throw new Error('Invalid device assignment.');
    const result=this.db.prepare('UPDATE central_devices SET overrideGateway=? WHERE devEui=?').run(gateway,devEui.toLowerCase());
    if(!result.changes)throw new Error('Device has not been observed.');
    this.audit(actor,'device-assignment',gateway||undefined,devEui.toLowerCase());
  }
  verifyHostKey(gateway:string,hash:string):boolean {
    if(!/^[a-fA-F0-9]{64}$/.test(hash))return false;
    this.db.prepare('INSERT OR IGNORE INTO central_hostkeys VALUES (?,?)').run(gateway,hash);
    const row=this.db.prepare('SELECT hash FROM central_hostkeys WHERE gateway=?').get(gateway) as {hash:string};return row.hash===hash;
  }
}
