import { describe, it, expect } from 'vitest';
import { grade, hugoScore, priceAt } from '../cpx-hugo-score.js';

const H = 3600000, DAY = 24 * H, T0 = Date.UTC(2027, 0, 10);
// Hourly candles: price 100 until T0, then up 1 per day.
const candles = Array.from({ length: 24 * 30 }, (_, i) => { const t = T0 - 10 * DAY + i * H; return { t, T: t + H - 1, c: String(100 + Math.max(0, t - T0) / DAY) }; });
const call = (id, start, direction) => ({ videoId: id, start, direction });

describe('grading of the calls', () => {
  it('takes only finished candles close to the time', () => {
    expect(priceAt(candles, T0, T0 + H)).toBeCloseTo(100, 1);
    expect(priceAt(candles, T0, T0)).toBe(null);                       // not finished
    expect(priceAt(candles, T0 - 20 * DAY, T0)).toBe(null);            // hole before the first candle
  });
  it('counts right calls against both baselines, and overlapping windows once', () => {
    const now = T0 + 5 * DAY;
    const { horizons, calls } = grade([call('a', T0 + DAY, 1), call('b', T0 + DAY + H, -1), call('c', T0 + 3 * DAY, 1)], candles, now);
    expect(horizons[1].all).toEqual({ calls: 3, hugo: 2, alwaysUp: 3, momentum: 3 });
    expect(horizons[1].independent).toEqual({ calls: 2, hugo: 2, alwaysUp: 2, momentum: 2 });
    expect(horizons[7].all.calls).toBe(0);                             // 7 days have not passed
    expect(calls[1].results[1].right).toBe(false);
  });
  it('keeps an old call in the 90-day result', async () => {
    const now = T0, start = now - 150 * DAY;
    const row = { video_id: 'o', published_ts: start, fetched_ts: start, summary_json: JSON.stringify({ coins: { BTC: { score: 1 } } }) };
    const env = { DB: { prepare: () => ({ bind: () => ({ all: async () => ({ results: [row] }) }) }) } };
    // Like Hyperliquid: for each size of candle, only the newest 5,000 are there.
    const fetchImpl = async (u, o) => {
      const { interval, startTime, endTime } = JSON.parse(o.body).req, step = { '1h': H, '4h': 4 * H }[interval], out = [];
      for (let i = Math.max(Math.floor(startTime / step), Math.floor(endTime / step) - 4999); i * step <= endTime; i++) out.push({ t: i * step, T: (i + 1) * step - 1, c: String(i * step / DAY) });
      return new Response(JSON.stringify(out));
    };
    const r = await hugoScore(env, { now, fetchImpl });
    expect(r.horizons[90].all).toMatchObject({ calls: 1, hugo: 1 });
  });
  it('skips a video that a newer one had already replaced when it was read', async () => {
    const row = (published, fetched, score) => ({ video_id: 'v' + published, published_ts: T0 - published * DAY, fetched_ts: T0 - fetched * DAY, summary_json: JSON.stringify({ coins: { BTC: { score } } }) });
    const calls = async (rows) => (await hugoScore({ DB: { prepare: () => ({ bind: () => ({ all: async () => ({ results: rows }) }) }) } },
      { now: T0, fetchImpl: async () => new Response('[]') })).calls.length;
    expect(await calls([row(3, 3, 1), row(6, 2, -1)])).toBe(1);   // the older video was read after a newer one
    expect(await calls([row(3, 3, 0), row(6, 2, -1)])).toBe(0);   // also when the newer one has no direction
    expect(await calls([row(6, 6, -1), row(3, 3, 1)])).toBe(2);   // each was the newest when it was read
  });
  it('starts when the video was read, and leaves out neutral and broken rows', async () => {
    const row = (id, score, fetched) => ({ video_id: id, published_ts: T0, fetched_ts: fetched, summary_json: score === null ? '{broken' : JSON.stringify({ coins: { BTC: { score } } }) });
    const env = { DB: { prepare: () => ({ bind: () => ({ all: async () => ({ results: [row('n', 0, T0), row('x', null, T0), row('u', 2, T0 + 2 * DAY)] }) }) }) } };
    const r = await hugoScore(env, { now: T0 + 5 * DAY, fetchImpl: async () => new Response(JSON.stringify(candles)) });
    expect(r.calls).toHaveLength(1);
    expect(r.calls[0]).toMatchObject({ videoId: 'u', start: T0 + 2 * DAY, direction: 1 });
    expect(r.horizons[1].all.calls).toBe(1);
  });
});
