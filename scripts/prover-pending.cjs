// Lists readings waiting for the prover: stored readings whose nonce is above the meter's nonce
// confirmed on-chain (what ./prover-batch.sh and the scheduled prover job send). Read-only.
// Run through ./prover-pending.sh, inside the Console container.
const db = new (require('better-sqlite3'))('/opt/app/.data/m3tering.db', { readonly: true });
const { JsonRpcProvider, Contract } = require('ethers');
const provider = new JsonRpcProvider(process.env.MAINNET_RPC);
const rollup = new Contract(process.env.ROLLUP_CONTRACT_ADDRESS, ['function nonce(uint64) view returns (uint24)'], provider);
const show = Number(process.env.PROVER_PENDING_SHOW ?? 10);
if ((process.env.CONSOLE_ROLE || '') === 'gateway')
  console.log('Note: this is a managed gateway. Central sends readings to the prover; these are the readings kept here.');
(async () => {
  let total = 0;
  for (const m of db.prepare('SELECT tokenId, devEui FROM meters ORDER BY tokenId').all()) {
    let confirmed;
    try { confirmed = Number(await rollup.nonce(m.tokenId, { blockTag: 'finalized' })); }
    catch (e) { console.log('meter ' + m.tokenId + ' (' + m.devEui + '): could not read its confirmed nonce on-chain (' + (e.shortMessage || e.message) + ')'); continue; }
    const rows = db.prepare('SELECT nonce, receivedAt, raw FROM transactions WHERE identifier = ? AND nonce > ? ORDER BY nonce').all(m.tokenId, confirmed);
    total += rows.length;
    console.log('meter ' + m.tokenId + ' (' + m.devEui + '): confirmed on-chain ' + confirmed + ', pending for the prover ' + rows.length +
      (rows.length ? ' (nonces ' + rows[0].nonce + '-' + rows[rows.length - 1].nonce + ')' : ''));
    if (rows.length && rows[0].nonce !== confirmed + 1)
      console.log('   gap: nonces ' + (confirmed + 1) + '-' + (rows[0].nonce - 1) + ' are not stored here; the prover needs them from elsewhere first');
    for (const r of rows.slice(0, show)) {
      const energy = Buffer.from(r.raw, 'hex').readUInt32BE(4) / 1e6;
      console.log('   nonce ' + r.nonce + '  energy ' + energy + ' kWh  received ' + new Date(r.receivedAt).toISOString());
    }
    if (show && rows.length > show) console.log('   ... ' + (rows.length - show) + ' more (use --show N or --show all)');
  }
  console.log(total + ' reading(s) pending for the prover in total.');
})().then(() => { provider.destroy(); process.exit(0); }, e => { console.error('Failed: ' + (e.shortMessage || e.message)); provider.destroy(); process.exit(1); });
