// Server-side V1 sentiment collection (scomp-v1): mocked network, in-memory SQLite (migration 0002 in isolation),
// and contract tests against the browser scorers in CryptoPulse/index.html when that checkout is present.
import { describe, it, expect } from 'vitest';
import { readFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { extractFunctions } from './helpers/extract.js';
import { FRED_HEADERS, fredReadDue, lastFredReads } from '../cpx-raw.js';

const { DatabaseSync } = createRequire(import.meta.url)('node:sqlite');
const SRC = readFileSync(new URL('../worker.js', import.meta.url), 'utf8');
const MIG = readFileSync(new URL('../db/migrations/0002_server_composite.sql', import.meta.url), 'utf8');
const RB = readFileSync(new URL('../db/rollback/0002_server_composite.sql', import.meta.url), 'utf8');
const between = (a, b) => SRC.slice(SRC.indexOf(a), SRC.indexOf(b, SRC.indexOf(a)));
const constLine = (name) => { const i = SRC.indexOf(`const ${name} =`); return SRC.slice(i, SRC.indexOf(';\n', i) + 1); };
const objConst = (name) => { const i = SRC.indexOf(`const ${name} = {`); return SRC.slice(i, SRC.indexOf('\n};', i) + 3); };

function load(overrides = {}) {
  const stubs = { FRED_HEADERS, fredReadDue, lastFredReads, ...overrides };
  const body = [
    constLine('V1_COMPOSITE_FORMULA'), objConst('SENTIMENT_DEFAULT_WEIGHTS'), constLine('SENTIMENT_DEFAULT_WEIGHTS_VERSION'),
    extractFunctions('parseRssTitles', 'stripHtml', 'recomputeComposite'),
    between('// ═══ Server-side V1 sentiment collection', 'export default {'),
    'return { collectServerSources, buildServerComposite, runServerComposite, getServerCompositeStatus, getServerCompositeReadings, evaluateCollectionAcceptance, getServerCompositeAcceptance, SCOMP_ACCEPTANCE, scompScoreHeadline, scompScoreHeadlineBatch, scompScorers, scompFetch, scompParseFredObservations, SCOMP_SENT_LEXICON, SCOMP_SOURCE_REGISTRY, SENTIMENT_DEFAULT_WEIGHTS };',
  ].join('\n\n');
  const names = Object.keys(stubs);
  return new Function(...names, body)(...names.map((n) => stubs[n]));
}

const NOW = Date.UTC(2026, 10, 1, 12, 5);
const H = 3600000;
const HL = [{ universe: [{ name: 'BTC' }, { name: 'ETH' }, { name: 'HYPE' }, { name: 'SOL' }, { name: 'LINK' }] },
  [{ funding: '0.0000300', markPx: '101', prevDayPx: '100' }, { funding: '0.0000100' }, { funding: '0.0000500' }, { funding: '-0.0000100' }, { funding: '0.0000125' }]];
const XYZ = [{ universe: [{ name: 'xyz:BRENTOIL' }, { name: 'xyz:EUR' }, { name: 'xyz:GOLD' }] },
  [{ markPx: '82', prevDayPx: '80' }, { markPx: '1.09', prevDayPx: '1.1' }, { markPx: '2050', prevDayPx: '2000' }]];
const rss = (titles) => `<rss><channel>${titles.map((t) => `<item><title><![CDATA[${t}]]></title><description>d</description></item>`).join('')}</channel></rss>`;
const NEWS = {
  'cointelegraph.com': ['Bitcoin rally extends as ETF inflows surge', 'Exchange hacked, funds drained'],
  'investing.com': ['Fed signals rate cut as inflation eases', 'Recession fears grow'],
  'bbci.co.uk': ['Ceasefire agreed after weeks of conflict', 'Trade war escalation feared'],
  'coindesk.com': ['SEC approves new crypto rules'], 'theblock.co': ['Regulator launches crackdown on fraud'],
};
// Yahoo chart fixture: daily closes ending at a deterministic price per symbol; regularMarketTime 2 h before NOW.
const YPX = { NVDA: [100, 102], AVGO: [50, 49], AAPL: [200, 201], MSFT: [300, 297], GOOGL: [150, 153], AMZN: [180, 180], META: [400, 404], TSLA: [250, 245], SPCX: [20, 22], STRC: [98, 97.5] };
const yahoo = (sym) => ({ chart: { result: [{ meta: { regularMarketPrice: YPX[sym][1], regularMarketTime: Math.floor((NOW - 2 * 3600000) / 1000) },
  timestamp: [1, 2, 3], indicators: { quote: [{ close: [YPX[sym][0] - 1, YPX[sym][0], YPX[sym][1]] }] } }] } });
const json = (b, status = 200) => ({ ok: status < 400, status, json: async () => b, text: async () => (typeof b === 'string' ? b : JSON.stringify(b)) });
function net(over = {}) {
  const calls = [];
  const f = async (url, init = {}) => {
    calls.push(url);
    if (over[url]) return over[url](url, init);
    if (url.includes('hyperliquid')) return json(JSON.parse(init.body).dex === 'xyz' ? XYZ : HL);
    if (url.includes('alternative.me')) return json({ data: [{ value: '63', timestamp: String(Math.floor((NOW - 3 * H) / 1000)) }] });
    if (url.includes('coingecko')) return json({ data: { market_cap_change_percentage_24h_usd: -2.4, updated_at: Math.floor((NOW - 600000) / 1000) } });
    if (url.includes('mempool')) return json({ difficultyChange: 3.1 });
    if (url.includes('stlouisfed')) return json({ observations: [{ date: '2026-10-30', value: '4.10' }, { date: '2026-10-29', value: '4.20' }] });
    if (url.includes('sosovalue')) return json({ data: { list: [{ title: 'Bitcoin ETF inflows record high' }] } });
    if (url.includes('finance.yahoo.com')) return json(yahoo(url.match(/chart\/([A-Z]+)/)[1]));
    const host = Object.keys(NEWS).find((h) => url.includes(h));
    if (host) return json(rss(NEWS[host]));
    return json({}, 404);
  };
  f.calls = calls;
  return f;
}
function fakeEnv(db, extra = {}) {
  const run = (sql, a) => { const r = db.prepare(sql).run(...a); return { meta: { changes: Number(r.changes) } }; };
  const stmt = (sql, a = []) => ({ bind: (...b) => stmt(sql, b), run: async () => run(sql, a), all: async () => ({ results: db.prepare(sql).all(...a) }), first: async () => db.prepare(sql).get(...a) ?? null });
  return { DB: { prepare: (s) => stmt(s), batch: async (ss) => { db.exec('BEGIN'); try { const o = []; for (const s of ss) o.push(await s.run()); db.exec('COMMIT'); return o; } catch (e) { db.exec('ROLLBACK'); throw e; } } }, ...extra };
}
function freshDb() {
  const db = new DatabaseSync(':memory:');
  db.exec('CREATE TABLE foufi_digest (published_ts INTEGER, transcript_status TEXT, summary_json TEXT)');
  db.prepare('INSERT INTO foufi_digest VALUES (?, ?, ?)').run(NOW - 5 * H, 'ok', JSON.stringify({ coins: { BTC: { score: 1 } } }));
  db.exec(MIG);
  return db;
}
const stubs = {
  getHlOiReading: async () => ({ status: 'OK', score: 57, latest_ts: NOW - 20 * 60000 }),
  getRiskRegimeReading: async () => ({ status: 'INSUFFICIENT_DATA', reason: 'cross-asset history too short' }),
};
const noSleep = async () => {};

describe('scomp-v1 collection', () => {
  it('collects every reachable public source with its observation time; secret-gated and unported sources are recorded as unavailable', async () => {
    const S = load(stubs);
    const db = freshDb();
    const c = await S.collectServerSources(fakeEnv(db), { now: NOW, fetchImpl: net(), sleep: noSleep });
    const by = Object.fromEntries(c.observations.map((o) => [o.source_id, o]));
    expect(c.slotTs).toBe(Date.UTC(2026, 10, 1, 12));
    for (const id of ['fng', 'funding', 'longshort', 'hypefunding', 'oil', 'usd', 'gold', 'global', 'onchain', 'cryptonews', 'macrogeo', 'geopolitics', 'regulatory', 'hloi', 'foufi', 'ninemag', 'strc']) {
      expect(by[id].status, id).toBe('ok');
      expect(by[id].score).toBeGreaterThanOrEqual(0);
    }
    expect(by.fng).toMatchObject({ score: 63, observed_at: NOW - 3 * H });           // publisher time, not fetch time
    expect(by.foufi).toMatchObject({ score: 75, observed_at: NOW - 5 * H });
    expect(by.riskregime).toMatchObject({ status: 'error', score: null });
    expect(by.riskregime.error).toMatch(/INSUFFICIENT_DATA/);
    for (const id of ['yield10y', 'nasdaq', 'sp500', 'sosovalue']) expect(by[id]).toMatchObject({ status: 'unavailable', score: null });
    expect(by.etfflows.error).toMatch(/not collected server-side/);
    expect(by.ninemag).toMatchObject({ status: 'ok', observed_at: NOW - 2 * 3600000 });
    expect(by.strc).toMatchObject({ status: 'ok', score: 46, observed_at: NOW - 2 * 3600000 });   // 97.5: 50 - 2.5*1.7 = 45.75 -> 46
    expect(c.observations).toHaveLength(Object.keys(S.SCOMP_SOURCE_REGISTRY).length);
  });

  it('uses FRED and SoSoValue only when their secrets are configured, with FRED observation dates', async () => {
    const S = load(stubs);
    const c = await S.collectServerSources(fakeEnv(freshDb(), { FRED_API_KEY: 'k', SOSO_API_KEY: 'k' }), { now: NOW, fetchImpl: net(), sleep: noSleep });
    const by = Object.fromEntries(c.observations.map((o) => [o.source_id, o]));
    expect(by.yield10y).toMatchObject({ status: 'ok', observed_at: Date.UTC(2026, 9, 30) });
    expect(by.sosovalue.status).toBe('ok');
  });

  it('times out, retries once, and records the failure instead of a neutral score', async () => {
    const S = load(stubs);
    const hang = (url, init) => new Promise((_, rej) => init.signal.addEventListener('abort', () => rej(Object.assign(new Error('aborted'), { name: 'AbortError' }))));
    const f = net({ 'https://mempool.space/api/v1/difficulty-adjustment': hang });
    const r = await S.scompFetch('https://mempool.space/api/v1/difficulty-adjustment', {}, { timeoutMs: 20, fetchImpl: f, sleep: noSleep }).catch((e) => e);
    expect(r.message).toBe('timeout after 20 ms');
    expect(r.attempts).toBe(2);
  });

  it('retries a 429 once and succeeds; a 404 is not retried', async () => {
    const S = load(stubs);
    let n = 0;
    const f = net({ 'https://api.alternative.me/fng/?limit=1': () => (++n === 1 ? json({}, 429) : json({ data: [{ value: '40', timestamp: String(Math.floor(NOW / 1000)) }] })) });
    const ok = await S.scompFetch('https://api.alternative.me/fng/?limit=1', {}, { fetchImpl: f, sleep: noSleep });
    expect(ok.attempts).toBe(2);
    const g = net({ 'https://x/y': () => json({}, 404) });
    const e = await S.scompFetch('https://x/y', {}, { fetchImpl: g, sleep: noSleep }).catch((x) => x);
    expect([e.message, e.attempts]).toEqual(['HTTP 404', 1]);
  });

  it('marks a stale publisher timestamp as stale, never as a valid reading', async () => {
    const S = load(stubs);
    const f = net({ 'https://api.alternative.me/fng/?limit=1': () => json({ data: [{ value: '80', timestamp: String(Math.floor((NOW - 50 * H) / 1000)) }] }) });
    const c = await S.collectServerSources(fakeEnv(freshDb()), { now: NOW, fetchImpl: f, sleep: noSleep });
    expect(c.observations.find((o) => o.source_id === 'fng')).toMatchObject({ status: 'stale', score: null, observed_at: NOW - 50 * H });
  });

  it('a source failing outright is recorded as error with its reason', async () => {
    const S = load(stubs);
    const f = net({ 'https://mempool.space/api/v1/difficulty-adjustment': () => json({ foo: 1 }) });
    const c = await S.collectServerSources(fakeEnv(freshDb()), { now: NOW, fetchImpl: f, sleep: noSleep });
    expect(c.observations.find((o) => o.source_id === 'onchain')).toMatchObject({ status: 'error', score: null, error: 'mempool.space: no difficultyChange' });
  });

  it('sends a User-Agent to CoinGecko global (the keyless tier answers 403 without one)', async () => {
    const S = load(stubs);
    let init = null;
    const f = net({ 'https://api.coingecko.com/api/v3/global': (u, i) => { init = i; return json({ data: { market_cap_change_percentage_24h_usd: -2.4, updated_at: Math.floor((NOW - 600000) / 1000) } }); } });
    const c = await S.collectServerSources(fakeEnv(freshDb()), { now: NOW, fetchImpl: f, sleep: noSleep });
    expect(init.headers['User-Agent']).toMatch(/^Mozilla\/5\.0 /);
    expect(init.headers.accept).toBe('application/json');
    expect(c.observations.find((o) => o.source_id === 'global')).toMatchObject({ status: 'ok', attempts: 1 });
  });

  it('uses the optional CoinGecko Demo key without exposing it and does not retry rate limits', async () => {
    const S = load(stubs);
    const secret = 'test-demo-key-never-log';
    let init = null, calls = 0;
    const f = net({ 'https://api.coingecko.com/api/v3/global': (u, i) => {
      init = i; calls++;
      return json({ status: { error_code: 429, error_message: 'rate limit' } }, 429);
    } });
    const c = await S.collectServerSources(fakeEnv(freshDb(), { COINGECKO_DEMO_API_KEY: secret }), { now: NOW, fetchImpl: f, sleep: noSleep });
    const observation = c.observations.find((o) => o.source_id === 'global');
    expect(init.headers['x-cg-demo-api-key']).toBe(secret);
    expect(calls).toBe(1);
    expect(observation).toMatchObject({ status: 'error', score: null, error: 'HTTP 429', attempts: 1 });
    expect(JSON.stringify(observation)).not.toContain(secret);
  });

  it('rejects a successful CoinGecko response with a missing global metric', async () => {
    const S = load(stubs);
    const f = net({ 'https://api.coingecko.com/api/v3/global': () => json({ data: { updated_at: Math.floor(NOW / 1000) } }) });
    const c = await S.collectServerSources(fakeEnv(freshDb()), { now: NOW, fetchImpl: f, sleep: noSleep });
    expect(c.observations.find((o) => o.source_id === 'global')).toMatchObject({
      status: 'error', score: null, error: 'CoinGecko global: invalid response schema (market_cap_change_percentage_24h_usd missing)',
    });
  });

  it('a 403 from CoinGecko global is recorded as an error, not retried, never scored', async () => {
    const S = load(stubs);
    const f = net({ 'https://api.coingecko.com/api/v3/global': () => json({ status: { error_code: 403 } }, 403) });
    const c = await S.collectServerSources(fakeEnv(freshDb()), { now: NOW, fetchImpl: f, sleep: noSleep });
    expect(c.observations.find((o) => o.source_id === 'global')).toMatchObject({ status: 'error', score: null, error: 'HTTP 403', attempts: 1 });
  });
});

describe('scomp-v1 Yahoo-based sources', () => {
  it('9 Magnificent scores the symbols that answered and records why when none did', async () => {
    const S = load(stubs);
    const some = net({ 'https://query1.finance.yahoo.com/v8/finance/chart/NVDA?interval=1d&range=3mo': () => json({}, 404),
      'https://query1.finance.yahoo.com/v8/finance/chart/TSLA?interval=1d&range=3mo': () => json({}, 404) });
    const a = await S.collectServerSources(fakeEnv(freshDb()), { now: NOW, fetchImpl: some, sleep: noSleep });
    expect(a.observations.find((o) => o.source_id === 'ninemag').status).toBe('ok');
    const none = net(Object.fromEntries(['NVDA', 'AVGO', 'AAPL', 'MSFT', 'GOOGL', 'AMZN', 'META', 'TSLA', 'SPCX'].map((x) => [`https://query1.finance.yahoo.com/v8/finance/chart/${x}?interval=1d&range=3mo`, () => json({}, 404)])));
    const b = await S.collectServerSources(fakeEnv(freshDb()), { now: NOW, fetchImpl: none, sleep: noSleep });
    expect(b.observations.find((o) => o.source_id === 'ninemag')).toMatchObject({ status: 'error', score: null });
    expect(b.observations.find((o) => o.source_id === 'ninemag').error).toMatch(/no usable 9 Magnificent quote/);
  });
  it('a quote without a publisher timestamp keeps observed_at null (never a fabricated time)', async () => {
    const S = load(stubs);
    const f = net({ 'https://query1.finance.yahoo.com/v8/finance/chart/STRC?interval=1d&range=3mo': () => json({ chart: { result: [{ meta: { regularMarketPrice: 99 }, timestamp: [], indicators: { quote: [{ close: [] }] } }] } }) });
    const c = await S.collectServerSources(fakeEnv(freshDb()), { now: NOW, fetchImpl: f, sleep: noSleep });
    expect(c.observations.find((o) => o.source_id === 'strc')).toMatchObject({ status: 'ok', observed_at: null });
  });
});

describe('scomp-v1 composite and persistence', () => {
  it('renormalises over answering sources, lists every missing one, and flags readings below the 50% floor', async () => {
    const S = load(stubs);
    const c = await S.collectServerSources(fakeEnv(freshDb()), { now: NOW, fetchImpl: net(), sleep: noSleep });
    const comp = S.buildServerComposite(c, S.SENTIMENT_DEFAULT_WEIGHTS, NOW);
    const ok = c.observations.filter((o) => o.status === 'ok');
    const w = S.SENTIMENT_DEFAULT_WEIGHTS;
    const exact = ok.reduce((a, o) => a + o.score * w[o.source_id][0] * w[o.source_id][1], 0) / ok.reduce((a, o) => a + w[o.source_id][0] * w[o.source_id][1], 0);
    expect(comp.composite_exact).toBeCloseTo(exact, 9);
    expect(comp.provenance.missing.map((m) => m.id).sort()).toEqual(['etfflows', 'nasdaq', 'riskregime', 'sosovalue', 'sp500', 'yield10y']);
    expect(comp.completeness).toBeCloseTo(ok.reduce((a, o) => a + w[o.source_id][0], 0) / Object.values(w).reduce((a, x) => a + x[0], 0), 9);
    expect(comp.below_floor).toBe(0);
    const few = { slotTs: c.slotTs, observations: c.observations.map((o) => (['fng', 'onchain'].includes(o.source_id) ? o : { ...o, status: 'error', score: null })) };
    expect(S.buildServerComposite(few, w, NOW).below_floor).toBe(1);
  });

  it('writes one row per source and one reading per hour slot; a re-run of the slot writes nothing', async () => {
    const S = load(stubs);
    const db = freshDb();
    const env = fakeEnv(db);
    const a = await S.runServerComposite(env, { now: NOW, fetchImpl: net(), sleep: noSleep });
    const b = await S.runServerComposite(env, { now: NOW + 10 * 60000, fetchImpl: net(), sleep: noSleep });
    expect([a.duplicate, b.duplicate]).toEqual([false, true]);
    expect(db.prepare('SELECT COUNT(*) n FROM server_composite_readings').get().n).toBe(1);
    expect(db.prepare('SELECT COUNT(*) n FROM server_source_observations').get().n).toBe(Object.keys(S.SCOMP_SOURCE_REGISTRY).length);
    expect(db.prepare("SELECT COUNT(*) n FROM server_source_observations WHERE status != 'ok' AND score IS NOT NULL").get().n).toBe(0);
    const st = await S.getServerCompositeStatus(env, NOW + 2 * H, 24);
    expect(st.ok).toBe(true);
    expect(st.readings.n).toBe(1);
    expect(st.sources.find((s) => s.id === 'fng').n_ok).toBe(1);
  });

  it('readings: one row per hour slot, oldest first, composite and completeness only, history untouched', async () => {
    const S = load(stubs);
    const db = freshDb();
    db.exec('CREATE TABLE history (id INTEGER PRIMARY KEY, ts INTEGER, score INTEGER)');
    const env = fakeEnv(db, { SERVER_COMPOSITE: '1' });
    await S.runServerComposite(env, { now: NOW - 2 * H, fetchImpl: net(), sleep: noSleep });
    await S.runServerComposite(env, { now: NOW, fetchImpl: net(), sleep: noSleep });
    const r = await S.getServerCompositeReadings(env, NOW + 10 * 60000, 24);
    expect(r).toMatchObject({ ok: true, enabled: true, version: 'scomp-v1', hours: 24, completeness_floor: 0.5 });
    expect(r.readings.map((x) => x.ts)).toEqual([Math.floor((NOW - 2 * H) / H) * H, Math.floor(NOW / H) * H]);
    expect(Object.keys(r.readings[0]).sort()).toEqual(['below_floor', 'completeness', 'n_missing', 'n_ok', 'score', 'ts']);
    expect(typeof r.readings[0].score).toBe('number');
    expect((await S.getServerCompositeReadings(env, NOW + 10 * 60000, 1)).readings).toHaveLength(1);
    expect((await S.getServerCompositeReadings(env, NOW, 99999)).hours).toBe(24 * 90);
    expect(db.prepare('SELECT COUNT(*) n FROM history').get().n).toBe(0);
    const missing = await S.getServerCompositeReadings(fakeEnv(new DatabaseSync(':memory:')), NOW, 24);
    expect(missing).toMatchObject({ ok: false, readings: [] });
    expect(missing.error).toMatch(/apply db\/migrations\/0002/);
  });

  it('the readings route is GET only and read-only', () => {
    const i = SRC.indexOf("url.pathname === '/server-composite/readings'");
    expect(i).toBeGreaterThan(0);
    const block = SRC.slice(i, SRC.indexOf('\n    }', i));
    expect(block).toMatch(/request.method === 'GET'/);
    expect(block).not.toMatch(/INSERT|UPDATE|DELETE/);
  });

  it('status reports missing tables instead of failing', async () => {
    const S = load(stubs);
    const db = new DatabaseSync(':memory:');
    const st = await S.getServerCompositeStatus(fakeEnv(db), NOW, 24);
    expect(st).toMatchObject({ ok: false, enabled: false });
    expect(st.error).toMatch(/apply db\/migrations\/0002/);
  });
});

describe('migration 0002 in isolation', () => {
  it('is append-only, rejects a score on a failed source, and rolls back cleanly', () => {
    const db = freshDb();
    db.exec(MIG);   // idempotent
    db.prepare("INSERT INTO server_source_observations (slot_ts, source_id, status, score, fetched_at, collector_version) VALUES (1, 'fng', 'ok', 50, 1, 'v')").run();
    expect(() => db.exec("UPDATE server_source_observations SET score = 1")).toThrow(/append-only/);
    expect(() => db.exec('DELETE FROM server_source_observations')).toThrow(/append-only/);
    expect(() => db.prepare("INSERT INTO server_source_observations (slot_ts, source_id, status, score, fetched_at, collector_version) VALUES (1, 'oil', 'error', 50, 1, 'v')").run()).toThrow(/CHECK/);
    expect(() => db.prepare("INSERT INTO server_source_observations (slot_ts, source_id, status, score, fetched_at, collector_version) VALUES (1, 'oil', 'ok', NULL, 1, 'v')").run()).toThrow(/CHECK/);
    db.exec(RB); db.exec(RB);
    expect(db.prepare("SELECT COUNT(*) n FROM sqlite_master WHERE name LIKE 'server_%'").get().n).toBe(0);
    expect(db.prepare('SELECT COUNT(*) n FROM foufi_digest').get().n).toBe(1);
  });
});

describe('the collector is inert unless configured', () => {
  it('the hourly cron stores the composite only when SERVER_COMPOSITE is "1", and nothing writes to history', () => {
    // When it is off, only the raw capture runs (collectServerSources writes nothing itself).
    expect(SRC).toContain("(env.SERVER_COMPOSITE === '1' ? runServerComposite(env, { now: rawNow, raw }) : collectServerSources(env, { now: rawNow, raw }))");
    expect(SRC.split('runServerComposite(env').length - 1).toBe(2);   // the definition and this one call
    const block = between('// ═══ Server-side V1 sentiment collection', 'export default {');
    expect(block).not.toMatch(/INSERT[^`]*INTO history\b/);
  });
});

describe('parity with the browser scorers (CryptoPulse/index.html, when the checkout is present)', () => {
  let html; try { html = readFileSync(new URL('../../CryptoPulse/index.html', import.meta.url), 'utf8'); } catch { html = null; }
  const grab = (name) => { const i = html.indexOf(`function ${name}(`); let d = 0, j = html.indexOf('{', i);
    for (; j < html.length; j++) { if (html[j] === '{') d++; else if (html[j] === '}' && --d === 0) break; } return html.slice(i - (html.slice(i - 6, i) === 'async ' ? 6 : 0), j + 1); };
  const lex = () => { const i = html.indexOf('const SENT_LEXICON='); return new Function(html.slice(i, html.indexOf('};', i) + 2) + '; return SENT_LEXICON;')(); };

  it('the lexicon is identical', () => {
    if (!html) return;
    expect(load(stubs).SCOMP_SENT_LEXICON).toEqual(lex());
  });

  it('headline scoring matches the browser on a fuzzed corpus (including hyphens, phrases and look-alike words)', () => {
    if (!html) return;
    const i = html.indexOf('const SENT_LEXICON=');
    const B = new Function(`${html.slice(i, html.indexOf('};', i) + 2)}\n${grab('to0_100')}\n${grab('satur')}\n${grab('scoreHeadline')}\n${grab('scoreHeadlineBatch')}\nreturn { scoreHeadline, scoreHeadlineBatch };`)();
    const S = load(stubs);
    const words = [...Object.keys(lex()), 'warsh', 'warfare', 'de', 'escalation', 'rate', 'cutting', "war's", 'sell', 'off', 'high-yield', 'U.S.', 'café', '2026', 'bitcoin', 'rate-cut', 'trade-war', 'peace', 'treaty', 'cut,', '(ban)'];
    let seed = 11;
    const rnd = (n) => { seed = (seed * 16807) % 2147483647; return seed % n; };
    for (let k = 0; k < 600; k++) {
      const t = Array.from({ length: 2 + rnd(9) }, () => words[rnd(words.length)]).join(rnd(5) ? ' ' : '-');
      const title = rnd(2) ? t.toUpperCase() : t;
      expect(S.scompScoreHeadline(title), title).toEqual(B.scoreHeadline(title));
    }
    const batch = ['Bitcoin rally extends as ETF inflows surge', 'Exchange hacked, funds drained', 'Neutral headline'];
    expect(S.scompScoreHeadlineBatch(batch)).toBe(B.scoreHeadlineBatch(batch.map((title) => ({ title }))).score);
  });

  it('9 Magnificent and STRC scorers give the browser results (computeNineMagScore, strcHealthScore)', () => {
    if (!html) return;
    const consts = ["const NINE_MAG_ORDER=['NVDA','AVGO','AAPL','MSFT','GOOGL','AMZN','META','TSLA','SPCX'];",
      "const NINE_MAG_SPCX_IPO_TS=Date.parse('2026-06-12T00:00:00Z');", 'const NINE_MAG_SPCX_MATURITY_DAYS=180;', 'const NINE_MAG_SPCX_WEIGHT_FLOOR=0.25;'];
    for (const c of consts) expect(html, c).toContain(c);   // the constants the port copies are still the browser's
    const S = load(stubs).scompScorers;
    for (const at of [Date.UTC(2026, 6, 1), Date.UTC(2026, 10, 1), Date.UTC(2027, 3, 1)]) {
      const B = new Function('Date', `${consts.join('')}\n${grab('to0_100')}\n${grab('satur')}\n${grab('spcxMaturityFactor')}\n${grab('computeNineMagScore')}\n${grab('strcHealthScore')}
        return { computeNineMagScore, strcHealthScore, to0_100, satur };`)(Object.assign(function () {}, { now: () => at, parse: Date.parse }));
      for (const caps of [false, true]) {
        const quotes = Object.fromEntries(Object.entries(YPX).filter(([k]) => k !== 'STRC').map(([k, [p0, p1]], i) => [k, { price: p1, prevClose: p0, marketCap: caps ? (i + 1) * 1e11 : null }]));
        quotes.MSFT = { error: 'HTTP 404' };
        expect(S.ninemag(quotes, at)).toBe(B.to0_100(B.satur(B.computeNineMagScore(quotes).avgPct, 2.5)));
      }
      for (const px of [60, 85.3, 97.5, 99.99, 100, 100.4, 103, 120]) expect(S.strc(px)).toBe(B.strcHealthScore(px));
    }
  });

  it('market scorers give the browser src* results on the same inputs', async () => {
    if (!html) return;
    const consts = 'const HL_ASSETS=["BTC","ETH","HYPE","SOL","LINK"];const HL_FUNDING_FLOOR_HOURLY=0.0000125;';
    const assets = {}; HL[0].universe.forEach((u, i) => { assets[u.name] = HL[1][i]; });
    const xyz = {}; XYZ[0].universe.forEach((u, i) => { xyz[u.name] = XYZ[1][i]; });
    const B = new Function('fetchHyperliquidAssets', 'fetchHyperliquidXyzAssets', 'fetch', 'window', 'renderGlobalMcapTile', 'cgFetch', 'CG',
      `${consts}\n${grab('to0_100')}\n${grab('satur')}\n${['srcFundingRate', 'srcLongShort', 'srcHypeFundingForComposite', 'srcOilFromHyperliquid', 'srcUsdFromHyperliquid', 'srcGoldFromHyperliquid', 'srcOnChain', 'srcGlobalMcap'].map(grab).join('\n')}
       return { srcFundingRate, srcLongShort, srcHypeFundingForComposite, srcOilFromHyperliquid, srcUsdFromHyperliquid, srcGoldFromHyperliquid, srcOnChain, srcGlobalMcap };`)(
      async () => assets, async () => xyz, async () => json({ difficultyChange: 3.1 }), {}, undefined,
      async () => json({ data: { market_cap_change_percentage_24h_usd: -2.4, total_market_cap: { usd: 1 } } }), 'cg');
    const S = load(stubs).scompScorers;
    expect(S.funding(assets)).toBe((await B.srcFundingRate()).score);
    expect(S.longshort(assets)).toBe((await B.srcLongShort()).score);
    expect(S.hypefunding(assets)).toBe((await B.srcHypeFundingForComposite()).score);
    expect(S.oil(xyz)).toBe((await B.srcOilFromHyperliquid()).score);
    expect(S.usd(xyz)).toBe((await B.srcUsdFromHyperliquid()).score);
    for (const ctx of [{}, { btcChg: -1, equitiesScore: 30 }, { btcChg: -1, equitiesScore: 70 }]) expect(S.gold(xyz, ctx)).toBe((await B.srcGoldFromHyperliquid(ctx)).score);
    expect(S.onchain({ difficultyChange: 3.1 })).toBe((await B.srcOnChain()).score);
    expect(S.global({ data: { market_cap_change_percentage_24h_usd: -2.4 } })).toBe((await B.srcGlobalMcap()).score);
  });
});

describe('collection acceptance criteria (scomp-acceptance-v1)', () => {
  const S = load(stubs);
  const IDS = Object.keys(S.SCOMP_SOURCE_REGISTRY);
  const PUB = { fng: 3 * H, global: 600000, foufi: 5 * H, ninemag: 2 * H, strc: 2 * H, hloi: 20 * 60000, riskregime: 30 * 60000, yield10y: 30 * H, nasdaq: 30 * H, sp500: 30 * H };
  function window(nSlots, mutate = () => {}) {
    const end = Math.floor(NOW / H) * H;
    const obs = [], rd = [];
    for (let k = nSlots - 1; k >= 0; k--) {
      const slot = end - k * H, fetched = slot + 5 * 60000;
      rd.push({ slot_ts: slot, completeness: 0.75, below_floor: 0 });
      for (const id of IDS) {
        const st = S.SCOMP_SOURCE_REGISTRY[id].status;
        obs.push(st === 'implemented'
          ? { slot_ts: slot, source_id: id, status: 'ok', score: 50, observed_at: fetched - (PUB[id] || 0), fetched_at: fetched, attempts: 1, error: null }
          : { slot_ts: slot, source_id: id, status: 'unavailable', score: null, observed_at: null, fetched_at: fetched, attempts: null, error: 'requires secret' });
      }
    }
    mutate(obs, rd);
    return S.evaluateCollectionAcceptance(obs, rd, { now: NOW, hours: 168 });
  }
  it('a complete, fresh, consistent window passes every criterion', () => {
    const r = window(30);
    expect(r.verdict).toBe('PASS');
    expect(Object.entries(r.criteria).filter(([, c]) => !c.pass)).toEqual([]);
    expect(r.window.expected_slots).toBe(30);                                  // activation time not counted as a gap
  });
  it('fewer than 24 expected slots is INSUFFICIENT_WINDOW, not PASS', () => {
    expect(window(10).verdict).toBe('INSUFFICIENT_WINDOW');
  });
  it('each criterion fails on its own defect', () => {
    const fails = (mut) => Object.entries(window(30, mut).criteria).filter(([, c]) => !c.pass).map(([k]) => k);
    expect(fails((o, r) => { r.splice(5, 3); })).toEqual(['A1_hourly_completeness']);
    expect(fails((o, r) => { r.slice(0, 5).forEach((x) => { x.below_floor = 1; }); })).toEqual(['A2_above_completeness_floor']);
    expect(fails((o) => { o.filter((x) => ['funding', 'cryptonews', 'fng', 'longshort', 'sosovalue', 'regulatory', 'macrogeo', 'geopolitics'].includes(x.source_id)).forEach((x) => { x.status = 'error'; x.score = null; x.error = 'HTTP 503'; }); }))
      .toEqual(['A3_source_coverage_weight']);
    // A4 is a share (>= 99%): two stale values in ~600 ok observations pass, ten fail
    expect(fails((o) => { o.filter((x) => x.source_id === 'fng').slice(0, 2).forEach((x) => { x.observed_at = x.fetched_at - 40 * H; }); })).toEqual([]);
    expect(fails((o) => { o.filter((x) => x.source_id === 'fng').slice(0, 10).forEach((x) => { x.observed_at = x.fetched_at - 40 * H; }); })).toEqual(['A4_freshness']);
    // A5 is strict: one observation time in the future, or a publisher source without one, fails
    expect(fails((o) => { o.find((x) => x.source_id === 'oil').observed_at += 3600000; })).toEqual(['A5_timestamp_validity']);
    expect(fails((o) => { o.find((x) => x.source_id === 'strc').observed_at = null; })).toEqual(['A5_timestamp_validity']);
    expect(fails((o) => { o[0].attempts = 3; })).toEqual(['A6_retry_bounded']);
    expect(fails((o, r) => { r.push({ ...r[0] }); })).toEqual(['A7_idempotency']);
    expect(fails((o) => { o.pop(); })).toEqual(['A7_idempotency']);
    expect(fails((o) => { o.find((x) => x.status !== 'ok').error = ''; })).toEqual(['A8_error_visibility']);
  });
  it('per-source report separates statuses and shows the last error', () => {
    const r = window(30, (o) => { o.filter((x) => x.source_id === 'onchain').slice(-2).forEach((x) => { x.status = 'timeout'; x.score = null; x.error = 'timeout after 8000 ms'; }); });
    expect(r.sources.onchain.by_status).toEqual({ ok: 28, timeout: 2 });
    expect(r.sources.onchain.last_error).toMatchObject({ status: 'timeout', error: 'timeout after 8000 ms' });
    expect(r.sources.etfflows.implemented).toBe(false);
  });
  it('end to end: 26 hourly collector runs on the real schema evaluate to PASS; the endpoint reports missing tables', async () => {
    const db = freshDb();
    const env = fakeEnv(db);
    for (let k = 25; k >= 0; k--) await S.runServerComposite(env, { now: NOW - k * H, fetchImpl: net(), sleep: noSleep });
    const r = await S.getServerCompositeAcceptance(env, NOW + 10 * 60000, 48);
    expect(r.window.expected_slots).toBe(26);
    expect(r.criteria.A7_idempotency.pass).toBe(true);
    expect(r.criteria.A8_error_visibility.pass).toBe(true);
    expect(r.criteria.A6_retry_bounded.pass).toBe(true);
    expect(r.sources.riskregime.by_status).toEqual({ error: 26 });              // stubbed INSUFFICIENT_DATA: visible
    const missing = await S.getServerCompositeAcceptance(fakeEnv(new DatabaseSync(':memory:')), NOW, 24);
    expect(missing.error).toMatch(/apply db\/migrations\/0002/);
  });
});


describe('FRED macro source validation', () => {
  const key = 'test-fred-key-never-log';
  const fredPayload = (series) => ({ observations: [
    { date: '2026-10-30', value: series === 'DGS10' ? '4.10' : '24000.5' },
    { date: '2026-10-29', value: series === 'DGS10' ? '4.20' : '23900.0' },
    { date: '2026-10-28', value: '.' },
  ] });
  it('collects DGS10, NASDAQCOM and SP500 with publisher observation dates', async () => {
    const S = load(stubs), db = freshDb(), fetchImpl = net();
    const c = await S.collectServerSources(fakeEnv(db, { FRED_API_KEY: key }), { now: NOW, fetchImpl, sleep: noSleep });
    const by = Object.fromEntries(c.observations.map(x => [x.source_id, x]));
    for (const id of ['yield10y', 'nasdaq', 'sp500']) {
      expect(by[id].status).toBe('ok');
      expect(by[id].score).toBeGreaterThanOrEqual(0);
      expect(by[id].score).toBeLessThanOrEqual(100);
      expect(by[id].observed_at).toBe(Date.UTC(2026, 9, 30));
    }
    const fredCalls = fetchImpl.calls.filter(x => x.includes('api.stlouisfed.org'));
    expect(fredCalls).toHaveLength(3);
    expect(fredCalls.every(x => x.includes('api_key=' + encodeURIComponent(key)))).toBe(true);
  });
  it('keeps missing credentials unavailable for all three streams', async () => {
    const S = load(stubs), db = freshDb();
    const c = await S.collectServerSources(fakeEnv(db), { now: NOW, fetchImpl: net(), sleep: noSleep });
    const by = Object.fromEntries(c.observations.map(x => [x.source_id, x]));
    for (const id of ['yield10y', 'nasdaq', 'sp500']) {
      expect(by[id]).toMatchObject({ status: 'unavailable', error: 'requires FRED_API_KEY secret on the Worker' });
    }
  });
  it('rejects FRED HTTP-200 API error payloads and malformed values', async () => {
    const S = load(stubs), db = freshDb();
    const badNet = net({
      ['https://api.stlouisfed.org/fred/series/observations?series_id=DGS10&api_key=' + encodeURIComponent(key) + '&file_type=json&sort_order=desc&limit=5']: () => json({ error_message: 'Bad API key' }),
    });
    const c = await S.collectServerSources(fakeEnv(db, { FRED_API_KEY: key }), { now: NOW, fetchImpl: badNet, sleep: noSleep });
    const by = Object.fromEntries(c.observations.map(x => [x.source_id, x]));
    expect(by.yield10y.status).toBe('error');
    expect(by.yield10y.error).toContain('FRED API error');
  });
  it('marks a valid but over-age publisher observation stale', async () => {
    const S = load(stubs), db = freshDb();
    const staleNet = net({
      ['https://api.stlouisfed.org/fred/series/observations?series_id=DGS10&api_key=' + encodeURIComponent(key) + '&file_type=json&sort_order=desc&limit=5']: () => json({ observations: [
        { date: '2026-10-20', value: '4.1' }, { date: '2026-10-19', value: '4.2' },
      ] }),
    });
    const c = await S.collectServerSources(fakeEnv(db, { FRED_API_KEY: key }), { now: NOW, fetchImpl: staleNet, sleep: noSleep });
    const by = Object.fromEntries(c.observations.map(x => [x.source_id, x]));
    expect(by.yield10y).toMatchObject({ status: 'stale', error: 'FRED latest observation is older than 5 calendar days' });
  });
  it('sorts observations by publisher date, drops only FRED missing markers, and rejects malformed rows', () => {
    const S = load(stubs);
    expect(S.scompParseFredObservations({ observations: [
      { date: '2026-10-29', value: '4.2' }, { date: '2026-10-30', value: '4.1' }, { date: '2026-10-28', value: '.' },
    ] })).toEqual([{ date: '2026-10-30', value: '4.1' }, { date: '2026-10-29', value: '4.2' }]);
    expect(() => S.scompParseFredObservations({ observations: [{ date: '2026-10-30', value: 'N/A' }] })).toThrow(/non-numeric/);
    expect(() => S.scompParseFredObservations({ error_message: 'invalid key' })).toThrow(/FRED API error/);
  });
});
