// Second reading of a Foufi video: answer checks, price check, switch, attempts and the unchanged first reading.
import { describe, it, expect, vi, afterEach } from 'vitest';
import { readFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { MAX_ATTEMPTS, checkLevels, checkReasons, detailAfterFirst, detailPrompt, hlCoins, normalizeDetail, runFoufiDetail } from '../cpx-foufi-detail.js';

const { DatabaseSync } = createRequire(import.meta.url)('node:sqlite');
const sql = (f) => readFileSync(new URL('../db/' + f, import.meta.url), 'utf8');
const H = 3600000, NOW = Date.UTC(2026, 11, 28, 9, 0);
// Invented answer, not from a real video.
const answer = (over = {}) => ({
  kind: 'morning', summary: 'Example sentence one. Example sentence two.',
  views: [{ frame: 'days', score: -1, reason: 'a', t: '00:10' }, { frame: 'months', score: 1, reason: 'b', t: '1:02:03' }],
  coins: [{ coin: 'eth', score: 1, frame: 'days', reason: 'c', t: '01:00' }],
  markets: [{ name: 'Nasdaq', now: 'up', expects: null, for_crypto: 'up', t: '02:00' }],
  levels: [{ coin: 'BTC', price: 110, kind: 'support', frame: 'days', from: 'said', t: '03:00' }, { coin: 'LTC', price: 0.32, kind: 'support', frame: null, from: 'both', t: '03:10' }],
  conditions: [{ coin: 'BTC', if: 'x', then: 'y', wrong_if: null, t: '04:00' }],
  drivers: [{ type: 'geopolitics', effect: 'up', lasts: 'days', text: 'd', t: '05:00' }],
  events: [{ date: '2027-01-27', text: 'e', t: '06:00' }], indicators: [{ name: 'RSI', text: 'f', t: '07:00' }],
  own_action: null, quotes: [{ fr: 'phrase', t: '08:00' }], unsure: [], ...over });
const HL = [{ universe: [{ name: 'BTC' }, { name: 'LTC' }, { name: 'kPEPE' }, { name: 'OLD', isDelisted: true }] }, [{ markPx: '100' }, { markPx: '40' }, { markPx: '0.004' }, { markPx: '1' }]];

describe('answer checks', () => {
  it('keeps a good answer', () => {
    const d = normalizeDetail(answer());
    expect(d.views.map((v) => [v.frame, v.score])).toEqual([['days', -1], ['months', 1]]);
    expect(d.coins[0]).toMatchObject({ coin: 'ETH', score: 1, t: '01:00' });
    expect(d.dropped).toEqual({});
  });
  it('drops items without a valid time, number or type, and counts them', () => {
    const d = normalizeDetail(answer({
      levels: [{ coin: 'BTC', price: '100', kind: 'support', t: '01:00' }, { coin: 'BTC', price: 100, kind: 'support', t: '01:75' }, { coin: 'BTC', price: 100, kind: 'floor', t: '01:00' }, null],
      drivers: [{ type: 'politics', text: 'x', t: '01:00' }], events: [{ date: 'Wednesday', text: 'x', t: '01:00' }, { date: '2026-02-31', text: 'y', t: '01:00' }] }));
    expect(d.levels).toEqual([]); expect(d.drivers).toEqual([]);
    expect(d.events.map((e) => e.date)).toEqual([null, null]);
    expect(d.dropped).toEqual({ levels: 4, drivers: 1 });
  });
  it('gives no score for a wrong score, and refuses an answer without summary or Bitcoin view', () => {
    expect(normalizeDetail(answer({ coins: [{ coin: 'ETH', score: 7, t: '01:00' }] })).coins[0].score).toBe(null);
    for (const bad of [null, [], 'x', answer({ summary: '' }), answer({ views: [] }), answer({ views: [{ frame: 'days', score: 1.5, t: '01:00' }] })]) expect(normalizeDetail(bad)).toBe(null);
  });
});

describe('price check', () => {
  const prices = { BTC: 100, LTC: 40 };
  it('reads the coin list, with the small coins per 1,000 pieces', () => {
    expect(hlCoins(HL)).toEqual({ BTC: { name: 'BTC', per: 1, price: 100 }, LTC: { name: 'LTC', per: 1, price: 40 }, PEPE: { name: 'kPEPE', per: 1000, price: 0.000004 } });
    expect(hlCoins(null)).toEqual({});
  });
  const check = (coin, price, kind) => checkLevels([{ coin, price, kind }], prices);
  it('turns a level on the wrong side and keeps the first word', () => {
    expect(check('BTC', 110, 'support').levels[0]).toMatchObject({ kind: 'resistance', said: 'support', price_then: 100, checked: true });
    expect(check('BTC', 90, 'resistance').levels[0]).toMatchObject({ kind: 'support', said: 'resistance' });
  });
  it('leaves right, near and target levels alone, also a target or invalidation far away', () => {
    for (const [p, k] of [[90, 'support'], [110, 'resistance'], [100.9, 'support'], [150, 'target'], [80, 'target'], [120, 'invalidation'],
      [900, 'target'], [5, 'target'], [900, 'invalidation'], [5, 'invalidation']]) {
      expect(check('BTC', p, k)).toEqual({ levels: [{ coin: 'BTC', price: p, kind: k, price_then: 100, checked: true }], removed: 0 });
    }
  });
  it('removes an impossible support or resistance and marks an unknown coin as not checked', () => {
    expect(check('LTC', 0.32, 'support')).toEqual({ levels: [], removed: 1 });
    expect(check('LTC', 4000, 'resistance')).toEqual({ levels: [], removed: 1 });
    expect(check('GOLD', 3650, 'resistance').levels[0]).toMatchObject({ price_then: null, checked: false, kind: 'resistance' });
  });
  it('leaves out a sentence with an impossible price, never an amount of money or a possible price', () => {
    const say = (reason, coin = 'LTC') => checkReasons([{ coin, score: 1, reason }], hlCoins(HL)).coins[0];
    expect(say('Testing key support at $0.32.')).toEqual({ coin: 'LTC', score: 1, reason: null });
    expect(say('Heading to $4,000.').reason).toBe(null);
    for (const t of ['ETFs lost $13.7M', '$900K came in', '$12 billion of options', 'Support at $38.5, then $30', 'Could reach $400', 'No price', 'Fell from $1,000 billion', null]) expect(say(t).reason).toBe(t);
    expect(say('Support at $0.32', 'XYZ').reason).toBe('Support at $0.32');
  });
});

describe('the hourly run', () => {
  afterEach(() => vi.unstubAllGlobals());
  const flat = { BTC: '100', LTC: '40' };
  const setup = (reply, candles = (r) => [{ t: r.startTime, o: flat[r.coin] }]) => {
    const db = new DatabaseSync(':memory:');
    db.exec('CREATE TABLE foufi_digest (video_id TEXT PRIMARY KEY, published_ts INTEGER, url TEXT, fetched_ts INTEGER)');
    db.exec(sql('migrations/0004_foufi_detail.sql'));
    const DB = { prepare: (q) => ({ bind: (...a) => ({ first: async () => db.prepare(q).get(...a) ?? null, run: async () => db.prepare(q).run(...a) }) }) };
    const calls = [];
    vi.stubGlobal('fetch', async (url, init) => {
      calls.push([url, init]);
      if (!url.includes('hyperliquid')) return reply();
      const q = JSON.parse(init.body);
      return { ok: true, json: async () => (q.type === 'metaAndAssetCtxs' ? HL : candles(q.req)) };
    });
    const add = (id, published, fetched) => db.prepare('INSERT INTO foufi_digest VALUES (?,?,?,?)').run(id, published, 'https://www.youtube.com/watch?v=' + id, fetched);
    return { db, calls, add, env: { DB, GEMINI_API_KEY: 'dummy', FOUFI_DETAIL: '1' }, row: (id) => db.prepare('SELECT * FROM foufi_detail WHERE video_id=?').get(id) };
  };
  // Google's stream: thinking notes first, then the answer in pieces, then the reason why it ended.
  const part = (p, more = {}) => ({ candidates: [{ content: { parts: [p] }, ...more }] });
  const sse = (parts, end = '\r\n\r\n') => parts.map((p) => 'data: ' + JSON.stringify(p) + end).join('');
  // cut: the network cuts the bytes at any place, also inside a letter such as é.
  const stream = (text, cut = 7) => () => {
    const bytes = new TextEncoder().encode(text);
    return new Response(new ReadableStream({ start(c) { for (let i = 0; i < bytes.length; i += cut) c.enqueue(bytes.slice(i, i + cut)); c.close(); } }), { status: 200 });
  };
  const parts = (text, more = {}) => [part({ thought: true, text: 'thinking {"' }), part({ text: text.slice(0, 40) }), part({ text: text.slice(40) }), part({ text: '' }, { finishReason: 'STOP', ...more })];
  const gemini = (text, more = {}) => stream(sse(parts(text, more)), 997);

  it('does nothing without the switch: no table read, no request', async () => {
    const s = setup(gemini('{}'));
    const DB = { prepare: () => { throw new Error('read'); } };
    for (const v of [undefined, '0', 'true']) expect(await runFoufiDetail({ DB, GEMINI_API_KEY: 'dummy', FOUFI_DETAIL: v }, { now: NOW })).toEqual({ status: 'off' });
    expect(s.calls).toEqual([]);
  });
  it('reads one video, checks the prices, saves it once, and never reads it again', async () => {
    const s = setup(gemini(JSON.stringify(answer())));
    s.add('new', NOW - 2 * H, NOW - H); s.add('older', NOW - 20 * H, NOW - 19 * H);
    expect((await runFoufiDetail(s.env, { now: NOW })).video_id).toBe('new');
    const r = s.row('new'), d = JSON.parse(r.detail_json);
    expect([r.status, r.attempts, d.levels.length, d.levels[0].kind, d.dropped.levels_too_far]).toEqual(['ok', 1, 1, 'resistance', 1]);
    expect(s.calls[0][0]).toMatch(/:streamGenerateContent\?alt=sse$/);
    expect(JSON.parse(s.calls[0][1].body).generationConfig).toEqual({ responseMimeType: 'application/json', thinkingConfig: { includeThoughts: true } });
    expect((await runFoufiDetail(s.env, { now: NOW })).video_id).toBe('older');
    expect(await runFoufiDetail(s.env, { now: NOW })).toEqual({ status: 'nothing_to_do' });
  });
  it('never asks Gemini in an hour in which the first reading worked or failed', async () => {
    const s = setup(gemini(JSON.stringify(answer()))); s.add('v', NOW - 2 * H, NOW - H);
    for (const first of [{ ok: true, status: 'ok' }, { ok: true, status: 'error' }, { ok: false, error: 'YouTube RSS 503' }]) {
      expect(await detailAfterFirst(s.env, Promise.resolve(first), { now: NOW })).toEqual({ status: 'first_reading_busy' });
    }
    expect(s.calls).toEqual([]);
    expect((await detailAfterFirst(s.env, Promise.resolve({ ok: true, skipped: true }), { now: NOW })).status).toBe('ok');
  });
  it('waits 30 minutes after the first reading and leaves old videos alone', async () => {
    const s = setup(gemini(JSON.stringify(answer())));
    s.add('fresh', NOW - H, NOW - 60000); s.add('old', NOW - 73 * H, NOW - 70 * H);
    expect(await runFoufiDetail(s.env, { now: NOW })).toEqual({ status: 'nothing_to_do' });
    expect(s.calls).toEqual([]);
  });
  it('reads a video of the last three days that was missed, for example over a holiday', async () => {
    const s = setup(gemini(JSON.stringify(answer()))); s.add('missed', NOW - 71 * H, NOW - 70 * H);
    expect(await runFoufiDetail(s.env, { now: NOW })).toMatchObject({ status: 'ok', video_id: 'missed' });
  });
  it('puts the answer together wherever the network cuts it, also inside a letter', async () => {
    const text = JSON.stringify(answer({ quotes: [{ fr: 'ça va être très élevé 🚀', t: '08:00' }] }));
    for (const end of ['\n\n', '\r\n\r\n', '\r\r']) for (const cut of [1, 2, 3, 5, 1000000]) {
      const s = setup(stream(': hello' + end + sse(parts(text), end), cut)); s.add('v', NOW - 2 * H, NOW - H);
      expect((await runFoufiDetail(s.env, { now: NOW })).status).toBe('ok');
      expect(JSON.parse(s.row('v').detail_json).quotes[0].fr).toBe('ça va être très élevé 🚀');
      expect(s.row('v').detail_json).not.toContain('thinking');
    }
    // Without the empty line after the last part.
    const s = setup(stream(sse(parts(text)).trimEnd())); s.add('v', NOW - 2 * H, NOW - H);
    expect((await runFoufiDetail(s.env, { now: NOW })).status).toBe('ok');
  });
  it('never saves half an answer and says what happened and when', async () => {
    const all = parts(JSON.stringify(answer()));
    const broken = () => { let n = 0; return new Response(new ReadableStream({ pull(c) { if (n++) c.error(new Error('connection lost')); else c.enqueue(new TextEncoder().encode(sse(all.slice(0, 1)))); } })); };
    for (const [reply, why, used = 1] of [
      [stream(sse(all.slice(0, 3))), /cut off \[after 0 s, first part after 0 s\]/],   // complete text, but no "STOP"
      [stream(sse(all.slice(0, 2))), /cut off/], [stream(''), /cut off .*nothing had arrived/],
      [stream(sse([all[0], { error: { code: 503, message: 'busy' } }])), /^Google is busy: Gemini API 503 \[/, 0],
      [stream(sse([{ promptFeedback: { blockReason: 'SAFETY' } }])), /refused: SAFETY/],
      [stream('data: {"candidates"\n\n'), /broken/], [broken, /^The connection to Gemini failed .*first part/],
      [() => new Response('error code: 524', { status: 524 }), /^Gemini API 524 \[.*nothing had arrived/],
    ]) {
      const s = setup(reply); s.add('v', NOW - 2 * H, NOW - H);
      expect((await runFoufiDetail(s.env, { now: NOW })).status).toBe('error');
      expect(s.row('v')).toMatchObject({ status: 'error', attempts: used, detail_json: null });
      expect(s.row('v').error_message).toMatch(why);
      expect(s.row('v').error_message).not.toContain('dummy');
    }
  });
  it('saves only our own fixed words, never a text of Google', async () => {
    const SECRET = 'AIzaDUMMYSECRET', PROMPT = 'Watch this French crypto video', URL_ = 'youtube.com/watch', all = parts(JSON.stringify(answer()));
    const leak = `${SECRET} ${PROMPT} https://www.${URL_}?v=v`;
    const json = (status, error) => () => new Response(JSON.stringify({ error }), { status });
    const throws = (e) => () => { throw e; };
    for (const [reply, why] of [
      [() => new Response(leak, { status: 500 }), /^Gemini API 500 \[/],
      [json(400, { code: 400, status: 'INVALID_ARGUMENT', message: leak }), /^Gemini API 400, INVALID_ARGUMENT \[/],
      [json(403, { code: 403, status: leak, message: leak }), /^Gemini API 403 \[/],
      [json(429, { status: 'RESOURCE_EXHAUSTED', message: leak, details: [{ quotaId: 'GenerateRequestsPerDayPerProjectPerModel-FreeTier', x: leak }] }), /^Google is busy: Gemini API 429, RESOURCE_EXHAUSTED, limit per day \[/],
      [stream(sse([all[0], { error: { code: 503, status: 'UNAVAILABLE', message: leak } }])), /^Google is busy: Gemini API 503, UNAVAILABLE \[/],
      [stream(sse([{ error: { code: leak, status: leak, message: leak } }])), /^Gemini API without a number \[/],
      [stream(sse([{ promptFeedback: { blockReason: leak } }])), /^Gemini refused: unknown reason \[/],
      [stream(sse(parts(JSON.stringify(answer()), { finishReason: leak }))), /^Gemini stopped early: unknown reason \[/],
      [stream('data: ' + leak + '\n\n'), /^A part of the answer is broken \[/],
      [stream(sse(parts(leak + leak))), /^The answer is not valid JSON$/],
      [throws(new Error(leak)), /^The connection to Gemini failed \[/], [throws(leak), /^The connection to Gemini failed \[/],
    ]) {
      const s = setup(reply); s.env.GEMINI_API_KEY = SECRET; s.add('v', NOW - 2 * H, NOW - H);
      const out = await runFoufiDetail(s.env, { now: NOW }), saved = s.row('v').error_message;
      expect(saved).toMatch(why); expect(out.error).toBe(saved);
      for (const x of [SECRET, PROMPT, URL_]) expect(JSON.stringify([out, s.row('v')])).not.toContain(x);
    }
  });
  it('stops waiting by itself and saves that as an error', async () => {
    const s = setup(() => null); s.add('v', NOW - 2 * H, NOW - H);
    vi.stubGlobal('fetch', async (u, { signal }) => new Response(new ReadableStream({ start(c) { signal.addEventListener('abort', () => c.error(signal.reason)); } })));
    expect(await runFoufiDetail(s.env, { now: NOW, maxWait: 30 })).toMatchObject({ status: 'error', error: expect.stringMatching(/^No full answer in time .*nothing had arrived/) });
    expect(s.row('v').status).toBe('error');
  });
  it('stops after three failed attempts', async () => {
    for (const reply of [() => ({ ok: false, status: 500, text: async () => 'fault' }), gemini('not json'), gemini(JSON.stringify(answer()), { finishReason: 'MAX_TOKENS' })]) {
      const s = setup(reply); s.add('v', NOW - 2 * H, NOW - H);
      for (let i = 0; i < MAX_ATTEMPTS + 2; i++) await runFoufiDetail(s.env, { now: NOW + i * H });
      expect(s.calls.length).toBe(MAX_ATTEMPTS);
      expect(s.row('v')).toMatchObject({ status: 'error', attempts: 3, detail_json: null });
    }
  });
  it('asks Gemini once per hour and three times in all when many runs overlap', async () => {
    const s = setup(() => ({ ok: false, status: 500, text: async () => 'fault' })); s.add('v', NOW - 2 * H, NOW - H);
    for (let h = 0; h < 5; h++) {
      const r = await Promise.all(Array.from({ length: 6 }, () => runFoufiDetail(s.env, { now: NOW + h * H })));
      expect(r.filter((x) => x.status === 'error').length).toBe(h < MAX_ATTEMPTS ? 1 : 0);
      expect(s.calls.length).toBe(Math.min(h + 1, MAX_ATTEMPTS));
    }
    expect(s.row('v').attempts).toBe(MAX_ATTEMPTS);
  });
  it('a busy answer uses no attempt, and all videos wait two hours', async () => {
    for (const status of [503, 429]) {
      let busy = true;
      const s = setup(() => (busy ? { ok: false, status, text: async () => 'busy' } : gemini(JSON.stringify(answer()))())); s.add('v', NOW - 2 * H, NOW - H); s.add('w', NOW - 5 * H, NOW - 4 * H);
      const seen = [];
      for (let h = 0; h < 24; h++) seen.push((await Promise.all([0, 1, 2].map(() => runFoufiDetail(s.env, { now: NOW + h * H })))).map((r) => r.status).filter((x) => x === 'error').length);
      expect([s.calls.length, seen.slice(0, 4), s.row('v').attempts, s.row('w')]).toEqual([12, [1, 0, 1, 0], 0, undefined]);
      expect(s.row('v').error_message).toMatch(/^Google is busy: /);
      busy = false;
      expect((await runFoufiDetail(s.env, { now: NOW + 24 * H, waits: [] })).status).toBe('ok');
      expect(s.row('v')).toMatchObject({ status: 'ok', attempts: 1, error_message: null });
    }
  });
  it('a busy answer never gives back an attempt of another fault, and it ends after three days', async () => {
    let status = 500;
    const s = setup(() => ({ ok: false, status, text: async () => 'x' })); s.add('v', NOW - 2 * H, NOW - H);
    await runFoufiDetail(s.env, { now: NOW }); await runFoufiDetail(s.env, { now: NOW + H });
    status = 503; await runFoufiDetail(s.env, { now: NOW + 2 * H });
    expect(s.row('v').attempts).toBe(2);
    status = 500; expect((await runFoufiDetail(s.env, { now: NOW + 3 * H })).status).toBe('waiting'); await runFoufiDetail(s.env, { now: NOW + 4 * H });
    expect(s.row('v').attempts).toBe(3);
    expect((await runFoufiDetail(s.env, { now: NOW + 5 * H })).status).toBe('nothing_to_do');
    const old = setup(() => ({ ok: false, status: 503, text: async () => 'x' })); old.add('v', NOW - 71 * H, NOW - 70 * H);
    await runFoufiDetail(old.env, { now: NOW });
    expect((await runFoufiDetail(old.env, { now: NOW + 2 * H })).status).toBe('nothing_to_do');
  });
  it('busy inside the stream: no attempt before the first text of the answer, one attempt after it', async () => {
    const part = (p) => ({ candidates: [{ content: { parts: [p] } }] }), thought = part({ text: 'I look at the video.', thought: true }), text = part({ text: '{' });
    for (const code of [503, 429]) for (const [before, used] of [[[], 0], [[thought], 0], [[thought, thought], 0], [[text], 1], [[thought, text], 1]]) {
      const s = setup(stream(sse([...before, { error: { code, status: 'UNAVAILABLE' } }]))); s.add('v', NOW - 2 * H, NOW - H);
      await runFoufiDetail(s.env, { now: NOW });
      const row = s.row('v');
      expect([row.status, row.attempts, row.error_message.startsWith('Google is busy: Gemini API ' + code)]).toEqual(['error', used, !used]);
      expect(row.error_message.includes('nothing had arrived')).toBe(!before.length);
      expect((await runFoufiDetail(s.env, { now: NOW + H })).status).toBe(used ? 'error' : 'waiting');
    }
  });
  it('a good answer is never read again by an overlapping run', async () => {
    const s = setup(gemini(JSON.stringify(answer()))); s.add('v', NOW - 2 * H, NOW - H);
    await Promise.all([runFoufiDetail(s.env, { now: NOW }), runFoufiDetail(s.env, { now: NOW })]);
    expect(s.calls.filter(([u]) => u.includes('generativelanguage')).length).toBe(1);
    expect(s.row('v')).toMatchObject({ status: 'ok', attempts: 1 });
  });
  it('keeps the levels, not checked, when there is no price', async () => {
    const s = setup(gemini(JSON.stringify(answer()))); s.add('v', NOW - 2 * H, NOW - H);
    const f = globalThis.fetch; let asked = 0; vi.stubGlobal('fetch', async (u, i) => { if (u.includes('hyperliquid')) { asked++; throw new Error('down'); } return f(u, i); });
    await runFoufiDetail(s.env, { now: NOW, waits: [1, 1] });
    expect(asked).toBe(3);   // never more than three times
    const d = JSON.parse(s.row('v').detail_json);
    expect(d.levels.map((l) => l.checked)).toEqual([false, false]); expect(d.price_ts).toBe(null);
  });
  it('asks for the prices again when the first request fails', async () => {
    for (const fault of [() => { throw new Error('down'); }, () => ({ ok: false, status: 429 }), () => ({ ok: true, json: async () => { throw new Error('not JSON'); } }), () => ({ ok: true, json: async () => ({ error: 'busy' }) })]) {
      const s = setup(gemini(JSON.stringify(answer()))); s.add('v', NOW - 2 * H, NOW - H);
      const f = globalThis.fetch, seen = {};
      // The first two requests of each kind and coin fail, the third one works.
      vi.stubGlobal('fetch', async (u, i) => { if (!u.includes('hyperliquid')) return f(u, i); seen[i.body] = (seen[i.body] || 0) + 1; return seen[i.body] < 3 ? fault() : f(u, i); });
      expect(await runFoufiDetail(s.env, { now: NOW, waits: [1, 1] })).toMatchObject({ status: 'ok' });
      const d = JSON.parse(s.row('v').detail_json);
      expect(d.levels.map((l) => [l.coin, l.checked])).toEqual([['BTC', true]]); expect(d.dropped.levels_too_far).toBe(1); expect(d.price_ts).toBe(NOW - 2 * H);
      expect(Object.values(seen)).toEqual([3, 3, 3]);
      expect(s.calls.filter(([u]) => !u.includes('hyperliquid')).length).toBe(1);   // Gemini is asked only one time
    }
  });
  it('compares with the price in the hour of the video, not with the price of today', async () => {
    // The price was 120 in the hour of the video and is 100 now: 110 was a correct support.
    const published = NOW - 30 * H + 25 * 60000, asked = [];
    const s = setup(gemini(JSON.stringify(answer())), (r) => { asked.push(r); return [{ t: r.startTime - H, o: '100' }, { t: r.startTime, o: r.coin === 'BTC' ? '120' : '40' }]; });
    s.add('v', published, NOW - H);
    await runFoufiDetail(s.env, { now: NOW });
    const d = JSON.parse(s.row('v').detail_json);
    expect(d.levels[0]).toMatchObject({ coin: 'BTC', price: 110, kind: 'support', price_then: 120, checked: true });
    expect(d.levels[0].said).toBe(undefined);
    expect(d.price_ts).toBe(NOW - 30 * H);
    expect(asked.map((r) => [r.coin, r.startTime])).toEqual([['BTC', NOW - 30 * H], ['LTC', NOW - 30 * H]]);
  });
  it('changes nothing when the past price of the hour is missing, and asks at most 12 past prices', async () => {
    const names = Array.from({ length: 20 }, (_, i) => 'C' + i);
    const s = setup(gemini(JSON.stringify(answer({ levels: names.map((coin) => ({ coin, price: 900, kind: 'support', t: '01:00' })) }))));
    const f = globalThis.fetch; let past = 0;
    vi.stubGlobal('fetch', async (u, i) => {
      const q = u.includes('hyperliquid') && JSON.parse(i.body);
      if (q?.type === 'metaAndAssetCtxs') return { ok: true, json: async () => [{ universe: names.map((name) => ({ name })) }, names.map(() => ({ markPx: '1' }))] };
      if (q) { past++; return { ok: true, json: async () => [] }; }
      return f(u, i);
    });
    s.add('v', NOW - 2 * H, NOW - H); await runFoufiDetail(s.env, { now: NOW });
    const d = JSON.parse(s.row('v').detail_json);
    expect(past).toBe(12); expect(d.levels.length).toBe(20);
    expect(d.levels.every((l) => !l.checked && l.kind === 'support' && l.price_then === null)).toBe(true);
  });
  it('rollback removes only its own table', () => {
    const s = setup(gemini('{}')); s.db.exec(sql('rollback/0004_foufi_detail.sql'));
    expect(s.db.prepare("SELECT name FROM sqlite_master WHERE type='table'").all().map((r) => r.name)).toEqual(['foufi_digest']);
  });
});

it('the question names the date and the rules that the test showed to matter', () => {
  const p = detailPrompt(NOW);
  for (const x of ['2026-12-28', 'Never put politics under "macro"', 'never round, calculate or guess', 'exact French words']) expect(p).toContain(x);
});
