// Second, more detailed reading of each Foufi video for the CryptoPredict X app (owner decision 208, off by default).
// The first reading (checkFoufiDigest in worker.js) stays exactly as it is: its Bitcoin score feeds the V1 composite.
// This one uses the same free Gemini key and model, one hour later, and writes only to its own table foufi_detail.
// Rules: the AI only reports what Foufi says or shows; the program adds the real price and decides support or
// resistance. Nothing here is used in a score or a forecast.
export const DETAIL_VERSION = 'foufi-detail-2';
export const DETAIL_MODEL = 'gemini-3.6-flash';   // the "lite" model gave a wrong Bitcoin price in the test of 26 Dec 2026
const MIN = 60000, H = 60 * MIN;
export const MAX_ATTEMPTS = 3;
// A "busy" answer of Google (503 or 429, before any text of the answer arrived) uses none of the three attempts (owner decision 248).
// After it, all videos wait: with the hourly run this is one question every two hours, so 12 a day at most.
const BUSY = 'Google is busy: ', BUSY_WAIT = 110 * MIN;

export const detailPrompt = (publishedTs) => `Watch this French crypto video by the analyst "Foufi", picture and sound. It was published on ${new Date(publishedTs).toISOString().slice(0, 10)}. Write down only what he says or shows. Add no outside knowledge. If he does not say something, use null or an empty list. Write in simple English for a person who has never traded, except the quotes: say "the average of the last 50 days" and not "50 MA", "the top of its usual range" and not "upper Bollinger band", "many forced sales below" and not "liquidity to the south". Name a chart tool only in "indicators". Give the time (mm:ss, or h:mm:ss) for each item; if you do not know the time, leave the item out.

Answer with one JSON object with these fields:
- kind: "morning", "evening", "week" or "month". Decide from the content: a review of a full week or month is "week" or "month".
- summary: 2 short sentences for a person who is new to crypto.
- views: his Bitcoin view for each time frame that he talks about. Keep the time frames apart: he can be negative for days and positive for months. [{"frame":"days|weeks|months","score":-2 to 2,"reason":"...","t":"12:34"}]
- coins: every other coin that he talks about or shows on its own chart, not a coin that is only visible in a table or a heatmap. The score is his view of that coin, never the ETF flow alone; use null if he gives no view. [{"coin":"ETH","score":-2 to 2 or null,"frame":"days|weeks|months","reason":"...","t":"12:34"}]
- markets: every traditional market that he talks about (stock indices, single stocks, gold, silver, oil, gas, dollar, currencies, interest rates). [{"name":"Nasdaq","now":"...","expects":"... or null","for_crypto":"up|down|none|null","t":"12:34"}]
- levels: every price that he names or points at on a chart, for all coins and markets. Read the number exactly as he says it or as the screen shows it, in US dollars; never round, calculate or guess it. kind: "support" (should hold), "resistance" (hard to pass), "target" (where he himself thinks the price can go) or "invalidation" (his idea is wrong there). Leave out the price of now that he only reads from the screen. Leave out a price that only comes from the options market, such as "max pain": it belongs in drivers. [{"coin":"BTC","price":0,"kind":"...","frame":"days|weeks|months|null","from":"said|shown|both","t":"12:34"}]
- conditions: each "if this happens, then he expects that". [{"coin":"BTC or MARKET","if":"...","then":"...","wrong_if":"... or null","t":"12:34"}]
- drivers: what moves the market. type: "macro" (inflation, jobs, interest rates, central banks), "company" (one company or fund), "geopolitics" (war, trade, sanctions, elections, a law, words of a politician), "stocks" (the stock market in general), "crypto" (options, liquidations, ETF flows, large holders, a hack) or "chart" (only a chart pattern). Never put politics under "macro". [{"type":"...","effect":"up|down|mixed","lasts":"hours|days|weeks|months|null","text":"one short sentence","t":"12:34"}]
- events: coming events that he names. [{"date":"YYYY-MM-DD or null","text":"...","t":"12:34"}]
- indicators: chart tools that he uses and what each one shows now. [{"name":"RSI","text":"...","t":"12:34"}]
- own_action: what he says he does himself with his money: {"text":"...","t":"12:34"} or null.
- quotes: 2 or 3 short quotes in his exact French words, at most 200 characters each, that show his Bitcoin view. Do not translate, correct or rebuild a quote. [{"fr":"...","t":"12:34"}]
- unsure: list of what you could not hear or read well.`;

// ---- checks: keep only well-formed items, never invent one ----------------------------------------------------------
const FRAMES = ['days', 'weeks', 'months'], KINDS = ['support', 'resistance', 'target', 'invalidation'];
const isObj = (v) => v !== null && typeof v === 'object' && !Array.isArray(v);
const one = (v, allowed) => (allowed.includes(v) ? v : null);
const text = (v, max = 300) => (typeof v === 'string' && v.trim() && v.trim() !== 'null' && v.trim().length <= max ? v.trim() : null);
const score = (v) => (Number.isInteger(v) && v >= -2 && v <= 2 ? v : null);
const time = (v) => {
  const m = typeof v === 'string' && v.trim().match(/^(?:(\d{1,2}):)?(\d{1,2}):(\d{2})$/);
  return m && Number(m[2]) <= 59 && Number(m[3]) <= 59 ? v.trim() : null;
};
const day = (v) => (typeof v === 'string' && /^\d{4}-\d{2}-\d{2}$/.test(v) && !Number.isNaN(Date.parse(v)) && new Date(v).toISOString().slice(0, 10) === v ? v : null);
const symbol = (v) => { const s = text(v, 24)?.toUpperCase(); return s && /^[A-Z0-9][A-Z0-9 .&/-]*$/.test(s) ? s : null; };

export function normalizeDetail(raw) {
  if (!isObj(raw)) return null;
  const dropped = {};
  const list = (name, max, make) => {
    const out = [];
    for (const x of Array.isArray(raw[name]) ? raw[name] : []) {
      const y = isObj(x) && time(x.t) && out.length < max ? make(x) : null;
      if (y) out.push({ ...y, t: time(x.t) }); else dropped[name] = (dropped[name] || 0) + 1;
    }
    return out;
  };
  const first = (rows, key) => { const seen = new Set(); return rows.filter((r) => !seen.has(r[key]) && seen.add(r[key])); };
  const own = isObj(raw.own_action) && text(raw.own_action.text) && time(raw.own_action.t) ? { text: text(raw.own_action.text), t: time(raw.own_action.t) } : null;
  const d = {
    version: DETAIL_VERSION,
    kind: one(raw.kind, ['morning', 'evening', 'week', 'month']),
    summary: text(raw.summary, 700),
    views: first(list('views', 3, (x) => one(x.frame, FRAMES) && score(x.score) !== null && { frame: x.frame, score: x.score, reason: text(x.reason) }), 'frame'),
    coins: first(list('coins', 60, (x) => symbol(x.coin) && symbol(x.coin) !== 'BTC' && { coin: symbol(x.coin), score: score(x.score), frame: one(x.frame, FRAMES), reason: text(x.reason) }), 'coin'),
    markets: list('markets', 30, (x) => text(x.name, 80) && text(x.now) && { name: text(x.name, 80), now: text(x.now), expects: text(x.expects), for_crypto: one(x.for_crypto, ['up', 'down', 'none']) }),
    levels: list('levels', 80, (x) => symbol(x.coin) && typeof x.price === 'number' && Number.isFinite(x.price) && x.price > 0 && one(x.kind, KINDS)
      && { coin: symbol(x.coin), price: x.price, kind: x.kind, frame: one(x.frame, FRAMES), from: one(x.from, ['said', 'shown', 'both']) }),
    conditions: list('conditions', 20, (x) => text(x.if) && text(x.then) && { coin: symbol(x.coin), if: text(x.if), then: text(x.then), wrong_if: text(x.wrong_if) }),
    drivers: list('drivers', 20, (x) => one(x.type, ['macro', 'company', 'geopolitics', 'stocks', 'crypto', 'chart']) && text(x.text)
      && { type: x.type, effect: one(x.effect, ['up', 'down', 'mixed']), lasts: one(x.lasts, ['hours', ...FRAMES]), text: text(x.text) }),
    events: list('events', 15, (x) => text(x.text) && { date: day(x.date), text: text(x.text) }),
    indicators: list('indicators', 15, (x) => text(x.name, 80) && text(x.text) && { name: text(x.name, 80), text: text(x.text) }),
    own_action: own,
    quotes: list('quotes', 3, (x) => text(x.fr, 300) && { fr: text(x.fr, 300) }),
    unsure: (Array.isArray(raw.unsure) ? raw.unsure : []).map((x) => text(x)).filter(Boolean).slice(0, 10),
    dropped,
  };
  // Without a summary and one Bitcoin view the answer is not usable.
  return d.summary && d.views.length ? d : null;
}

// ---- real prices, free, from Hyperliquid ----------------------------------------------------------------------------
// The coins of today: { PEPE: { name: 'kPEPE', per: 1000, price } }. Small coins are listed per 1,000 pieces (kPEPE).
export function hlCoins(body) {
  const [meta, ctxs] = Array.isArray(body) ? body : [], out = {};
  (meta?.universe || []).forEach((u, i) => {
    const p = Number(ctxs?.[i]?.markPx), k = /^k[A-Z]/.test(u.name);
    if (u.isDelisted || !(p > 0)) return;
    out[k ? u.name.slice(1) : u.name] = { name: u.name, per: k ? 1000 : 1, price: k ? p / 1000 : p };
  });
  return out;
}

const NEAR = 0.01;      // closer than 1% to the price: the side is not clear, the word of the AI stays
const TOO_FAR = 5;      // a support or resistance five times away from the price: a reading fault. Never used for a target
const NONSENSE = 20;    // a price in a sentence 20 times away from the price of its coin: a reading fault
const SIDES = ['support', 'resistance'];
// `prices` holds the price of each coin in the hour of the video, never a later one. Adds `price_then` (or null) and
// `checked`. A support above the price becomes a resistance and the other way round; `said` then keeps the first word.
// A target or an invalidation is never changed and never removed.
export function checkLevels(levels, prices) {
  const out = []; let removed = 0;
  for (const l of levels) {
    const then = prices[l.coin] ?? null;
    if (then === null) { out.push({ ...l, price_then: null, checked: false }); continue; }
    const r = l.price / then, sided = SIDES.includes(l.kind), side = r > 1 ? 'resistance' : 'support';
    if (sided && (r > TOO_FAR || r < 1 / TOO_FAR)) { removed++; continue; }
    const turn = sided && Math.abs(r - 1) > NEAR && l.kind !== side;
    out.push(turn ? { ...l, kind: side, said: l.kind, price_then: then, checked: true } : { ...l, price_then: then, checked: true });
  }
  return { levels: out, removed };
}

// Leaves out the reason of a coin when it names an impossible price ("$0.32" for a coin of $42). Amounts of money
// ("$900K", "$12 billion") are not prices. The coin and its score stay.
export function checkReasons(coins, market) {
  let removed = 0;
  const out = coins.map((c) => {
    const p = market[c.coin]?.price;
    const bad = p && c.reason && [...c.reason.matchAll(/\$\s?(\d[\d,]*(?:\.\d+)?)(?![\d.,]*\d)(\s?(?:[KMBT]\b|thousand|million|billion|trillion))?/gi)]
      .some((m) => { const r = Number(m[1].replace(/,/g, '')) / p; return !m[2] && r > 0 && (r > NONSENSE || r < 1 / NONSENSE); });
    if (bad) removed++;
    return bad ? { ...c, reason: null } : c;
  });
  return { coins: out, removed };
}

const MAX_PRICES = 12;  // price requests per video; the other coins stay "not checked"
const PRICE_WAITS = [2000, 6000];  // a busy or silent price service is asked again after 2 and after 6 seconds
const PRICE_TIMEOUT = 10000;
// Both kinds of answer are lists. An empty list is an answer too ("no price in that hour") and is not asked again.
async function hl(body, waits) {
  for (let i = 0; ; i++) {
    try {
      const res = await fetch('https://api.hyperliquid.xyz/info', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body), signal: AbortSignal.timeout(PRICE_TIMEOUT) });
      const answer = res.ok ? await res.json() : null;
      if (Array.isArray(answer)) return answer;
    } catch { /* asked again below */ }
    if (i >= waits.length) return null;   // no price: the levels stay, marked as not checked
    await new Promise((done) => setTimeout(done, waits[i]));
  }
}

// The opening price of the hour in which the video came out.
async function pricesThen(levels, market, hour, waits) {
  const count = {}, out = {};
  for (const l of levels) if (market[l.coin]) count[l.coin] = (count[l.coin] || 0) + 1;
  const coins = Object.keys(count).sort((a, b) => count[b] - count[a]).slice(0, MAX_PRICES);
  await Promise.all(coins.map(async (c) => {
    const rows = await hl({ type: 'candleSnapshot', req: { coin: market[c].name, interval: '1h', startTime: hour, endTime: hour + H - 1 } }, waits);
    const row = Array.isArray(rows) ? rows.find((x) => x?.t === hour) : null, p = Number(row?.o) / market[c].per;
    if (p > 0) out[c] = p;
  }));
  return out;
}

export async function checkPrices(detail, publishedTs, waits = PRICE_WAITS) {
  const market = hlCoins(await hl({ type: 'metaAndAssetCtxs' }, waits)), hour = Math.floor(publishedTs / H) * H;
  const l = checkLevels(detail.levels, await pricesThen(detail.levels, market, hour, waits)), c = checkReasons(detail.coins, market);
  const dropped = { ...detail.dropped, ...(l.removed && { levels_too_far: l.removed }), ...(c.removed && { reasons_wrong_price: c.removed }) };
  return { ...detail, levels: l.levels, coins: c.coins, dropped, price_source: 'Hyperliquid, opening price of the hour', price_ts: l.levels.some((x) => x.checked) ? hour : null };
}

// ---- one reading per hour at most -----------------------------------------------------------------------------------
// The answer comes in small parts (a stream). Without it the connection stays silent until the whole answer is ready, and
// Cloudflare closes it after about two minutes (error 524, the long evening video of 24 Dec 2026). The notes of the
// thinking phase (includeThoughts) come first, so the first part does not wait for the answer. They are not kept.
const MAX_WAIT = 10 * MIN;  // the hourly run may take 15 minutes; a stop from here is saved as an error

// Errors are saved, so they hold only fixed words from here: never a text of Google, which could repeat a key, the question
// or the address of the video. Everything that is not a Fault gets one general sentence.
class Fault extends Error {}
const known = (v, words) => (words.includes(v) ? v : null);
const GOOGLE_CODES = ['INVALID_ARGUMENT', 'FAILED_PRECONDITION', 'PERMISSION_DENIED', 'UNAUTHENTICATED', 'NOT_FOUND', 'RESOURCE_EXHAUSTED', 'CANCELLED', 'INTERNAL', 'UNAVAILABLE', 'DEADLINE_EXCEEDED'];
const STOPS = ['MAX_TOKENS', 'SAFETY', 'RECITATION', 'LANGUAGE', 'BLOCKLIST', 'PROHIBITED_CONTENT', 'SPII', 'OTHER'];
function googleFault(status, error, body = '') {
  const http = Number.isInteger(status) && status >= 100 && status <= 599 ? status : 'without a number';
  const limit = /PerDay/.test(body) ? 'limit per day' : /PerMinute/.test(body) ? 'limit per minute' : null;
  const fault = new Fault(['Gemini API ' + http, known(error?.status, GOOGLE_CODES), limit].filter(Boolean).join(', '));
  fault.busy = status === 503 || status === 429;
  return fault;
}

// Calls onPart for each part of the stream, wherever the network cuts it.
async function readStream(body, onPart) {
  const reader = body.getReader(), decoder = new TextDecoder();
  let rest = '';
  const take = (event) => {
    const data = event.split(/\r\n|\n|\r/).filter((l) => l.startsWith('data:')).map((l) => l.slice(5)).join('\n').trim();
    if (!data) return;
    let part;
    try { part = JSON.parse(data); } catch { throw new Fault('A part of the answer is broken'); }
    onPart(part);
  };
  for (;;) {
    const { done, value } = await reader.read();
    rest += done ? decoder.decode() : decoder.decode(value, { stream: true });
    // A \r at the end can be the first half of \r\n: it waits for the next piece.
    const events = rest.split(/\r\n\r\n|\n\n|\r\r(?!\n|$)/);
    rest = events.pop();
    events.forEach(take);
    if (done) return take(rest);
  }
}

async function readVideo(env, video, maxWait) {
  const start = Date.now();
  let first = null, answer = '', finish = null;
  try {
    const res = await fetch(`https://generativelanguage.googleapis.com/v1beta/models/${DETAIL_MODEL}:streamGenerateContent?alt=sse`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'x-goog-api-key': env.GEMINI_API_KEY },
      body: JSON.stringify({
        contents: [{ parts: [{ file_data: { file_uri: video.url } }, { text: detailPrompt(video.published_ts) }] }],
        generationConfig: { responseMimeType: 'application/json', thinkingConfig: { includeThoughts: true } },
      }),
      signal: AbortSignal.timeout(maxWait),
    });
    if (!res.ok) {
      const body = await res.text().catch(() => '');
      let error = null;
      try { error = JSON.parse(body)?.error; } catch { /* not JSON, for example "error code: 524" */ }
      throw googleFault(res.status, error, body);
    }
    await readStream(res.body, (part) => {
      if (part?.error) throw googleFault(part.error.code, part.error, JSON.stringify(part.error));
      first ??= Date.now();
      if (part?.promptFeedback?.blockReason) throw new Fault('Gemini refused: ' + (known(part.promptFeedback.blockReason, STOPS) || 'unknown reason'));
      const c = part?.candidates?.[0];
      answer += (c?.content?.parts || []).filter((p) => !p.thought && typeof p.text === 'string').map((p) => p.text).join('');
      finish = c?.finishReason || finish;
    });
    // A stream that ends without "STOP" was cut: half an answer is never saved, even if it can be read.
    if (finish !== 'STOP') throw new Fault(finish ? 'Gemini stopped early: ' + (known(finish, STOPS) || 'unknown reason') : 'The answer was cut off');
  } catch (e) {
    const s = (t) => Math.round((t - start) / 1000) + ' s';
    const why = e instanceof Fault ? e.message : e?.name === 'TimeoutError' ? 'No full answer in time' : 'The connection to Gemini failed';
    const busy = answer === '' && e?.busy === true;   // thoughts are not an answer
    const fault = new Fault(`${busy ? BUSY : ''}${why} [after ${s(Date.now())}, ${first ? 'first part after ' + s(first) : 'nothing had arrived'}]`);
    fault.busy = busy;
    throw fault;
  }
  let raw;
  try { raw = JSON.parse(answer); } catch { throw new Fault('The answer is not valid JSON'); }
  const d = normalizeDetail(raw);
  if (!d) throw new Fault('The answer has no summary or no Bitcoin view');
  return d;
}

// The hourly run: the second reading waits for the first and runs only when the first had nothing to read. So the two
// never use the free limit in the same hour, and the first reading always goes before.
export async function detailAfterFirst(env, first, opts) {
  if (env.FOUFI_DETAIL !== '1') return { status: 'off' };
  return (await first)?.skipped === true ? runFoufiDetail(env, opts) : { status: 'first_reading_busy' };
}

// Off unless the owner sets FOUFI_DETAIL = "1". With the switch off it reads no table and calls nobody.
export async function runFoufiDetail(env, { now = Date.now(), maxWait = MAX_WAIT, waits = PRICE_WAITS } = {}) {
  if (env.FOUFI_DETAIL !== '1' || !env.GEMINI_API_KEY) return { status: 'off' };
  if (await env.DB.prepare("SELECT 1 AS busy FROM foufi_detail WHERE status = 'error' AND error_message LIKE ? AND updated_ts > ? LIMIT 1").bind(BUSY + '%', now - BUSY_WAIT).first()) return { status: 'waiting' };
  // The newest video of the last 72 hours (a holiday or a fault must not lose a video) that the first reading finished at least 30 minutes ago.
  const video = await env.DB.prepare(`SELECT f.video_id, f.published_ts, f.url FROM foufi_digest f LEFT JOIN foufi_detail d ON d.video_id = f.video_id
    WHERE f.published_ts > ? AND f.fetched_ts < ? AND (d.video_id IS NULL OR (d.status <> 'ok' AND d.attempts < ?)) ORDER BY f.published_ts DESC LIMIT 1`)
    .bind(now - 72 * H, now - 30 * MIN, MAX_ATTEMPTS).first();
  if (!video) return { status: 'nothing_to_do' };
  // Counted before the call, so a run that is cut off also uses one of the three attempts.
  // One statement, so of two runs at the same time only one gets the row back and may ask Gemini.
  const mine = await env.DB.prepare(`INSERT INTO foufi_detail (video_id, status, attempts, model, updated_ts) VALUES (?, 'running', 1, ?, ?)
    ON CONFLICT(video_id) DO UPDATE SET status = 'running', attempts = attempts + 1, model = excluded.model, updated_ts = excluded.updated_ts
    WHERE status <> 'ok' AND attempts < ? AND updated_ts < ? RETURNING attempts`)
    .bind(video.video_id, DETAIL_MODEL, now, MAX_ATTEMPTS, now - 30 * MIN).first();
  if (!mine) return { status: 'taken' };
  let status = 'ok', detail = null, error = null, busy = false;
  try {
    detail = await checkPrices(await readVideo(env, video, maxWait), video.published_ts, waits);
  } catch (e) { status = 'error'; detail = null; error = e instanceof Fault ? e.message : 'A fault in our own program'; busy = e?.busy === true; }
  await env.DB.prepare('UPDATE foufi_detail SET status = ?, detail_json = ?, error_message = ?, updated_ts = ?, attempts = attempts - ? WHERE video_id = ?')
    .bind(status, detail && JSON.stringify(detail), error, now, busy ? 1 : 0, video.video_id).run();
  return { status, video_id: video.video_id, error };
}
