// How good are Hugo's Bitcoin calls? Shadow measurement only: nothing here enters a score, a forecast or the CryptoPredict X feed.
// A call is one stored video with a Bitcoin view above or below 0. It is graded on direction after fixed times, whatever
// horizon he states. It starts when the Worker had read the video, never at publication, so no price is used that was
// already known. Price targets are not graded.
const H = 3600000, DAY = 24 * H;
export const HORIZONS = [1, 7, 30, 90];   // days
const MAX_AGE = 200 * DAY;                // one request of Hyperliquid gives at most 5,000 hourly candles (208 days)
const MAX_GAP = 3 * H;

// Close of the first finished hourly candle that ends at or after t. null if that is not there (yet).
export function priceAt(candles, t, now) {
  const c = candles.find((x) => x.T >= t);
  return c && c.T <= now && c.T - t <= MAX_GAP ? Number(c.c) : null;
}

const tally = (rows) => ({ calls: rows.length, hugo: rows.filter((r) => r.hugo).length,
  alwaysUp: rows.filter((r) => r.alwaysUp).length, momentum: rows.filter((r) => r.momentum).length });

// calls: [{ videoId, start, direction: 1 | -1 }], oldest first. Each number in a tally is the count of right calls.
// momentum = "the price goes on as in the same length of time before the call". independent = calls whose windows do
// not overlap; daily videos with the same view are one bet, not many.
export function grade(calls, candles, now) {
  const graded = calls.map((c) => ({ ...c, results: {} }));
  const horizons = Object.fromEntries(HORIZONS.map((days) => {
    const rows = [], apart = [];
    let free = 0;
    for (const call of graded) {
      const span = days * DAY;
      const entry = priceAt(candles, call.start, now), exit = priceAt(candles, call.start + span, now), before = priceAt(candles, call.start - span, now);
      if (entry === null || exit === null || before === null) continue;
      const went = Math.sign(exit - entry), row = { hugo: went === call.direction, alwaysUp: went === 1, momentum: went !== 0 && went === Math.sign(entry - before) };
      call.results[days] = { movePct: Math.round((exit / entry - 1) * 10000) / 100, right: row.hugo };
      rows.push(row);
      if (call.start >= free) { apart.push(row); free = call.start + span; }
    }
    return [days, { all: tally(rows), independent: tally(apart) }];
  }));
  return { horizons, calls: graded };
}

export async function hugoScore(env, { now = Date.now(), fetchImpl = fetch } = {}) {
  const { results } = await env.DB.prepare(
    "SELECT video_id, published_ts, fetched_ts, summary_json FROM hugo_digest WHERE transcript_status = 'ok' AND published_ts >= ? ORDER BY fetched_ts")
    .bind(now - MAX_AGE).all();
  const calls = results.flatMap((r) => {
    let score = null;
    try { score = JSON.parse(r.summary_json)?.coins?.BTC?.score; } catch { /* one broken row never stops the others */ }
    return Number.isInteger(score) && score !== 0 && Math.abs(score) <= 2
      ? [{ videoId: r.video_id, start: Math.max(r.published_ts || 0, r.fetched_ts), direction: Math.sign(score) }] : [];
  });
  if (!calls.length) return { computedAt: now, ...grade([], [], now) };
  const res = await fetchImpl('https://api.hyperliquid.xyz/info', { method: 'POST', headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ type: 'candleSnapshot', req: { coin: 'BTC', interval: '1h', startTime: Math.max(calls[0].start - 90 * DAY, now - MAX_AGE), endTime: now } }) });
  if (!res.ok) throw new Error('price history ' + res.status);
  const candles = await res.json();
  if (!Array.isArray(candles)) throw new Error('price history not usable');
  return { computedAt: now, ...grade(calls, candles, now) };
}
