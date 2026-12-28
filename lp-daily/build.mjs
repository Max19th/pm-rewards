// Builds data/<day>.json (top 1000 LP wallets for one UTC day) and data/index.json.
// Run: node build.mjs   Needs Node 20 or newer, no packages and no API keys.
import {readFile, writeFile, mkdir, readdir} from 'node:fs/promises';

const TOP = 1000, PARALLEL = 8, LOOKBACK = 7, DAY = 86400;
const API = process.env.PM_API || 'https://data-api.polymarket.com/v2/';
const PR = process.env.PR_URL || 'https://polyrewards.fun/';
const BM = process.env.BM_URL || 'https://www.betmoar.fun/';
const ADDR = /^0x[0-9a-f]{40}$/;
const now = Date.now() / 1000;
const iso = s => new Date(s * 1000).toISOString().slice(0, 10);
const sec = d => Date.parse(d + 'T00:00:00Z') / 1000;
const nap = ms => new Promise(r => setTimeout(r, ms));
const round = n => Math.round(n * 1e4) / 1e4;
const read = async f => { try { return JSON.parse(await readFile('data/' + f, 'utf8')); } catch { return null; } };
const write = (f, v) => writeFile('data/' + f, JSON.stringify(v));

async function getJSON(url, tries = 5) {
  for (let i = 1; ; i++) {
    let wait = i * 1500;
    try {
      const r = await fetch(url, {signal: AbortSignal.timeout(30000), headers: {'user-agent': 'lp-daily'}});
      if (r.ok) return await r.json();
      if (r.status !== 429 && r.status < 500) i = tries;
      wait = Math.min(60, +r.headers.get('retry-after') || wait / 1000) * 1000;
      throw new Error(`HTTP ${r.status} ${new URL(url).hostname}`);
    } catch (e) { if (i >= tries) throw e; }
    await nap(wait);
  }
}
async function pool(items, job) {
  const q = [...items];
  await Promise.all(Array.from({length: PARALLEL}, async () => { while (q.length) await job(q.shift()); }));
}

await mkdir('data', {recursive: true});

// 1. Which wallets could have been paid: PolyRewards' lists plus every wallet seen before
const wallets = new Map(await read('wallets.json') || []);
let pr = null;
try {
  const meta = await getJSON(PR + 'meta.json', 3);
  if (!/^_data\/[0-9a-f]+\/$/.test(meta.data_path)) throw new Error('unexpected PolyRewards path');
  const d7 = await getJSON(PR + meta.data_path + 'rewards_7d.json', 3);
  const d1 = await getJSON(PR + meta.data_path + 'rewards_24h.json', 3);
  for (const x of [...d7, ...d1]) { const w = String(x.address).toLowerCase(); if (ADDR.test(w)) wallets.set(w, x.name); }
  pr = {payout: meta.lp_anchor_date, rows: d1};
} catch (e) { console.warn('PolyRewards unavailable, using saved wallets:', e.message); }
if (!wallets.size) throw new Error('No wallet list available');
console.log('wallets to check', wallets.size);

// 2. Real payouts for each wallet, straight from Polymarket
const today = sec(iso(now)), pays = new Map(), lastPaid = new Map();
let failed = 0;
await pool(wallets.keys(), async w => {
  try {
    const r = await getJSON(`${API}activity?user=${w}&type=REWARD&start=${today - (LOOKBACK - 1) * DAY}&limit=500`);
    const p = {};
    for (const t of r.data) {
      if (t.type !== 'REWARD' || t.proxy_wallet.toLowerCase() !== w) continue; // skip sister wallets
      const d = iso(t.timestamp); p[d] = (p[d] || 0) + t.usdc_size;
      if (t.name) wallets.set(w, t.name);
    }
    if (Object.keys(p).length) pays.set(w, p);
  } catch { failed++; }
});
console.log('paid in the last week', pays.size, 'failed', failed);
if (failed > wallets.size * .02) throw new Error(`${failed} wallets failed, keeping the old data`);

// 3. Betmoar's public top 50 by volume, used only as a cross-check
let bm = null;
try {
  const b = await getJSON(BM + 'api/profile-categories/leaderboard?board=earnings&offset=0&metric=volume&period=1d', 2);
  bm = {day: iso(Date.parse(b.asOf) / 1000 - DAY), rows: new Map(b.rows.filter(r => r.wallet).map(r => [r.wallet.toLowerCase(), r.volume]))};
} catch (e) { console.warn('Betmoar unavailable:', e.message); }

// 4. One file per day. A day is final once it is 6 hours old and PolyRewards has caught up with it
for (let i = 1; i <= LOOKBACK; i++) {
  const day = iso(today - i * DAY), payout = iso(sec(day) + DAY), old = await read(day + '.json');
  if (old?.final) continue;
  const paid = [...pays].filter(([, p]) => p[payout] > 0).map(([w, p]) => [w, p[payout]]).sort((a, b) => b[1] - a[1]);
  if (!paid.length) { console.log(day, 'not paid yet'); continue; }
  const rows = paid.slice(0, TOP).map(([w, r]) => [w, wallets.get(w) || '', round(r), null, null, 0]);
  let missing = 0;
  await pool(rows, async x => {
    try {
      const v = (await getJSON(`${API}user-volume?user=${x[0]}&start=${sec(day)}&end=${sec(day)}`)).data;
      x[3] = round(v.volume_usdc); x[4] = v.trade_count;
      const b = bm?.day === day ? bm.rows.get(x[0]) : null;
      if (b != null && Math.abs(b - x[3]) <= Math.max(1, b * .001)) x[5] = 1;
    } catch { missing++; }
  });
  let match = null;
  if (pr?.payout === payout) {
    const m = new Map(paid);
    match = [pr.rows.filter(x => Math.abs((m.get(x.address.toLowerCase()) || 0) - x.rewards) < .01).length, pr.rows.length];
  }
  const final = !missing && !failed && now > sec(day) + DAY + 6 * 3600 && !!pr && pr.payout >= payout;
  await write(day + '.json', {day, final, total: round(paid.reduce((s, x) => s + x[1], 0)), paid: paid.length, match: match || old?.match || null, rows});
  console.log(day, 'paid', paid.length, 'volume missing', missing, 'final', final, 'match', match);
}

// 5. Remember active wallets only, so the list does not grow forever
await write('wallets.json', [...wallets].filter(([w]) => pays.has(w)));
const days = (await readdir('data')).filter(f => /^\d{4}-\d\d-\d\d\.json$/.test(f)).map(f => f.slice(0, 10)).sort().reverse();
if (!days.length) throw new Error('No day could be built');
await write('index.json', {updated: new Date().toISOString(), days});
