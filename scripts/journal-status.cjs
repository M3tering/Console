// Shows the agent's journal on a managed gateway: how full it is, by state and meter, what is still in
// progress, and what is waiting for central. Read-only. Run through ./journal-status.sh, in the Console container.
const fs = require('fs');
const file = '/opt/app/.data/agent/operations.db';
if (!fs.existsSync(file)) { console.log('No agent journal here: this is not a managed gateway (or its agent has never started).'); process.exit(2); }
const db = new (require('better-sqlite3'))(file, { readonly: true });
const q = s => db.prepare(s).all();
const one = s => db.prepare(s).get();
const limit = Number(process.env.JOURNAL_LIMIT || process.env.AGENT_QUEUE_LIMIT || 50000);
const show = Number(process.env.JOURNAL_SHOW ?? 20);
const hasTime = q('PRAGMA table_info(agent_operations)').some(c => c.name === 'receivedAt');
const time = hasTime ? 'receivedAt' : "strftime('%s', substr(json_extract(event,'$.time'),1,19)) * 1000";
const when = ms => (ms ? new Date(Number(ms)).toISOString().replace('.000Z', 'Z') : 'unknown');
const total = one('SELECT COUNT(*) n FROM agent_operations').n;
const percent = 100 * total / limit;
console.log('Journal: ' + total + ' report(s), limit ' + limit + ' (' + percent.toFixed(1) + '% full)' +
  (total >= limit ? '  <- FULL: the agent refuses every new report' : percent >= 90 ? '  <- nearly full' : ''));
if (!hasTime) console.log('  (This agent is older than the journal clean-up: settled reports are never removed. Update the gateway.)');
console.log('\nBy state:');
for (const r of q('SELECT state, COUNT(*) n FROM agent_operations GROUP BY state ORDER BY n DESC')) console.log('  ' + r.state.padEnd(16) + r.n);
console.log('\nBy meter:');
for (const r of q('SELECT devEui, COUNT(*) n, MIN(' + time + ') a, MAX(' + time + ') b FROM agent_operations GROUP BY devEui ORDER BY devEui'))
  console.log('  ' + r.devEui + '  ' + r.n + ' report(s), oldest ' + when(r.a) + ', newest ' + when(r.b));
const busy = q("SELECT id, devEui, state, owner FROM agent_operations WHERE state IN ('received','owned','decided','enqueue-started','uncertain') ORDER BY sequence");
console.log('\nIn progress or uncertain: ' + busy.length);
for (const r of busy.slice(0, show)) console.log('  ' + r.id + '  ' + r.devEui + '  ' + r.state + (r.owner ? ' (' + r.owner + ')' : ''));
if (busy.length > show) console.log('  ... ' + (busy.length - show) + ' more (use --show N)');
console.log('\nWaiting to be handed over to central: ' + one("SELECT COUNT(*) n FROM agent_replays WHERE target='central'").n);
console.log('Results central has not acknowledged: ' + one('SELECT COUNT(*) n FROM agent_operations o WHERE o.attempted=1 AND NOT EXISTS (SELECT 1 FROM agent_result_acks a WHERE a.id=o.id)').n);
const c = one('SELECT SUM(uncertain) uncertain, SUM(reconciled) reconciled, SUM(superseded) superseded FROM agent_counters') || {};
console.log('Lifetime totals: uncertain ' + (c.uncertain ?? 0) + ', reconciled ' + (c.reconciled ?? 0) + ', superseded ' + (c.superseded ?? 0));
console.log('Database size: ' + (fs.statSync(file).size / 1e6).toFixed(1) + ' MB');
