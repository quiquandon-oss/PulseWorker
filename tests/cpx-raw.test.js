// Raw sources for CryptoPredict X: capture before scoring, storage, ok/stale, history without look-ahead, route rules.
import { describe, it, expect, vi, afterEach } from 'vitest';
import { readFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { extractFunctions } from './helpers/extract.js';
import { CAPTURE, FRED_HEADERS, RAW_SOURCES, fredKnownAt, fredReadDue, lastFredReads, latestRaw, rawHistory, rawTap, storeRaw } from '../cpx-raw.js';
import { handleCryptoPredictContextApi } from '../cpx-context-api.js';

const { DatabaseSync } = createRequire(import.meta.url)('node:sqlite');
const H = 3600000, NOW = Date.UTC(2026, 11, 24, 8, 5);
const SRC = readFileSync(new URL('../worker.js', import.meta.url), 'utf8');
const slice = (a, b) => SRC.slice(SRC.indexOf(a), SRC.indexOf(b, SRC.indexOf(a)));
const collect = new Function('FRED_HEADERS', 'fredReadDue', 'lastFredReads', [
  extractFunctions('parseRssTitles', 'stripHtml', 'recomputeComposite'),
  `const SENTIMENT_DEFAULT_WEIGHTS = {}, SENTIMENT_DEFAULT_WEIGHTS_VERSION = 'x', V1_COMPOSITE_FORMULA = 'x';`,
  `const getHlOiReading = async () => ({ status: 'MISSING' }), getRiskRegimeReading = async () => ({ status: 'MISSING' });`,
  slice('// ═══ Server-side V1 sentiment collection', 'export default {'), 'return collectServerSources;'].join('\n'))(FRED_HEADERS, fredReadDue, lastFredReads);

const json = (b, status = 200) => ({ ok: status < 400, status, json: async () => b, text: async () => (typeof b === 'string' ? b : JSON.stringify(b)) });
const HL = [{ universe: ['BTC', 'ETH', 'HYPE', 'SOL', 'LINK'].map((name) => ({ name })) },
  ['0.00003', '0.00001', '0.00005', '-0.00001', '0.0000125'].map((funding) => ({ funding, markPx: '101', prevDayPx: '100', openInterest: '7' }))];
const XYZ = [{ universe: ['BRENTOIL', 'EUR', 'GOLD'].map((n) => ({ name: 'xyz:' + n })) }, [['82', '80'], ['1.09', '1.1'], ['2050', '2000']].map(([markPx, prevDayPx]) => ({ markPx, prevDayPx }))];
const net = (over = {}) => async (url, init = {}) => {
  for (const k of Object.keys(over)) if (url.includes(k)) return over[k](url, init);
  if (url.includes('hyperliquid')) return json(JSON.parse(init.body).dex === 'xyz' ? XYZ : HL);
  if (url.includes('alternative.me')) return json({ data: [{ value: '13', value_classification: 'Extreme Fear', timestamp: String((NOW - 8 * H) / 1000 | 0) }] });
  if (url.includes('coingecko')) return json({ data: { market_cap_change_percentage_24h_usd: -2.4, total_market_cap: { usd: 3e12 }, total_volume: { usd: 1e11 }, market_cap_percentage: { btc: 57, eth: 12 }, updated_at: (NOW - 6e5) / 1000 } });
  if (url.includes('mempool')) return json({ difficultyChange: 3.1, remainingBlocks: 900 });
  if (url.includes('stlouisfed')) return json({ observations: [{ date: '2026-12-22', value: '4.10' }, { date: '2026-12-21', value: '4.20' }] });
  if (url.includes('yahoo')) return json({ chart: { result: [{ meta: { regularMarketPrice: 99, regularMarketTime: (NOW - 11 * H) / 1000 }, timestamp: [1, 2], indicators: { quote: [{ close: [97, 99] }] } }] } });
  return json('<rss><item><title>Bitcoin rally</title></item></rss>');
};
function db() {
  const d = new DatabaseSync(':memory:');
  const prepare = (sql) => { let args = []; const o = { bind: (...a) => { args = a; return o; }, run: async () => { const r = d.prepare(sql).run(...args); return { meta: { changes: Number(r.changes) } }; },
    all: async () => ({ results: d.prepare(sql).all(...args) }), first: async () => d.prepare(sql).get(...args) ?? null }; return o; };
  return { d, DB: { prepare, batch: async (l) => { for (const s of l) await s.run(); } } };
}
const run = async (fetchImpl, now = NOW) => { const t = rawTap(now); const out = await collect({ DB: { prepare: () => ({ all: async () => ({ results: [] }) }) }, FRED_API_KEY: 'k' }, { now, fetchImpl, sleep: async () => {}, raw: { tap: t.tap, capture: CAPTURE } }); return { rows: t.rows, out }; };
const SNAP = Object.entries(RAW_SOURCES).filter(([, s]) => s.store === 'snap').map(([id]) => id);

describe('capture before scoring', () => {
  it('takes the raw value of every hourly source and no score', async () => {
    const { rows, out } = await run(net());
    expect([...rows.keys()].sort()).toEqual([...SNAP].sort());
    expect(rows.get('funding').values.BTC.funding).toBe(0.00003);
    expect(rows.get('oil').values).toEqual({ markPx: 82, prevDayPx: 80 });
    expect(rows.get('yield10y')).toMatchObject({ values: { value: 4.1, date: '2026-12-22', previous: 4.2 }, observedAt: Date.UTC(2026, 11, 22) });
    expect(rows.get('fng').values).toEqual({ value: 13, label: 'Extreme Fear' });
    expect(rows.get('cryptonews').values).toEqual({ titles: ['Bitcoin rally'] });
    expect(JSON.stringify([...rows.values()])).not.toMatch(/"score"/);
    expect(out.observations.find((o) => o.source_id === 'oil').status).toBe('ok');
  });
  it('gives the same V1 scores with and without the capture, also when the capture throws', async () => {
    const env = { DB: { prepare: () => ({ all: async () => ({ results: [] }) }) }, FRED_API_KEY: 'k' }, o = { now: NOW, fetchImpl: net(), sleep: async () => {} };
    const clean = (r) => r.observations.map(({ latency_ms, ...x }) => x);
    const plain = clean(await collect(env, o));
    expect(clean(await collect(env, { ...o, raw: { tap: () => {}, capture: CAPTURE } }))).toEqual(plain);
    const err = vi.spyOn(console, 'error').mockImplementation(() => {});
    expect(clean(await collect(env, { ...o, raw: { tap: () => { throw new Error('x'); }, capture: CAPTURE } }))).toEqual(plain);
    err.mockRestore();
  });
  it('keeps the raw value when V1 cannot score it, and stores nothing for a failed provider', async () => {
    const { rows, out } = await run(net({ coingecko: () => json({ data: { total_market_cap: { usd: 5 } } }), mempool: () => json({}, 500) }));
    expect(out.observations.find((o) => o.source_id === 'global').status).toBe('error');
    expect(rows.get('global').values.total_market_cap_usd).toBe(5);
    expect(rows.has('onchain')).toBe(false);
  });
});

describe('ok or stale', () => {
  it('lists every source; reads that stop turn stale', async () => {
    const e = db(); const { rows } = await run(net()); await storeRaw(e, rows, NOW);
    const at = async (now) => Object.fromEntries((await latestRaw(e, now)).map((s) => [s.id, s]));
    const now = await at(NOW + 60000);
    expect(Object.keys(now)).toEqual(Object.keys(RAW_SOURCES));
    for (const id of SNAP) expect([id, now[id].status]).toEqual([id, 'ok']);
    expect(now.sosovalue).toMatchObject({ status: 'stale', reason: 'No API key on the V1 Worker' });
    expect(now.okx_liquidations).toMatchObject({ status: 'stale', reason: 'No data yet' });
    for (const id of SNAP) expect([id, (await at(NOW + (RAW_SOURCES[id].readAge ? 15 : 5) * H))[id].status]).toEqual([id, 'stale']);
    for (const s of Object.values(now)) expect(['ok', 'stale']).toContain(s.status);
  });
  it('a fresh read of old provider data is stale; a quiet feed that is still checked is ok', async () => {
    const e = db(); const t = rawTap(NOW); t.tap('fng', { value: 1 }, NOW - 40 * H); await storeRaw(e, t.rows, NOW);
    e.d.exec(`CREATE TABLE sv2_source_state (source_id TEXT, last_success_ts INTEGER); CREATE TABLE sv2_evidence (source_id TEXT, title TEXT, summary TEXT, published_ts INTEGER, retrieved_ts INTEGER);
      INSERT INTO sv2_source_state VALUES ('sec_press', ${NOW - H}), ('ecb_press', ${NOW - 25 * H}); INSERT INTO sv2_evidence VALUES ('sec_press', 'Old', NULL, ${NOW - 90 * H}, ${NOW - 89 * H})`);
    const s = Object.fromEntries((await latestRaw(e, NOW)).map((x) => [x.id, x]));
    expect(s.fng.reason).toBe('Provider data is too old');
    expect(s.sec_press).toMatchObject({ status: 'ok', values: { titles: ['Old'] } });
    expect(s.ecb_press.status).toBe('stale');
  });
  it('a second run in the same hour does not replace the first value', async () => {
    const e = db(); for (const [v, at] of [[1, NOW], [2, NOW + 60000]]) { const t = rawTap(at); t.tap('fng', { value: v }); await storeRaw(e, t.rows, at); }
    expect(e.d.prepare('SELECT values_json FROM cpx_raw_snapshots').all().map((r) => r.values_json)).toEqual(['{"value":1}']);
  });
});

describe('history has no look-ahead', () => {
  it('FRED counts as known on the next weekday at 23:00 UTC', () => {
    expect(new Date(fredKnownAt('2026-12-18')).toISOString()).toBe('2026-12-21T23:00:00.000Z');   // Friday -> Monday
    expect(new Date(fredKnownAt('2026-12-22')).toISOString()).toBe('2026-12-23T23:00:00.000Z');
  });
  it('drops rows that were not usable yet, for each provider', async () => {
    const fetchImpl = net({
      stlouisfed: () => json({ observations: [{ date: '2026-12-22', value: '4.1' }, { date: '2026-12-23', value: '9' }, { date: '2026-12-21', value: '.' }] }),
      yahoo: () => json({ chart: { result: [{ timestamp: [Date.UTC(2026, 11, 22, 14, 30) / 1000, Date.UTC(2026, 11, 24, 14, 30) / 1000], indicators: { quote: [{ close: [97, 99] }] } }] } }),
      hyperliquid: (u, i) => { const b = JSON.parse(i.body); return json(b.type === 'fundingHistory' ? [{ time: NOW - 2 * H + 57, fundingRate: '0.00001' }] : [{ t: NOW - H, T: NOW - 1, c: '5' }, { t: NOW, T: NOW + H - 1, c: '6' }]); } });
    const h = (id, from = NOW - 10 * 24 * H, to = NOW) => rawHistory({ FRED_API_KEY: 'k' }, id, from, to, { fetchImpl, now: NOW });
    expect((await h('yield10y')).rows.map((r) => r.values.value)).toEqual([4.1]);
    expect((await h('strc')).rows.map((r) => r.values.STRC.price)).toEqual([97]);
    expect((await h('btc')).rows.map((r) => r.values.price)).toEqual([5]);
    const f = await h('longshort', NOW - 30 * 24 * H);
    expect(Object.keys(f.rows[0].values)).toEqual(['BTC', 'ETH', 'HYPE', 'SOL', 'LINK']);
    expect(f.rows[0].t).toBeGreaterThanOrEqual(NOW - 2 * H + 57);
    expect(f.next).toBe(NOW - 10 * 24 * H + 1);
  });
  it('Foufi is usable from its processing time and carries the opinion and the summary', async () => {
    const e = db();
    e.d.exec('CREATE TABLE foufi_digest (video_id TEXT, published_ts INTEGER, title TEXT, url TEXT, transcript_status TEXT, summary_json TEXT, overall_lean TEXT, fetched_ts INTEGER, video_type TEXT)');
    e.d.prepare('INSERT INTO foufi_digest VALUES (?,?,?,?,?,?,?,?,?)').run('a', NOW - 5 * H, 'T', 'u', 'ok', JSON.stringify({ market_summary: 'M', macro: { lean: 'bearish' }, coins: { BTC: { score: -1 } } }), 'bearish', NOW - 4 * H, 'daily');
    const [r] = (await rawHistory(e, 'foufi', NOW - 24 * H, NOW, { now: NOW })).rows;
    expect(r).toMatchObject({ t: NOW - 4 * H, observed_at: NOW - 5 * H, values: { title: 'T', opinion: 'bearish', summary: 'M', macro_lean: 'bearish', coin_scores: { BTC: -1 } } });
    expect((await rawHistory(e, 'foufi', NOW - 24 * H, NOW, { now: NOW - 4.5 * H })).rows).toEqual([]);
  });
});

describe('history windows', () => {
  it('serves CoinMarketCap history from the time it was read', async () => {
    const e = db();
    e.d.exec('CREATE TABLE cmc_snapshots (dataset TEXT, fetched_ts INTEGER, observed_ts INTEGER, payload_json TEXT)');
    const add = (...a) => e.d.prepare('INSERT INTO cmc_snapshots VALUES (?,?,?,?)').run(...a);
    add('global_latest', NOW - 5 * H, NOW - 5.1 * H, '{"total_market_cap":1.7e12}'); add('fear_greed', NOW - 5 * H, null, '{"value":1}'); add('global_latest', NOW - 4 * H, null, '{"total_market_cap":1.8e12}');
    const { rows } = await rawHistory(e, 'coinmarketcap', NOW - 24 * H, NOW, { now: NOW - 4.5 * H });
    expect(rows).toEqual([{ t: NOW - 5 * H, observed_at: NOW - 5.1 * H, values: { total_market_cap: 1.7e12 } }]);
    expect((await rawHistory(e, 'coinmarketcap', NOW - 24 * H, NOW, { now: NOW })).rows).toHaveLength(2);
  });
  it('serves snapshots on the 6-hour grid and walks long ranges in windows', async () => {
    const e = db(); for (let i = 0; i < 24; i++) { const at = Date.UTC(2026, 11, 23, i, 2), t = rawTap(at); t.tap('onchain', { difficultyChange: i }); await storeRaw(e, t.rows, at); }
    expect((await rawHistory(e, 'onchain', NOW - 40 * H, NOW, { now: NOW })).rows.map((r) => r.values.difficultyChange)).toEqual([0, 6, 12, 18]);
    const asked = []; let from = NOW - 180 * 24 * H, n = 0;
    while (from && n++ < 20) from = (await rawHistory({}, 'btc', from, NOW, { now: NOW, fetchImpl: async (u, i) => { asked.push(JSON.parse(i.body).req); return json([]); } })).next;
    expect(asked.length).toBe(3); expect(asked.at(-1).endTime).toBe(NOW); expect(asked[1].startTime).toBe(asked[0].endTime + 1);
  });
});

describe('route', () => {
  afterEach(() => vi.unstubAllGlobals());
  const token = 't'.repeat(40);
  const call = (path, worker = 'pulseworker-v1', auth = token) => handleCryptoPredictContextApi(new Request('https://w.test' + path, { headers: { Authorization: 'Bearer ' + auth } }),
    { ...db(), CPX_READ_TOKEN_V1: token, CPX_READ_TOKEN_V2: token, CPX_RATE_LIMITER: { limit: async () => ({ success: true }) } }, worker, NOW);
  it('needs the token, serves all sources, refuses bad input', async () => {
    expect((await call('/v1/context/raw', 'pulseworker-v1', 'bad')).status).toBe(401);
    const r = await (await call('/v1/context/raw')).json();
    expect(r.sources.length).toBe(Object.keys(RAW_SOURCES).length);
    expect((await call('/v1/context/raw/riskregime/history?from=1')).status).toBe(404);
    expect((await call('/v1/context/raw/toString/history?from=1')).status).toBe(404);
    expect((await call('/v1/context/raw/foufi/history')).status).toBe(400);
    expect((await call('/v1/context/raw', 'pulseworker-v2')).status).toBe(403);
    vi.stubGlobal('fetch', async () => json({}, 429));
    expect((await call(`/v1/context/raw/btc/history?from=${NOW}`)).status).toBe(429);
  });
});

describe('FRED: three planned reads a day, the stored value in between', () => {
  const IDS = ['yield10y', 'nasdaq', 'sp500'], at = (d, h, m = 0) => Date.UTC(2026, 11, d, h, m);
  const refused = () => json('', 520);
  // One hourly run against a real in-memory table: collect, then store, as the Worker does.
  async function hour(env, now, fred) {
    const calls = [], waits = [], t = rawTap(now);
    const fetchImpl = net({ stlouisfed: (url, init) => { calls.push(init); return fred ? fred(url, init) : net()(url, init); } });
    const out = await collect({ DB: env.DB, FRED_API_KEY: 'k' }, { now, fetchImpl, sleep: async (ms) => { waits.push(ms); }, raw: { tap: t.tap, capture: CAPTURE } });
    await storeRaw(env, t.rows, now);
    return { calls, waits, by: Object.fromEntries(out.observations.map((o) => [o.source_id, o])) };
  }

  it('a read is due at 06, 17 and 23 UTC, and stays due until it succeeds', () => {
    expect(fredReadDue(at(23, 23, 1), at(24, 5, 59))).toBe(false);
    expect(fredReadDue(at(23, 23, 1), at(24, 6))).toBe(true);
    expect(fredReadDue(at(24, 6), at(24, 16, 59))).toBe(false);
    expect(fredReadDue(at(24, 6), at(24, 17))).toBe(true);
    expect(fredReadDue(at(24, 6), at(24, 19))).toBe(true);
    expect(fredReadDue(at(24, 17), at(25, 0, 30))).toBe(true);
    expect(fredReadDue(undefined, at(24, 12))).toBe(true);
  });
  it('reads once at the start when nothing is stored, then exactly three times in every 24 hours', async () => {
    const env = db(), hours = [];
    for (let i = 0; i < 72; i++) { const r = await hour(env, at(23, 12) + i * H); if (r.calls.length) hours.push([(12 + i) % 24, r.calls.length]); for (const id of IDS) expect(r.by[id].status).toBe('ok'); }
    const day = [[17, 3], [23, 3], [6, 3]];                // [hour UTC, requests: one per series]
    expect(hours).toEqual([[12, 3], ...day, ...day, ...day]);
  });
  it('no start read when a value is already stored, as after the hourly version', async () => {
    const env = db(); await hour(env, at(24, 10));
    const hours = [];
    for (let i = 1; i <= 24; i++) if ((await hour(env, at(24, 10) + i * H)).calls.length) hours.push((10 + i) % 24);
    expect(hours).toEqual([17, 23, 6]);
  });
  it('a stored value gives the same score and the same observation date as a read', async () => {
    const env = db(), a = await hour(env, at(24, 7)), b = await hour(env, at(24, 8));
    expect(b.calls).toHaveLength(0);
    for (const id of IDS) expect(b.by[id]).toMatchObject({ status: 'ok', score: a.by[id].score, observed_at: a.by[id].observed_at, attempts: 0, error: null });
  });
  it('a refused read keeps the stored value, says so, and is tried again the next hour', async () => {
    const env = db(), a = await hour(env, at(24, 7)), b = await hour(env, at(24, 17), refused);
    expect(b.calls).toHaveLength(9);                       // 3 series, 3 tries each
    expect(b.waits.filter((w) => w === 5000)).toHaveLength(3); expect(b.waits.filter((w) => w === 20000)).toHaveLength(3);
    for (const id of IDS) expect(b.by[id]).toMatchObject({ status: 'ok', score: a.by[id].score, attempts: 3, error: 'read failed (HTTP 520), last stored value used' });
    expect(env.d.prepare("SELECT count(*) n FROM cpx_raw_snapshots WHERE source_id = 'sp500'").get().n).toBe(1);
    expect((await hour(env, at(24, 18))).calls).toHaveLength(3);
    expect((await hour(env, at(24, 19))).calls).toHaveLength(0);
  });
  it('a refused read with nothing stored is still an error, never a score', async () => {
    const r = await hour(db(), at(24, 9), refused);
    for (const id of IDS) expect(r.by[id]).toMatchObject({ status: 'error', score: null, error: 'HTTP 520' });
  });
  it('a stored value older than five days is stale, not scored', async () => {
    const env = db(); await hour(env, at(24, 7));
    const r = await hour(env, at(28, 7), refused);
    for (const id of IDS) expect(r.by[id]).toMatchObject({ status: 'stale', score: null });
  });
  it('every FRED request names the program, without personal data', async () => {
    const r = await hour(db(), at(24, 9));
    for (const c of r.calls) expect(c.headers).toEqual({ 'User-Agent': 'PulseWorker/1.0 (economic data reader)', Accept: 'application/json' });
    let seen; await rawHistory({ FRED_API_KEY: 'k' }, 'sp500', NOW - 9 * 24 * H, NOW, { now: NOW, fetchImpl: async (u, i) => { seen = i.headers; return json({ observations: [] }); } });
    expect(seen).toEqual(FRED_HEADERS);
    expect(slice('const fredUrl =', 'if (!res.ok)')).toContain('headers: FRED_HEADERS');
  });
  it('the monitor stays OK between planned reads and turns STALE when reads keep failing', async () => {
    const env = db(); await hour(env, at(23, 6));
    const status = async (now) => (await latestRaw(env, now)).find((x) => x.id === 'nasdaq');
    expect((await status(at(23, 17))).status).toBe('ok');
    expect(await status(at(23, 21))).toMatchObject({ status: 'stale', reason: 'Last reads failed' });
  });
});
