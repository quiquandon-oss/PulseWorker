// CryptoPredict X raw sources (owner decision, 24 Dec 2026).
// Every V1 and V2 source, as the provider gave it, taken BEFORE V1 or V2 turns it into a score.
// No V1/V2 score, composite, risk regime or forecast leaves through this module. The Foufi and Hugo digests (AI
// summary and up/down opinion) are included because the owner asked for them by name.
//
// Two reads:
//   latestRaw(env)                -> every source once: status ok | stale, its times and its last raw values
//   rawHistory(env, id, from, to) -> rows { t, observed_at, values }, oldest first. `t` is the first time the value was
//                                    usable, so a consumer that keeps rows with t <= origin never sees the future.
export const RAW_VERSION = 'cpx-raw-v1';
const H = 3600000, DAY = 24 * H;
const RETENTION_MS = 200 * DAY;
export const MAX_ROWS = 5000;
// History comes in windows, so one answer stays small enough for the Worker CPU limit. `next` is the start of the next one.
const PAGE = { funding: 20 * DAY, candles: 60 * DAY, events: 45 * DAY, research: 90 * DAY, oi: 90 * DAY };
// Hourly snapshots are served one in six (00, 06, 12, 18 UTC): that is the grid the daily source assessment uses.
const SNAP_STEP = 6 * H;
const COINS = ['BTC', 'ETH', 'HYPE', 'SOL', 'LINK'];
const NINE = ['NVDA', 'AVGO', 'AAPL', 'MSFT', 'GOOGL', 'AMZN', 'META', 'TSLA', 'SPCX'];
const UA = 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/124.0.0.0 Safari/537.36';

// store: where the values are read from.
//   snap   = cpx_raw_snapshots, written each hour from the V1 collector's own provider calls
//   others = tables that V1 and V2 already fill with raw values
// maxAge: the source is stale when its newest data is older. checkAge: same, for the last successful check of a feed
// that can be quiet for days without a fault.
// readAge: a source that is not read each hour is stale when its last successful read is older (default 3 hours).
const FRED_READ_AGE = 14 * H; // longest planned gap is 11 hours, plus 3 hourly tries
const S = (provider, group, store, maxAge, extra = {}) => ({ provider, group, store, maxAge, ...extra });
export const RAW_SOURCES = {
  btc: S('Hyperliquid', 'Market', 'live', 3 * H, { hist: 'candles', coin: 'BTC' }),
  funding: S('Hyperliquid', 'Derivatives', 'snap', 3 * H, { hist: 'funding', coins: ['BTC', 'ETH'] }),
  longshort: S('Hyperliquid', 'Derivatives', 'snap', 3 * H, { hist: 'funding', coins: COINS }),
  hypefunding: S('Hyperliquid', 'Derivatives', 'snap', 3 * H, { hist: 'funding', coins: ['HYPE'] }),
  open_interest: S('Hyperliquid', 'Derivatives', 'oi', 3 * H),
  okx_liquidations: S('OKX', 'Derivatives', 'events', 6 * H, { source: 'okx_liquidations' }),
  deribit_dvol: S('Deribit', 'Derivatives', 'research', 3 * H, { source: 'deribit_dvol_btc' }),
  deribit_options: S('Deribit', 'Derivatives', 'events', 6 * H, { source: 'deribit_options' }),
  oil: S('Hyperliquid', 'Macro', 'snap', 3 * H, { hist: 'candles', coin: 'xyz:BRENTOIL' }),
  usd: S('Hyperliquid', 'Macro', 'snap', 3 * H, { hist: 'candles', coin: 'xyz:EUR' }),
  gold: S('Hyperliquid', 'Macro', 'snap', 3 * H, { hist: 'candles', coin: 'xyz:GOLD' }),
  yield10y: S('FRED', 'Macro', 'snap', 6 * DAY, { hist: 'fred', series: 'DGS10', readAge: FRED_READ_AGE }),
  yield2y: S('FRED', 'Macro', 'events', 6 * DAY, { hist: 'fred', source: 'macro_fred', only: 'DGS2', series: 'DGS2' }),
  nasdaq: S('FRED', 'Macro', 'snap', 6 * DAY, { hist: 'fred', series: 'NASDAQCOM', readAge: FRED_READ_AGE }),
  sp500: S('FRED', 'Macro', 'snap', 6 * DAY, { hist: 'fred', series: 'SP500', readAge: FRED_READ_AGE }),
  ninemag: S('Yahoo Finance', 'Equities', 'snap', 5 * DAY, { hist: 'yahoo', symbols: NINE }),
  strc: S('Yahoo Finance', 'Equities', 'snap', 5 * DAY, { hist: 'yahoo', symbols: ['STRC'] }),
  global: S('CoinGecko', 'Market', 'snap', 3 * H),
  coinmarketcap: S('CoinMarketCap', 'Market', 'cmc', 6 * H),
  onchain: S('mempool.space', 'On-chain', 'snap', 3 * H),
  usdt_supply: S('DeFiLlama', 'On-chain', 'research', 3 * H, { source: 'defillama_usdt_supply' }),
  // For CryptoPredict X only (owner decision 58, 24 Dec 2026): read by collectExtra, never by the V1 score.
  vix: S('FRED', 'Macro', 'snap', 7 * DAY, { hist: 'fred', series: 'VIXCLS', readAge: FRED_READ_AGE, extra: true }),
  credit_stress: S('FRED', 'Macro', 'snap', 7 * DAY, { hist: 'fred', series: 'BAMLH0A0HYM2', readAge: FRED_READ_AGE, extra: true }),
  dollar_liquidity: S('FRED', 'Macro', 'snap', 12 * DAY, { hist: 'liquidity', readAge: FRED_READ_AGE, extra: true }),
  usdc_supply: S('DeFiLlama', 'On-chain', 'snap', 3 * DAY, { hist: 'llama', coin: 2, readAge: FRED_READ_AGE, extra: true }),
  econ_calendar: S('FRED + Federal Reserve', 'Macro', 'snap', 24 * H, { hist: 'calendar', readAge: FRED_READ_AGE, extra: true }),
  fng: S('Alternative.me', 'Sentiment', 'snap', 36 * H, { hist: 'fng' }),
  foufi: S('YouTube', 'Sentiment', 'foufi', 48 * H),
  // Hugo's long videos can be several days apart.
  hugo: S('YouTube', 'Sentiment', 'hugo', 5 * DAY),
  cryptonews: S('CoinTelegraph', 'News', 'snap', 3 * H),
  macrogeo: S('Investing.com', 'News', 'snap', 3 * H),
  geopolitics: S('BBC', 'News', 'snap', 3 * H),
  regulatory: S('CoinDesk + The Block', 'News', 'snap', 3 * H),
  decrypt: S('Decrypt', 'News', 'evidence', null, { checkAge: 24 * H }),
  cryptoslate: S('CryptoSlate', 'News', 'evidence', null, { checkAge: 24 * H }),
  sec_press: S('SEC', 'Regulation', 'evidence', null, { checkAge: 24 * H }),
  cftc_press: S('CFTC', 'Regulation', 'evidence', null, { checkAge: 24 * H }),
  fed_press: S('Federal Reserve', 'Regulation', 'evidence', null, { checkAge: 24 * H }),
  ecb_press: S('ECB', 'Regulation', 'evidence', null, { checkAge: 24 * H }),
  mstr_8k: S('SEC EDGAR', 'Regulation', 'evidence', null, { checkAge: 36 * H }),
  // Listed in V1/V2 but with no working collector: always stale, with the reason, until one runs.
  sosovalue: S('SoSoValue', 'News', 'none', null, { why: 'No API key on the V1 Worker' }),
  bitcoinmagazine: S('Bitcoin Magazine', 'News', 'none', null, { why: 'Collector switched off in V2' }),
  gdelt_geo_shock: S('GDELT', 'News', 'none', null, { why: 'Collector switched off in V2' }),
  binance_liquidation_sample: S('Binance', 'Derivatives', 'none', null, { why: 'Collector switched off in V2' }),
};

const num = (v) => { const n = typeof v === 'string' && v.trim() !== '' ? Number(v) : v; return typeof n === 'number' && Number.isFinite(n) ? n : null; };
const pick = (o, keys) => Object.fromEntries(keys.map((k) => [k, num(o?.[k])]).filter(([, v]) => v !== null));

// ---- capture: raw provider responses -> plain values, before any scoring -------------------------------------------
const ctxValues = (c) => pick(c, ['funding', 'openInterest', 'markPx', 'oraclePx', 'prevDayPx', 'dayNtlVlm']);
export const CAPTURE = {
  hlFunding: (assets) => ({
    funding: Object.fromEntries(['BTC', 'ETH'].filter((c) => assets[c]).map((c) => [c, ctxValues(assets[c])])),
    longshort: Object.fromEntries(COINS.filter((c) => assets[c]).map((c) => [c, ctxValues(assets[c])])),
    hypefunding: assets.HYPE ? { HYPE: ctxValues(assets.HYPE) } : {},
  }),
  xyz: (xyz) => ({ oil: ctxValues(xyz['xyz:BRENTOIL']), usd: ctxValues(xyz['xyz:EUR']), gold: ctxValues(xyz['xyz:GOLD']) }),
  fng: (d) => ({ value: num(d?.value), label: d?.value_classification ?? null }),
  global: (d) => ({ total_market_cap_usd: num(d?.total_market_cap?.usd), total_volume_usd: num(d?.total_volume?.usd),
    btc_dominance_pct: num(d?.market_cap_percentage?.btc), eth_dominance_pct: num(d?.market_cap_percentage?.eth),
    market_cap_change_24h_pct: num(d?.market_cap_change_percentage_24h_usd) }),
  onchain: (j) => pick(j, ['difficultyChange', 'progressPercent', 'remainingBlocks', 'previousRetarget', 'timeAvg']),
  fred: (rows) => ({ value: num(rows[0]?.value), date: rows[0]?.date ?? null, previous: num(rows[1]?.value) }),
  yahoo: (quotes) => Object.fromEntries(Object.entries(quotes).filter(([, q]) => q && !q.error && num(q.price) !== null)
    .map(([s, q]) => [s, { price: num(q.price), prev_close: num(q.prevClose) }])),
  titles: (titles) => ({ titles }),
};
const hasData = (v) => v && typeof v === 'object' && Object.values(v).some((x) => x !== null && !(typeof x === 'object' && !Object.keys(x).length));

// Collects what the hourly V1 run taps, one entry per source.
export function rawTap(now) {
  const rows = new Map();
  const tap = (id, values, observedAt = now) => { if (RAW_SOURCES[id] && hasData(values)) rows.set(id, { id, observedAt: observedAt ?? now, values }); };
  return { tap, rows };
}

// ---- FRED: three planned reads a day -------------------------------------------------------------------------------
// New values appear about 22:00 UTC (10-year rate), 03:00-05:00 UTC (Nasdaq, S&P 500) and sometimes 15:00-16:00 UTC
// (S&P 500). A failed read stays due, so each hourly run tries again until it succeeds. With nothing stored, the first
// hourly run reads at once: a one-time start read, so V1 and the monitor do not wait hours for a first value.
export const FRED_READ_HOURS_UTC = [6, 17, 23];
export const FRED_HEADERS = { 'User-Agent': 'PulseWorker/1.0 (economic data reader)', Accept: 'application/json' };
export function fredReadDue(lastReadMs, now) {
  const today = Math.floor(now / DAY) * DAY;
  const planned = [today - DAY, today].flatMap((d) => FRED_READ_HOURS_UTC.map((h) => d + h * H)).filter((t) => t <= now);
  return !(lastReadMs >= Math.max(...planned));
}
// Last successful read per FRED source: { fetched_at, observed_at, observations } with the newest observation first.
export async function lastFredReads(env) {
  const ids = Object.keys(RAW_SOURCES).filter((id) => RAW_SOURCES[id].hist === 'fred' && RAW_SOURCES[id].store === 'snap' && !RAW_SOURCES[id].extra);
  const out = new Map();
  for (const id of ids) {
    const [r] = await query(env, 'SELECT observed_at, fetched_at, values_json FROM cpx_raw_snapshots WHERE source_id = ? ORDER BY slot_ts DESC LIMIT 1', id);
    const v = r && parse(r.values_json);
    if (num(v?.value) !== null && num(v?.previous) !== null) {
      out.set(id, { fetched_at: r.fetched_at, observed_at: r.observed_at, observations: [{ date: v.date, value: v.value }, { value: v.previous }] });
    }
  }
  return out;
}

export async function storeRaw(env, rows, now) {
  if (!rows.size) return 0;
  await env.DB.prepare('CREATE TABLE IF NOT EXISTS cpx_raw_snapshots (source_id TEXT NOT NULL, slot_ts INTEGER NOT NULL, observed_at INTEGER NOT NULL, fetched_at INTEGER NOT NULL, values_json TEXT NOT NULL, PRIMARY KEY (source_id, slot_ts))').run();
  const slot = Math.floor(now / H) * H;
  await env.DB.batch([...rows.values()].map((r) => env.DB.prepare(
    'INSERT OR IGNORE INTO cpx_raw_snapshots (source_id, slot_ts, observed_at, fetched_at, values_json) VALUES (?, ?, ?, ?, ?)')
    .bind(r.id, slot, r.observedAt, now, JSON.stringify(r.values))));
  for (const id of rows.keys()) {
    await env.DB.prepare('DELETE FROM cpx_raw_snapshots WHERE source_id = ? AND slot_ts < ?').bind(id, now - RETENTION_MS).run();
  }
  return rows.size;
}

// ---- latest: every source, ok or stale -----------------------------------------------------------------------------
const query = async (env, sql, ...args) => {
  try { return (await env.DB.prepare(sql).bind(...args).all()).results || []; }
  catch (e) { if (/no such table/i.test(String(e?.message))) return []; throw e; }
};
const parse = (s) => { try { return JSON.parse(s); } catch { return null; } };
const seriesByTime = (rows) => {
  const by = new Map();
  for (const r of rows) { const e = by.get(r.t) || { t: r.t, first: 0, v: {} }; e.v[r.k] = num(r.v); e.first = Math.max(e.first, r.seen ?? r.t); by.set(r.t, e); }
  return [...by.values()].sort((a, b) => a.t - b.t);
};
// Foufi and Hugo: one row per video. The digest is usable once it is processed, never at publication time.
const foufiRow = (r) => {
  const d = r.transcript_status === 'ok' ? parse(r.summary_json) : null;
  const lean = (k) => d?.[k]?.lean ?? null;
  return { t: Math.max(Number(r.published_ts), Number(r.fetched_ts) || 0), observed_at: Number(r.published_ts), values: {
    title: r.title, url: r.url, video_type: r.video_type ?? null, opinion: r.overall_lean ?? null, summary: d?.market_summary ?? null,
    macro_lean: lean('macro'), micro_lean: lean('micro'), tradfi_lean: lean('tradfi'),
    coin_scores: Object.fromEntries(Object.entries(d?.coins || {}).map(([c, x]) => [c, num(x?.score)]).filter(([, v]) => v !== null)) } };
};
const FOUFI_COLS = 'published_ts, fetched_ts, title, url, video_type, overall_lean, transcript_status, summary_json';
// hugo_digest has no video_type.
const VIDEO = {
  foufi: { table: 'foufi_digest', cols: FOUFI_COLS },
  hugo: { table: 'hugo_digest', cols: FOUFI_COLS.replace('video_type', 'NULL AS video_type') },
};

async function latestOf(env, id, src, now, shared) {
  if (src.store === 'snap') { const r = shared.snap.get(id); return r && { observed_at: r.observed_at, checked_at: r.fetched_at, values: parse(r.values_json) }; }
  if (src.store === 'live') { const r = shared.oi; return r && { observed_at: r.ts, checked_at: r.ts, values: { price: r.mark_px } }; }
  if (src.store === 'oi') { const r = shared.oi; return r && { observed_at: r.ts, checked_at: r.ts, values: { open_interest: r.open_interest, mark_px: r.mark_px } }; }
  if (src.store === 'research') {
    const [r] = await query(env, 'SELECT ts, value FROM research_source_snapshots WHERE source = ? ORDER BY ts DESC LIMIT 1', src.source);
    return r && { observed_at: r.ts, checked_at: r.ts, values: { value: r.value } };
  }
  if (src.store === 'events') {
    const rows = await query(env, 'SELECT series k, bucket_ts t, value v, observed_ts seen FROM event_observations WHERE source = ? AND bucket_ts >= ? ORDER BY bucket_ts DESC LIMIT 200', src.source, now - 60 * DAY);
    const last = seriesByTime(src.only ? rows.filter((r) => r.k === src.only) : rows).at(-1);
    return last && { observed_at: last.t, checked_at: last.first, values: last.v };
  }
  if (VIDEO[src.store]) {
    const { table, cols } = VIDEO[src.store];
    const [r] = await query(env, `SELECT ${cols} FROM ${table} ORDER BY published_ts DESC LIMIT 1`);
    if (!r) return null; const f = foufiRow(r); return { observed_at: f.observed_at, checked_at: f.t, values: f.values };
  }
  if (src.store === 'cmc') {
    const [r] = await query(env, "SELECT fetched_ts, observed_ts, payload_json FROM cmc_snapshots WHERE dataset = 'global_latest' ORDER BY fetched_ts DESC LIMIT 1");
    return r && { observed_at: r.observed_ts ?? r.fetched_ts, checked_at: r.fetched_ts, values: parse(r.payload_json) };
  }
  if (src.store === 'evidence') {
    const items = await query(env, 'SELECT title, published_ts, retrieved_ts FROM sv2_evidence WHERE source_id = ? ORDER BY retrieved_ts DESC LIMIT 5', id);
    const state = shared.state.get(id);
    if (!items.length && !state) return null;
    return { observed_at: items[0]?.published_ts ?? items[0]?.retrieved_ts ?? null, checked_at: state?.last_success_ts ?? items[0]?.retrieved_ts ?? null,
      values: { titles: items.map((i) => i.title) } };
  }
  return null;
}

export function rawStatus(src, row, now) {
  if (src.store === 'none') return { status: 'stale', reason: src.why };
  if (!row) return { status: 'stale', reason: 'No data yet' };
  if (src.checkAge) {
    if (!row.checked_at || now - row.checked_at > src.checkAge) return { status: 'stale', reason: 'Collector has not succeeded in time' };
    return { status: 'ok', reason: '' };
  }
  if (src.store === 'snap' && now - row.checked_at > (src.readAge ?? 3 * H)) return { status: 'stale', reason: 'Last reads failed' };
  if (!row.observed_at || now - row.observed_at > src.maxAge) return { status: 'stale', reason: 'Provider data is too old' };
  if (row.observed_at - now > 10 * 60000) return { status: 'stale', reason: 'Time is in the future' };
  return { status: 'ok', reason: '' };
}

export async function latestRaw(env, now = Date.now()) {
  const [snap, oi, state] = await Promise.all([
    query(env, 'SELECT s.* FROM cpx_raw_snapshots s JOIN (SELECT source_id, max(slot_ts) m FROM cpx_raw_snapshots GROUP BY source_id) x ON x.source_id = s.source_id AND x.m = s.slot_ts'),
    query(env, "SELECT ts, open_interest, mark_px FROM hl_oi_snapshots WHERE coin = 'BTC' ORDER BY ts DESC LIMIT 1"),
    query(env, 'SELECT source_id, last_success_ts FROM sv2_source_state')]);
  const shared = { snap: new Map(snap.map((r) => [r.source_id, r])), oi: oi[0], state: new Map(state.map((r) => [r.source_id, r])) };
  return Promise.all(Object.entries(RAW_SOURCES).map(async ([id, src]) => {
    let row = null, failed = false;
    try { row = await latestOf(env, id, src, now, shared); } catch { failed = true; }
    const st = failed ? { status: 'stale', reason: 'Stored data could not be read' } : rawStatus(src, row, now);
    return { id, provider: src.provider, group: src.group, ...st, observed_at: row?.observed_at ?? null, checked_at: row?.checked_at ?? null, values: row?.values ?? null };
  }));
}

// ---- history -------------------------------------------------------------------------------------------------------
async function getJson(fetchImpl, url, init = {}) {
  const ctl = new AbortController(), timer = setTimeout(() => ctl.abort(), 15000);
  try {
    const r = await fetchImpl(url, { ...init, signal: ctl.signal });
    if (!r.ok) { const e = new Error(r.status === 429 ? 'rate_limited' : 'provider_error'); throw e; }
    return await r.json();
  } finally { clearTimeout(timer); }
}
const hl = (fetchImpl, body) => getJson(fetchImpl, 'https://api.hyperliquid.xyz/info', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body) });
// A daily FRED value is treated as known at 23:00 UTC on the next weekday, which is never early.
export function fredKnownAt(date) {
  const d = new Date(date + 'T23:00:00Z');
  do d.setUTCDate(d.getUTCDate() + 1); while (d.getUTCDay() === 0 || d.getUTCDay() === 6);
  return d.getTime();
}
const utcDay = (date) => Date.parse(date + 'T00:00:00Z');
const isoDay = (t) => new Date(t).toISOString().slice(0, 10);
const fredGet = (env, fetchImpl, path) => {
  if (!env.FRED_API_KEY) throw new Error('provider_unavailable');
  return getJson(fetchImpl, `https://api.stlouisfed.org/fred/${path}&api_key=${encodeURIComponent(env.FRED_API_KEY.trim())}&file_type=json`, { headers: FRED_HEADERS });
};
async function fredSeries(env, fetchImpl, id, from, to) {
  const j = await fredGet(env, fetchImpl, `series/observations?series_id=${id}&observation_start=${isoDay(from)}&observation_end=${isoDay(to)}`);
  return (j.observations || []).map((o) => ({ date: o.date, value: num(o.value) })).filter((o) => o.value !== null);
}
// FRED release 10 is the Consumer Price Index, 50 is the Employment Situation. Planned dates are included.
async function releaseDates(env, fetchImpl, id, from) {
  const j = await fredGet(env, fetchImpl, `release/dates?release_id=${id}&realtime_start=${isoDay(from)}&realtime_end=9999-12-31&include_release_dates_with_no_data=true&sort_order=asc&limit=1000`);
  return (j.release_dates || []).map((r) => r.date).filter((d) => /^\d{4}-\d{2}-\d{2}$/.test(d));
}
// Last day of each planned Fed meeting: the decision comes at 14:00 New York time.
// From federalreserve.gov/monetarypolicy/fomccalendars.htm, read 24 Dec 2026. Add 2028 before the last date passes: after
// it, the calendar is STALE and never "no event".
export const FED_MEETINGS = ['2026-01-28', '2026-03-18', '2026-04-29', '2026-06-17', '2026-07-29', '2026-09-16', '2026-10-28', '2026-12-09',
  '2027-01-27', '2027-03-17', '2027-04-28', '2027-06-09', '2027-07-28', '2027-09-15', '2027-10-27', '2027-11-17', '2028-01-26'];
export function newYorkTime(date, hour, minute) {
  const utc = utcDay(date) + hour * H + minute * 60000;
  const there = Number(new Intl.DateTimeFormat('en-US', { timeZone: 'America/New_York', hour: '2-digit', hourCycle: 'h23' }).format(new Date(utc + 5 * H)));
  return utc + (there === hour ? 5 : 4) * H;
}
const HISTORY = {
  // Hyperliquid answers at most 500 funding rows per call: 20 hourly days.
  async funding(src, from, to, { fetchImpl }) {
    const all = await Promise.all(src.coins.map((coin) => hl(fetchImpl, { type: 'fundingHistory', coin, startTime: from, endTime: to })));
    const by = new Map();
    all.forEach((rows, i) => { for (const r of rows) { const t = Math.ceil(r.time / 60000) * 60000, hour = Math.round(r.time / H) * H, e = by.get(hour) || { t, observed_at: hour, values: {} };
      e.t = Math.max(e.t, t); e.values[src.coins[i]] = { funding: num(r.fundingRate) }; by.set(hour, e); } });
    return [...by.values()];
  },
  async candles(src, from, to, { fetchImpl }) {
    const rows = await hl(fetchImpl, { type: 'candleSnapshot', req: { coin: src.coin, interval: '1h', startTime: from, endTime: to } });
    return rows.map((c) => ({ t: c.T + 1, observed_at: c.T + 1, values: { price: num(c.c), high: num(c.h), low: num(c.l), volume: num(c.v) } }));
  },
  async fred(src, from, to, { env, fetchImpl }) {
    const obs = await fredSeries(env, fetchImpl, src.series, from, to);
    return obs.map((o) => ({ t: fredKnownAt(o.date), observed_at: utcDay(o.date), values: { value: o.value } }));
  },
  // Fed assets, less the Treasury account and the reverse repo, in billions of dollars. The first two are for Wednesday
  // and come out on Thursday evening, or Friday evening after a holiday: usable here from Saturday 00:00 UTC.
  async liquidity(src, from, to, { env, fetchImpl }) {
    const [assets, treasury, repo] = await Promise.all(['WALCL', 'WDTGAL', 'RRPONTSYD'].map(async (id) =>
      new Map((await fredSeries(env, fetchImpl, id, from - 7 * DAY, to)).map((o) => [utcDay(o.date), o.value]))));
    return [...assets].flatMap(([d, a]) => {
      const back = [0, 1, 2, 3, 4].find((k) => repo.has(d - k * DAY));   // no reverse repo value on a holiday: the last one
      if (!treasury.has(d) || back === undefined) return [];
      const v = { assets: a / 1000, treasury_account: treasury.get(d) / 1000, reverse_repo: repo.get(d - back * DAY) };
      return [{ t: d + 3 * DAY, observed_at: d, values: { value: v.assets - v.treasury_account - v.reverse_repo, ...v } }];
    });
  },
  // One value a day. The day must be over before its value is used.
  async llama(src, from, to, { fetchImpl }) {
    const j = await getJson(fetchImpl, `https://stablecoins.llama.fi/stablecoincharts/all?stablecoin=${src.coin}`);
    if (!Array.isArray(j)) throw new Error('provider_error');
    return j.map((p) => ({ d: num(p.date) * 1000, value: num(p.totalCirculating?.peggedUSD) })).filter((p) => p.d > 0 && p.value > 0)
      .map((p) => ({ t: p.d + 26 * H, observed_at: p.d, values: { value: p.value } }));
  },
  // How many big announcements come in the 24 hours after each 6-hour step. The dates are public long before.
  async calendar(src, from, to, { env, fetchImpl, now }) {
    const [cpi, jobs] = await Promise.all([10, 50].map((id) => releaseDates(env, fetchImpl, id, from)));
    const events = { cpi: cpi.map((d) => newYorkTime(d, 8, 30)), jobs: jobs.map((d) => newYorkTime(d, 8, 30)), fed: FED_MEETINGS.map((d) => newYorkTime(d, 14, 0)) };
    const end = Math.min(to, now), first = Math.max(from, utcDay(FED_MEETINGS[0])), out = [];
    // No later date in a list means that the list is not complete: then "no event" would be a guess.
    for (const times of Object.values(events)) if (!times.some((t) => t > end + DAY)) throw new Error('provider_error');
    for (let t = Math.ceil(first / SNAP_STEP) * SNAP_STEP; t <= end; t += SNAP_STEP) {
      const next = Object.fromEntries(Object.entries(events).map(([k, times]) => [k, times.filter((x) => x > t && x <= t + DAY).length]));
      out.push({ t, observed_at: t, values: { events_24h: next.cpi + next.jobs + next.fed, ...next } });
    }
    return out;
  },
  async yahoo(src, from, to, { fetchImpl }) {
    const by = new Map();
    const got = await Promise.allSettled(src.symbols.map((s) => getJson(fetchImpl, `https://query1.finance.yahoo.com/v8/finance/chart/${s}?interval=1d&range=1y`, { headers: { 'User-Agent': UA } })));
    if (got.every((g) => g.status === 'rejected')) throw got[0].reason;
    got.forEach((g, i) => {
      const r = g.status === 'fulfilled' ? g.value?.chart?.result?.[0] : null, close = r?.indicators?.quote?.[0]?.close || [];
      (r?.timestamp || []).forEach((ts, k) => {
        if (num(close[k]) === null) return;
        const day = Math.floor(ts * 1000 / DAY) * DAY, e = by.get(day) || { t: day + 22 * H, observed_at: ts * 1000, values: {} };   // after the US close
        e.values[src.symbols[i]] = { price: num(close[k]) }; by.set(day, e);
      });
    });
    return [...by.values()];
  },
  async fng(src, from, to, { fetchImpl }) {
    const j = await getJson(fetchImpl, 'https://api.alternative.me/fng/?limit=400');
    return (j.data || []).map((d) => ({ t: num(d.timestamp) * 1000 + H, observed_at: num(d.timestamp) * 1000, values: { value: num(d.value) } }));
  },
};
async function storedHistory(env, id, src, from, to) {
  if (src.store === 'snap') return (await query(env, 'SELECT observed_at, fetched_at, values_json FROM cpx_raw_snapshots WHERE source_id = ? AND slot_ts BETWEEN ? AND ? AND slot_ts % ? = 0 ORDER BY slot_ts LIMIT ?', id, from, to, SNAP_STEP, MAX_ROWS))
    .map((r) => ({ t: r.fetched_at, observed_at: r.observed_at, values: parse(r.values_json) }));
  if (src.store === 'oi') return (await query(env, "SELECT ts, open_interest, mark_px FROM hl_oi_snapshots WHERE coin = 'BTC' AND ts BETWEEN ? AND ? ORDER BY ts LIMIT ?", from, to, MAX_ROWS))
    .map((r) => ({ t: r.ts, observed_at: r.ts, values: { open_interest: r.open_interest, mark_px: r.mark_px } }));
  // The row is stamped with the start of its hour; the value was read a little later in that hour.
  if (src.store === 'research') return (await query(env, 'SELECT ts, value FROM research_source_snapshots WHERE source = ? AND ts BETWEEN ? AND ? ORDER BY ts LIMIT ?', src.source, from, to, MAX_ROWS))
    .map((r) => ({ t: r.ts + 5 * 60000, observed_at: r.ts, values: { value: r.value } }));
  if (src.store === 'events') return seriesByTime(await query(env, 'SELECT series k, bucket_ts t, value v, observed_ts seen FROM event_observations WHERE source = ? AND bucket_ts BETWEEN ? AND ? ORDER BY bucket_ts LIMIT ?', src.source, from, to, 6 * MAX_ROWS))
    .map((r) => ({ t: Math.max(r.t + H, r.first), observed_at: r.t, values: r.v }));
  if (src.store === 'cmc') return (await query(env, "SELECT fetched_ts, observed_ts, payload_json FROM cmc_snapshots WHERE dataset = 'global_latest' AND fetched_ts BETWEEN ? AND ? ORDER BY fetched_ts LIMIT ?", from, to, MAX_ROWS))
    .map((r) => ({ t: r.fetched_ts, observed_at: r.observed_ts ?? r.fetched_ts, values: parse(r.payload_json) }));
  if (VIDEO[src.store]) return (await query(env, `SELECT ${VIDEO[src.store].cols} FROM ${VIDEO[src.store].table} WHERE published_ts BETWEEN ? AND ? ORDER BY published_ts LIMIT ?`, from, to, MAX_ROWS)).map(foufiRow);
  if (src.store === 'evidence') return (await query(env, 'SELECT title, summary, published_ts, retrieved_ts FROM sv2_evidence WHERE source_id = ? AND retrieved_ts BETWEEN ? AND ? ORDER BY retrieved_ts LIMIT ?', id, from, to, MAX_ROWS))
    .map((r) => ({ t: r.retrieved_ts, observed_at: r.published_ts ?? r.retrieved_ts, values: { titles: [r.title], summary: r.summary ?? null } }));
  return [];
}
export async function rawHistory(env, id, from, to, { fetchImpl = fetch, now = Date.now() } = {}) {
  const src = RAW_SOURCES[id];
  const page = PAGE[src.hist || src.store], end = page ? Math.min(to, from + page) : to;
  const got = src.hist ? await HISTORY[src.hist](src, from, end, { env, fetchImpl, now }) : await storedHistory(env, id, src, from, end);
  const rows = got.filter((r) => r.t <= now && r.observed_at >= from - 7 * DAY && r.observed_at <= to).sort((a, b) => a.t - b.t);
  return { rows: rows.slice(-MAX_ROWS), next: end < to ? end + 1 : null };
}

// ---- sources that only CryptoPredict X uses ------------------------------------------------------------------------
// Read at the three FRED hours, through the same code as the history, so the monitor and the history cannot differ.
// A failed read stays due and is tried again by the next hourly run. One source never stops another.
export async function collectExtra(env, { now = Date.now(), fetchImpl = fetch } = {}) {
  const { tap, rows } = rawTap(now);
  await Promise.all(Object.keys(RAW_SOURCES).filter((id) => RAW_SOURCES[id].extra).map(async (id) => {
    try {
      const [last] = await query(env, 'SELECT max(fetched_at) t FROM cpx_raw_snapshots WHERE source_id = ?', id);
      if (!fredReadDue(last?.t ?? undefined, now)) return;
      const newest = (await rawHistory(env, id, now - 30 * DAY, now, { fetchImpl, now })).rows.at(-1);
      if (!newest) throw new Error('no usable value');
      tap(id, newest.values, newest.observed_at);
    } catch (e) { console.error(`Raw source ${id} failed:`, ['rate_limited', 'provider_error', 'provider_unavailable', 'no usable value'].includes(e?.message) ? e.message : 'no answer'); }
  }));
  return storeRaw(env, rows, now);
}
