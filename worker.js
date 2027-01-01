import { handleCryptoPredictContextApi } from './cpx-context-api.js';
import { detailAfterFirst } from './cpx-foufi-detail.js';
import { checkHugoDigest, recentHugo } from './cpx-hugo.js';
import { hugoScore } from './cpx-hugo-score.js';
import { PRIVATE_ROUTES, passkeyGate } from './cpx-passkey.js';
import { CAPTURE, FRED_HEADERS, collectExtra, fredReadDue, lastFredReads, rawTap, storeRaw } from './cpx-raw.js';
// worker.js — Cloudflare Worker backend for CryptoPulse, exclusively.
// Rebuilt clean: every route below is one CryptoPulse's index.html actually
// calls (verified by grepping PULSE_WORKER_URL usage in the live app). Nothing
// else is kept — no unused ETF-flow proxy, no unused headline classifier,
// no leftover routes from other apps that used to share this Worker.
//
// Bindings required (see wrangler.toml): env.AI (Workers AI), env.DB (D1,
// database "sentiment-history").

// ---------- Technical analysis helpers (Ichimoku / moving averages / RSI) ----------
function sma(values, period, endIndex) {
  if (endIndex - period + 1 < 0) return null;
  let sum = 0;
  for (let i = endIndex - period + 1; i <= endIndex; i++) sum += values[i];
  return sum / period;
}

function ichimokuLine(highs, lows, period, endIndex) {
  if (endIndex - period + 1 < 0) return null;
  let hi = -Infinity, lo = Infinity;
  for (let i = endIndex - period + 1; i <= endIndex; i++) {
    if (highs[i] > hi) hi = highs[i];
    if (lows[i] < lo) lo = lows[i];
  }
  return (hi + lo) / 2;
}

function rsi(closes, period, endIndex) {
  if (endIndex - period < 0) return null;
  let gains = 0, losses = 0;
  for (let i = endIndex - period + 1; i <= endIndex; i++) {
    const diff = closes[i] - closes[i - 1];
    if (diff >= 0) gains += diff; else losses -= diff;
  }
  const avgGain = gains / period, avgLoss = losses / period;
  if (avgLoss === 0) return 100;
  return 100 - 100 / (1 + avgGain / avgLoss);
}

// Pure evaluation — takes a closes[] array as input rather than fetching it
// itself. This is what lets CryptoPulse supply its own already-fetched price
// data (proven reliable from a real browser) instead of depending on
// Cloudflare Workers reaching CoinGecko, which is rate-limited (429) on a
// shared-IP basis for Workers traffic — not fixable with headers/params.
async function evaluateTechnicalsFromCloses(env, closes, extended) {
  if (closes.length < 200) throw new Error('Insufficient history (' + closes.length + ' points)');
  const last = closes.length - 1;
  const currentPrice = closes[last];
  const tenkan = ichimokuLine(closes, closes, 9, last);
  const kijun = ichimokuLine(closes, closes, 26, last);
  const ma50 = sma(closes, 50, last);
  const ma100 = sma(closes, 100, last);
  const ma200 = sma(closes, 200, last);
  const rsi14 = rsi(closes, 14, last);

  let snapshot = `Current BTC price: $${currentPrice.toFixed(0)}
Tenkan (9d): $${tenkan?.toFixed(0) ?? 'N/A'} — price ${currentPrice > tenkan ? 'above' : 'below'}
Kijun (26d): $${kijun?.toFixed(0) ?? 'N/A'} — price ${currentPrice > kijun ? 'above' : 'below'}
MA50: $${ma50?.toFixed(0) ?? 'N/A'} — price ${currentPrice > ma50 ? 'above' : 'below'}
MA100: $${ma100?.toFixed(0) ?? 'N/A'} — price ${currentPrice > ma100 ? 'above' : 'below'}
MA200: $${ma200?.toFixed(0) ?? 'N/A'} — price ${currentPrice > ma200 ? 'above' : 'below'}
RSI(14): ${rsi14?.toFixed(1) ?? 'N/A'} (>50 = buyer momentum, <50 = seller momentum)`;

  // Extended indicators — pre-computed client-side by CryptoPulse (not
  // recomputed here, avoiding duplicate logic in two languages). Optional:
  // gracefully omitted from the prompt if not supplied (e.g. an older
  // client, or the GET fallback trigger path).
  if (extended) {
    const fmtPct = (p) => {
      if (!p || p.prob == null) return 'insufficient data';
      const pct = Math.round(p.prob * 100);
      const base = p.baseline != null ? Math.round(p.baseline * 100) : null;
      return `${pct}%${base != null ? ` (baseline ${base}%)` : ''}, n=${p.n}`;
    };
    const lines = [];
    if (extended.macd && extended.macd.histogram != null) {
      lines.push(`MACD: histogram ${extended.macd.histogram > 0 ? 'positive' : 'negative'} (${extended.macd.histogram.toFixed(0)})`);
    }
    if (extended.bollinger && extended.bollinger.upper != null) {
      const pctB = (currentPrice - extended.bollinger.lower) / (extended.bollinger.upper - extended.bollinger.lower);
      lines.push(`Bollinger Bands: price at ${Math.round(pctB * 100)}% of the band (0%=lower, 100%=upper)`);
    }
    if (extended.obv && extended.obv.confirming != null) {
      lines.push(`OBV (60d): ${extended.obv.confirming ? 'confirms' : 'diverges from'} the price trend`);
    }
    if (extended.kumoTwist && extended.kumoTwist.type) {
      lines.push(`Kumo Twist: ${extended.kumoTwist.type} crossover (${extended.kumoTwist.daysAgo}d${extended.kumoTwist.daysAgo < 0 ? ', upcoming' : ' ago'})`);
    }
    if (extended.probRsiExtreme) {
      if (extended.probRsiExtreme.overbought?.n >= 5) lines.push(`History: after RSI>70, price fell back ${fmtPct(extended.probRsiExtreme.overbought)}`);
      if (extended.probRsiExtreme.oversold?.n >= 5) lines.push(`History: after RSI<30, price rose ${fmtPct(extended.probRsiExtreme.oversold)}`);
    }
    if (extended.probSwing) {
      if (extended.probSwing.uptrend?.n >= 5) lines.push(`History: uptrend structure → up in 14d ${fmtPct(extended.probSwing.uptrend)}`);
      if (extended.probSwing.downtrend?.n >= 5) lines.push(`History: downtrend structure → up in 14d ${fmtPct(extended.probSwing.downtrend)}`);
    }
    if (lines.length) snapshot += `\n${lines.join('\n')}`;
  }

  const prompt = `You are a crypto technical analyst in the "Foufi" style (Ichimoku/moving averages/RSI/MACD/Bollinger/OBV analysis).
Here is Bitcoin's current technical state, including real historical probabilities calculated
over the last 365 days (with their baseline reference and sample size n — a small n
is not statistically reliable, mention this if n<10):

${snapshot}

Give a short evaluation (4-5 sentences max) in this style: identify whether price is holding
key levels (Tenkan/Kijun/MA), comment on RSI and MACD, mention the historical probabilities
ONLY if they have a decent sample (n>=10) and a clear gap from their baseline, and conclude with
an overall bias (bullish/bearish/neutral). Never present a low-sample probability as a certainty.
End your response with an exact line in this format:
SCORE: X (where X is an integer from -2 very bearish to +2 very bullish).`;

  const result = await env.AI.run('@cf/meta/llama-3.1-8b-instruct-fast', {
    messages: [{ role: 'user', content: prompt }],
    max_tokens: 450,
  });
  const text = typeof result.response === 'string' ? result.response : JSON.stringify(result.response || '');
  const scoreMatch = text.match(/SCORE:\s*(-?\d+)/);
  const score = scoreMatch ? parseInt(scoreMatch[1], 10) : 0;

  await env.DB.prepare('INSERT INTO technical_eval (ts, evaluation, score) VALUES (?, ?, ?)')
    .bind(Date.now(), text, score).run();
  await env.DB.prepare(
    'DELETE FROM technical_eval WHERE id NOT IN (SELECT id FROM technical_eval ORDER BY ts DESC LIMIT 100)'
  ).run();
}

// Cron wrapper (2x/day, see wrangler.toml) — best-effort automatic path, still
// tries fetching CoinGecko itself (may occasionally hit the shared-IP rate
// limit). The reliable path is CryptoPulse calling POST /run-technical-eval
// with its own closes[] data — this cron is just a background safety net.
async function runTechnicalEvaluation(env) {
  try {
    const res = await fetch('https://api.coingecko.com/api/v3/coins/bitcoin/market_chart?vs_currency=usd&days=250', {
      headers: {
        'User-Agent': 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/124.0.0.0 Safari/537.36',
        'Accept': 'application/json',
      },
    });
    if (!res.ok) throw new Error('CoinGecko market_chart ' + res.status);
    const json = await res.json();
    const closes = (json.prices || []).map(p => p[1]);
    await evaluateTechnicalsFromCloses(env, closes);
  } catch (err) {
    try {
      await env.DB.prepare('INSERT INTO technical_eval (ts, evaluation, score) VALUES (?, ?, ?)')
        .bind(Date.now(), 'ERREUR cron : ' + err.message, null).run();
    } catch (e2) { /* rien de plus à faire */ }
  }
}

// ---------- News RSS proxy (avoids CORS from the browser) ----------
function stripHtml(s) {
  return s.replace(/<[^>]*>/g, ' ').replace(/&[a-z]+;/gi, ' ').replace(/\s+/g, ' ').trim();
}

function parseRssTitles(xml, sourceName) {
  const items = [];
  const itemMatches = xml.match(/<item[\s\S]*?<\/item>/g) || [];
  for (const block of itemMatches) {
    const titleMatch = block.match(/<title>(?:<!\[CDATA\[)?([\s\S]*?)(?:\]\]>)?<\/title>/);
    const descMatch = block.match(/<description>(?:<!\[CDATA\[)?([\s\S]*?)(?:\]\]>)?<\/description>/);
    if (titleMatch) {
      items.push({
        title: titleMatch[1].trim(),
        description: descMatch ? stripHtml(descMatch[1]).slice(0, 400) : '',
        source: sourceName,
      });
    }
    if (items.length >= 15) break;
  }
  return items;
}

// ---------- Trader Analysis: shared data-block builder + prompt rules ----------
// Extracted so BOTH /trader-analysis (fast Llama, constrained purely to
// given numbers) and /trader-analysis-gemini (Gemini, same numbers PLUS
// permission to supplement with its own broader knowledge) work from
// byte-identical data and byte-identical correction rules — genuinely
// comparable independent reads of the same snapshot, not two differently-
// scoped analyses that happen to look similar.
function buildTraderAnalysisDataBlock(data) {
  const fmt = (v, d = 2) => v == null ? 'N/A' : (typeof v === 'number' ? v.toFixed(d) : String(v));
  const sourcesLines = Object.entries(data.sentiment?.sources || {}).map(([k, v]) => `  ${k}: ${v}`).join('\n');
  const corrLines = Object.entries(data.sourceCorrelations?.perSourceCorrelation || data.sourceCorrelations?.perSource || {})
    .map(([k, v]) => `  ${k}: ${fmt(v && typeof v === 'object' ? v.correlation : v)}`).join('\n');
  const t = data.technicals || {};
  const pm = data.probabilityModel || {};
  const btn = data.buyTheNews || {};
  const lc = data.liquidationClusters || null;
  const distPct = (target, live) => (target == null || live == null) ? null : ((target / live - 1) * 100);
  let liqLines = 'Not available this session.';
  if (lc) {
    const distAbove = distPct(lc.nextClusterAbove, lc.livePrice);
    const distBelow = distPct(lc.nextClusterBelow, lc.livePrice);
    const aboveTxt = lc.nextClusterAbove != null
      ? `Next cluster ABOVE: $${fmt(lc.nextClusterAbove, 0)} (${fmt(Math.abs(distAbove), 1)}% higher). Modeled P(reach within ${lc.horizonDays}-day horizon) = ${Math.round((lc.probAbove || 0) * 100)}%. ${lc.calibrationAbove ? `Historically, similar predictions have actually hit ${Math.round(lc.calibrationAbove.empiricalRate * 100)}% of the time (${lc.calibrationAbove.count} comparable past case(s)).` : "Not enough resolved history yet to check this model's accuracy."}`
      : 'No cluster above within range.';
    const belowTxt = lc.nextClusterBelow != null
      ? `Next cluster BELOW: $${fmt(lc.nextClusterBelow, 0)} (${fmt(Math.abs(distBelow), 1)}% lower). Modeled P(reach within ${lc.horizonDays}-day horizon) = ${Math.round((lc.probBelow || 0) * 100)}%. ${lc.calibrationBelow ? `Historically, similar predictions have actually hit ${Math.round(lc.calibrationBelow.empiricalRate * 100)}% of the time (${lc.calibrationBelow.count} comparable past case(s)).` : "Not enough resolved history yet to check this model's accuracy."}`
      : 'No cluster below within range.';
    const crowdTxt = lc.crowded
      ? `${lc.crowdedSide === 'long' ? 'Longs' : 'Shorts'} are crowded today, nearest relevant level about ${fmt(lc.nearestDistPct, 1)}% away.`
      : 'Crowding is balanced today, neither side is more exposed than the other.';
    const monthlyTxt = lc.monthly
      ? `This crowding direction has been dominant in ${lc.monthly.pct}% of the last ${lc.monthly.count} logged reading(s).`
      : 'Not enough logged history yet to say if this crowding direction is new or sustained over time.';
    liqLines = `${aboveTxt}\n${belowTxt}\n${crowdTxt} ${monthlyTxt}`;
  }
  const wa = data.whaleActivity || null;
  let waLines = null;
  if (wa) {
    const c = wa.concentration || {};
    const flagsTxt = (c.flags || []).map(f => f.type === 'concentration'
      ? `${f.count} transfers concentrated at ${f.exchange}`
      : `bidirectional flow at ${f.exchange} (in $${((f.inflowUsd || 0) / 1e6).toFixed(1)}M / out $${((f.outflowUsd || 0) / 1e6).toFixed(1)}M)`
    ).join('; ') || 'none flagged';
    const topTxt = (wa.transfers || []).slice(0, 5).map(tr =>
      `  ${tr.symbol} $${(tr.usd / 1e6).toFixed(1)}M ${tr.direction === 'outflow' ? 'OUT of' : 'INTO'} an exchange (${tr.from} -> ${tr.to})`
    ).join('\n');
    waLines = `Total tracked transfer volume this snapshot: $${((c.totalUsd || 0) / 1e6).toFixed(1)}M${c.highVolume ? ' (above the disclosed high-volume floor)' : ''}.
Pattern flags: ${flagsTxt}.
Largest transfers:
${topTxt || '  (none)'}`;
  }

  const nm = data.nineMagFlags || [];
  const nineMagLines = nm.length ? nm.map(f =>
    `  ${f.sym} (${f.name}) moved ${f.pct >= 0 ? '+' : ''}${fmt(f.pct, 1)}% today.${f.headline ? ` Headline found: "${f.headline}".` : ' No headline found for this move.'}`
  ).join('\n') : null;

  return `PRICE: $${fmt(data.price, 0)}

SENTIMENT - composite: ${fmt(data.sentiment?.composite, 0)}/100
Raw sources:
${sourcesLines || '  (none)'}

SOURCE-VS-BTC CORRELATION (composite: ${fmt(data.sourceCorrelations?.compositeCorrelation)})
${corrLines || '  (none)'}

TECHNICALS
Tenkan: $${fmt(t.tenkan, 0)} - Kijun: $${fmt(t.kijun, 0)} - MA50: $${fmt(t.ma50, 0)} - MA100: $${fmt(t.ma100, 0)} - MA200: $${fmt(t.ma200, 0)}
RSI(14): ${fmt(t.rsi14, 1)}
Ichimoku Cloud: ${t.cloud?.position || 'N/A'} (Senkou A $${fmt(t.cloud?.senkouA, 0)} / B $${fmt(t.cloud?.senkouB, 0)})
Volume: ${t.volume?.trend || 'N/A'}
MA Crossover: ${t.maCrossover?.type ? `${t.maCrossover.type} cross, ${t.maCrossover.daysAgo} day(s) ago` : 'none in window'}
Swing structure: ${t.swingStructure || 'N/A'}
RSI/Price divergence: ${t.divergence?.type || 'none'}

LIQUIDATION CLUSTERS (Hyperliquid-modeled, BTC-focused - only present if the Liquidation tab was visited this session with BTC focused; if absent, do not mention liquidation clusters at all)
${liqLines}

WHALE ACTIVITY (large exchange-flow transfers - only ever present when high current volatility has been detected client-side; if absent, do NOT mention whale activity, volatility being high or low, or speculate about either)
${waLines || 'Not applicable right now - high volatility not currently detected, or whale data not fetched this session.'}

PROBABILITY MODEL (frequency-based, NOT a guess)
${pm.insufficient ? `Insufficient data (${pm.n || 0} matches) - do not state a probability, say so plainly.` : `${Math.round((pm.probUp || 0) * 100)}% of ${pm.n} historically comparable day(s) (bucket ${pm.bucket}-${(pm.bucket || 0) + 20}) saw BTC higher 7 days later.`}

BUY THE NEWS VS PRICED IN
Mechanism 1 (actual vs typical reaction): sentiment shift ${fmt(btn.reaction?.sentimentShift, 1)}, actual move ${fmt(btn.reaction?.actualPriceChange)}%, typical move for similar shifts ${fmt(btn.reaction?.typicalChange)}%. Read: ${btn.reaction?.read || 'insufficient data'}
Mechanism 2 (multi-lag correlation pattern): ${(btn.lagPattern?.corrs || []).map(c => `${c.lag}h=${fmt(c.corr)}`).join(', ') || 'insufficient data'}. Read: ${btn.lagPattern?.read || 'insufficient data'}

REGIME SCORECARD (from the Cycles tab — only present if that tab was visited this session; if absent, do not speculate about it)
${data.regimeScorecard ? `Overall: ${data.regimeScorecard.bullCount}/${data.regimeScorecard.total} bullish, ${data.regimeScorecard.bearCount}/${data.regimeScorecard.total} bearish - ${data.regimeScorecard.overallLabel}
Short-term (days): ${(data.regimeScorecard.shortTerm || []).map(f => `${f.label}=${f.display} (${f.tag})`).join(', ')}
Medium-term (weeks): ${(data.regimeScorecard.midTerm || []).map(f => `${f.label}=${f.display} (${f.tag})`).join(', ')}
Long-term (months+): ${(data.regimeScorecard.longTerm || []).map(f => `${f.label}=${f.display} (${f.tag})`).join(', ')}
EVENT CALENDAR (CONFIDENCE MODIFIER ONLY — this does not vote bullish or bearish, it only affects how much weight to put on the short-term reads above): ${data.regimeScorecard.eventCalendar?.daysUntilFOMC != null ? `FOMC decision in ${data.regimeScorecard.eventCalendar.daysUntilFOMC} day(s).${data.regimeScorecard.eventCalendar.confidenceReduced ? ' This is close enough that short-term reads may just be pre-FOMC positioning, not organic trend — say so explicitly, do not treat this as bullish or bearish.' : ''}` : 'No FOMC date data available.'}` : 'Not available this session.'}

ON-CHAIN VS PRICE (CoinMetrics active addresses, 30d trend, vs BTC price trend over the same window)
${data.onChainDivergence ? `${data.onChainDivergence.label} (on-chain slope ${fmt(data.onChainDivergence.onchainSlope, 4)}, price slope ${fmt(data.onChainDivergence.priceSlope, 4)})` : 'Not available this session.'}

SECTOR ROTATION (BTC's own 30d trend vs Nasdaq's 30d trend, normalized so scale doesn't matter — distinguishes "crypto-specific weakness" from "broad risk-off that's hitting everything")
${data.sectorRotation ? `${data.sectorRotation.label} (BTC trend ${fmt(data.sectorRotation.btcSlope * 100, 3)}%/day, Nasdaq trend ${fmt(data.sectorRotation.nasdaqSlope * 100, 3)}%/day)` : 'Not available this session.'}

TECHNICAL TIMEFRAME ALIGNMENT (50-WEEK EMA — a roughly one-year structural level, distinct from the 50/100/200-DAY technicals above which answer a near-term question)
${data.technicalAlignment ? `${data.technicalAlignment.label} (price $${fmt(data.technicalAlignment.price, 0)} vs 50wk EMA $${fmt(data.technicalAlignment.ema50, 0)})` : 'Not available this session.'}

TOP HEADLINES (individual news items behind the sentiment sources above, ranked by how strongly each one scored — NOT the same as the aggregate source numbers; these are the specific real headlines driving them)
${(data.topHeadlines || []).length ? data.topHeadlines.map(h => `  [${h.category}, score ${fmt(h.score, 0)}] "${h.title}"`).join('\n') : '  (none available this cycle)'}

9 MAGNIFICENT COMPANY MOVES (individual stock moves large enough to trigger a targeted news check — only present when at least one of the 9 tracked companies moved beyond +/-3.5% today; absent means none crossed that threshold this cycle)
${nineMagLines || 'Not applicable — no individual company move crossed the threshold today.'}`;
}
// Shared correction rules — identical for both models. Numbered list kept
// as one string so both prompts interpolate the exact same text rather
// than two hand-maintained copies that could silently drift apart.
const TRADER_ANALYSIS_RULES = `- RSI(14) interpretation: only call it "overbought" if it is ABOVE 70, and only "oversold" if BELOW 30. A value between 50-70 is healthy bullish momentum, NOT overbought — do not mislabel it. Between 30-50 is bearish momentum, NOT oversold.
- US Dollar / USD strength direction: a WEAKENING dollar (or falling rate-hike expectations, or rising rate-cut expectations) is the standard BULLISH signal for BTC and risk assets generally — never state or imply the reverse. A STRENGTHENING dollar (or rising rate-hike expectations) is the bearish/headwind direction. Do not confuse "hike expectations falling" with something bearish — falling hike expectations is itself the bullish case, not a reason for concern.
- If a field says "insufficient data", "N/A", or "Not available": state that plainly ONCE, then move on. Do NOT follow it with a fabricated claim about that same topic (e.g. never say "not available, but it's probably above X" — if it's not available, you have nothing to say about X, full stop).
- Never use the internal labels "Mechanism 1" or "Mechanism 2" in your output — translate them into plain questions instead: mechanism 1 (actual vs. typical reaction) becomes something like "has this already been priced in?"; mechanism 2 (multi-lag correlation) becomes something like "is the effect still unfolding?".
- If a conflict exists between timeframes (short/medium/long-term, or between the regime scorecard's columns), name it explicitly and explain briefly why it might be happening (e.g. crypto-native flows vs. broader macro correlation) rather than just listing both sides.
- Before labeling any Timeframe breakdown outlook (short/medium/long-term), check it against the TECHNICALS section you already described in your own output: if price is trading above Tenkan, Kijun, and the 50-day MA (bullish technical structure) but you are labeling that timeframe bearish anyway, say explicitly what is outweighing the bullish technicals (e.g. sentiment sources pulling the other way, a regime scorecard factor, an overbought/exhaustion read) — never state a directional label that contradicts the technical structure you already described without naming the reason for the disagreement.
- The event calendar (FOMC proximity) is a CONFIDENCE modifier only — it tempers how much weight to put on short-term reads, it is never itself bullish or bearish.
- If sector rotation shows BTC underperforming Nasdaq, say plainly that this looks like capital rotating away from crypto specifically, not generic risk-off.
- LIQUIDATION CLUSTERS, if present, belongs INSIDE the Technicals section (never its own heading) as 1-2 extra plain-language sentences: current price, the nearest cluster above and below with their distance in % and modeled probability of being reached within the stated horizon, and today's crowding read. State the historical hit-rate or "not enough data yet" for calibration, and the monthly persistence or "not enough logged history yet", exactly as given - never guess these when the data says they're unavailable. If LIQUIDATION CLUSTERS says "Not available this session", do not mention liquidation clusters at all.
- WHALE ACTIVITY, if present, ALSO belongs INSIDE the Technicals section (never its own heading), as 1 extra plain-language sentence on what the large-transfer pattern suggests (e.g. exchange outflows read as accumulation/reduced sell-side supply, inflows as potential distribution, bidirectional flow at the same exchange as repositioning/uncertainty) - state only what the transfer directions and flags actually show, never invent a motive. WHALE ACTIVITY only ever appears when high volatility has genuinely been detected - if it says "Not applicable right now", do not mention whale activity, large transfers, or volatility being high or low anywhere in your output.
- Key takeaway must explicitly factor in LIQUIDATION CLUSTERS and WHALE ACTIVITY, when present, if either points to a plausible near-term price impact (e.g. a very close and reasonably probable cluster, or whale flow reinforcing or contradicting the rest of the read) - don't force them in if neither adds anything beyond what's already said elsewhere.
- For the Geopolitical & Macro Drivers section: use ONLY the headlines listed in TOP HEADLINES, verbatim topic (you may paraphrase the headline briefly, do not invent an event not present in that list). Pick the 3 to 5 with the largest |score|. For each, give the headline's topic in a few words and one sentence on why it plausibly matters for BTC (e.g. risk-off/risk-on transmission, inflation/rate-cut expectations, dollar strength, haven demand) — do not assert a causal price move you weren't given data for. If TOP HEADLINES is empty or says "(none available this cycle)", say plainly that no headline-level detail was available this cycle and do not invent any events.
- 9 MAGNIFICENT COMPANY MOVES gets its own short paragraph, always present in your output (even when nothing was flagged — see below). For each flagged company: state its % move and, if a headline was found, name the likely topic in plain words. Only explain a connection to crypto sentiment as far as the OTHER data in this prompt actually supports it (e.g. the 9 Magnificent composite score in SENTIMENT sources moved the same direction around the same time, or SECTOR ROTATION shows a related pattern) — if nothing else in the data connects it, say plainly that the move is noted but no clear crypto-market linkage is visible in what you were given. Never invent a causal story. If the section says "Not applicable," write one sentence saying no individual company move crossed the threshold today — do not skip this paragraph entirely.`;
const TRADER_ANALYSIS_OUTPUT_FORMAT = `OUTPUT FORMAT — plain text, no markdown symbols (no #, **, |, >, since this displays as raw text, not rendered markdown), structured with blank lines between sections exactly like this:

[One or two sentence summary: current price, overall lean, and the single biggest reason why.]

Sentiment & drivers: [2-3 sentences on composite score, which raw sources are pulling it up or down, and what that implies.]

Technicals: [2-3 sentences on RSI/MAs/Ichimoku/divergence/structure, using the correct RSI interpretation above. If LIQUIDATION CLUSTERS data is present, add 1-2 more sentences folding in the nearby modeled clusters, their distance/probability, and today's crowding read - in plain everyday language, not jargon. If WHALE ACTIVITY is present, add 1 more sentence on what the large-transfer pattern suggests.]

Geopolitical & Macro Drivers: [3 to 5 bullet-style lines (use a leading dash, not a markdown bullet), each naming one headline topic from TOP HEADLINES and one sentence on its plausible market impact. If none available, say so plainly in one sentence instead of a list.]

9 Magnificent Watch: [1-3 sentences on any flagged company moves and their headline, explaining the likely connection to crypto sentiment based on the data given, or noting there's no clear data-supported link. If no companies were flagged this cycle, write one sentence saying no individual company move crossed the threshold today.]

Timeframe breakdown:
Short-term (7d): [outlook] - [one-line reason, mention the FOMC confidence caveat here if relevant]
Medium-term (30-50d): [outlook] - [one-line reason]
Long-term: [outlook, or "not enough data yet" if genuinely unavailable] - [one-line reason if available]

Key takeaway: [one sentence synthesizing everything above into the single most useful thing to know right now, explicitly weighing liquidation clusters and/or whale activity when present and relevant.]`;

// ---------- Foufi daily digest: YouTube RSS + unofficial transcript fetch ----------
// TEST-PHASE NOTE: unlike the RSS proxies above (official feeds, stable
// format), this reverse-engineers two undocumented YouTube surfaces the same
// way open-source transcript tools do: the channel RSS (documented-ish,
// stable) for "is there a new video", and the timedtext listing/content
// endpoints (NOT documented, can shift) for the actual transcript. First
// attempt scraped the full watch page for an embedded JSON blob and hit a
// 429 from YouTube — same class of shared-IP rate-limiting already diagnosed
// for CoinGecko in this codebase. Switched to the lighter timedtext
// endpoints below (no full page download) as a cheaper first fix to try
// before assuming this needs the client-side-fetch treatment CoinGecko got.
// Every step fails gracefully into a status string rather than throwing.
function decodeHtmlEntities(s) {
  return s
    .replace(/&amp;/g, '&').replace(/&#39;/g, "'").replace(/&quot;/g, '"')
    .replace(/&lt;/g, '<').replace(/&gt;/g, '>')
    .replace(/&#(\d+);/g, (_, n) => String.fromCharCode(Number(n)));
}

const FOUFI_CHANNEL_ID = 'UCfCMwYqt_OEBvOT4cKq42LQ';
const BROWSER_UA = 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/124.0.0.0 Safari/537.36';

async function fetchLatestFoufiVideo() {
  const res = await fetch(`https://www.youtube.com/feeds/videos.xml?channel_id=${FOUFI_CHANNEL_ID}`, {
    headers: { 'User-Agent': BROWSER_UA },
  });
  if (!res.ok) throw new Error('YouTube RSS ' + res.status);
  const xml = await res.text();
  const entryMatch = xml.match(/<entry>[\s\S]*?<\/entry>/);
  if (!entryMatch) throw new Error('No entries in feed');
  const entry = entryMatch[0];
  const videoId = entry.match(/<yt:videoId>(.*?)<\/yt:videoId>/)?.[1];
  const titleRaw = entry.match(/<title>([\s\S]*?)<\/title>/)?.[1];
  const published = entry.match(/<published>(.*?)<\/published>/)?.[1];
  if (!videoId || !titleRaw) throw new Error('Could not parse feed entry (page format may have changed)');
  return { videoId, title: decodeHtmlEntities(titleRaw.trim()), published, url: `https://www.youtube.com/watch?v=${videoId}` };
}

// Classifies AM vs PM, and weekly/monthly special editions, purely from the
// publish timestamp — deterministic, not asked of Gemini (same principle as
// everywhere else in this app: compute what can be computed, LLM only
// narrates content). Confirmed against a real week of titles (Aug 6, 2026):
// every day has exactly one ~06:00 UTC video (overnight/macro-flavored) and
// one ~17:30-19:30 UTC video (technical/TradFi-flavored) — clean AM/PM
// split on UTC noon. Sunday PM is confirmed as the weekly-close special
// ("Alerte Clôture Hebdo... MM200W", Aug 2). The monthly video has no fixed
// day: "BITCOIN FINI JUILLET" came on Aug 1, "CLÔTURE NOVEMBRE" on Nov 30,
// "CLÔTURE MONTHLY" on Dec 31. The day alone tagged ordinary videos of day 1-2
// and missed the real ones, so an evening video is monthly_close only when it
// is near the month boundary AND its title says so. It wins over weekly_close.
const FOUFI_MONTH_TITLE = /(CL[ÔO]TURE|\bFINIT?)\s+(MENSUELLE|MONTHLY|(DE\s+|D['’])?(JANVIER|F[ÉE]VRIER|MARS|AVRIL|MAI|JUIN|JUILLET|AO[ÛU]T|SEPTEMBRE|OCTOBRE|NOVEMBRE|D[ÉE]CEMBRE)(?![\p{L}]))/iu;
function classifyFoufiVideo(publishedIso, title) {
  if (!publishedIso) return { videoType: null, specialEdition: null };
  const d = new Date(publishedIso);
  const hourUtc = d.getUTCHours();
  const videoType = hourUtc < 12 ? 'morning' : 'evening';
  const dow = d.getUTCDay(); // 0 = Sunday
  const dom = d.getUTCDate();
  const nearBoundary = dom >= 28 || dom <= 2;
  let specialEdition = null;
  if (videoType === 'evening' && nearBoundary && FOUFI_MONTH_TITLE.test((title || '').normalize('NFC'))) specialEdition = 'monthly_close';
  else if (videoType === 'evening' && dow === 0) specialEdition = 'weekly_close';
  return { videoType, specialEdition };
}

// Shared by the /foufi-check route and the daily cron in scheduled() below —
// checks for a new video, hands it to Gemini, stores the result. Never
// throws past this function; errors come back as { ok:false, error } so
// callers (an HTTP response vs. a cron's ctx.waitUntil) can each handle them
// appropriately rather than this function assuming which one is calling.
// QUI-16 WP1 (owner-approved 2026-12-03): normalise the evidence block that Gemini returns with each Foufi summary.
// Pure function (unit-tested). Keeps only well-formed entries; never fabricates. status:
//   ok              at least one quote with a valid timestamp and non-empty French text
//   missing         Gemini returned no evidence object
//   no_valid_quote  evidence present but no usable quote (GLM must treat the digest as unverifiable)
const FOUFI_EVIDENCE_VERSION = 'foufi-evidence-1';
const FOUFI_HORIZONS = ['hours', 'days', 'weeks', 'months', 'unstated'];
const FOUFI_LEVEL_KINDS = ['support', 'resistance', 'target', 'invalidation'];
const FOUFI_COINS = ['BTC', 'ETH', 'SOL', 'LINK', 'HYPE'];
function normalizeFoufiEvidence(raw) {
  // mm:ss or h:mm:ss with every component range-checked (minutes and seconds 0-59, hours 0-23). The video duration is
  // not known here (the RSS feed does not give it), so a timestamp after the end of the video cannot be rejected
  // automatically; the WP2 human check covers that.
  const ts = (t) => {
    if (typeof t !== 'string') return null;
    const m = t.trim().match(/^(?:(\d{1,2}):)?(\d{1,2}):(\d{2})$/);
    if (!m) return null;
    const h = m[1] === undefined ? 0 : Number(m[1]), mi = Number(m[2]), se = Number(m[3]);
    return h <= 23 && mi <= 59 && se <= 59 ? t.trim() : null;
  };
  // Quotes are evidence: never shortened. Text over the limit is rejected (counted in dropped), not truncated.
  // Only surrounding whitespace is removed.
  const txt = (v, max) => typeof v === 'string' && v.trim() && v.trim().length <= max ? v.trim() : null;
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) {
    return { version: FOUFI_EVIDENCE_VERSION, status: 'missing', quotes: [], horizon: 'unstated', horizon_quote: null, price_levels: [], dropped: { quotes: 0, price_levels: 0 } };
  }
  const rq = Array.isArray(raw.quotes) ? raw.quotes : [];
  const quotes = [];
  for (const q of rq) {
    if (quotes.length >= 3) break;
    const t = ts(q?.t), fr = txt(q?.fr, 300);
    if (t && fr) quotes.push({ t, fr, supports: txt(q?.supports, 40) });
  }
  const rl = Array.isArray(raw.price_levels) ? raw.price_levels : [];
  const price_levels = [];
  for (const l of rl) {
    if (price_levels.length >= 6) break;
    const coin = typeof l?.coin === 'string' ? l.coin.trim().toUpperCase() : null;
    const level = typeof l?.level === 'number' ? l.level : Number(l?.level);
    const t = ts(l?.t);   // a level without a valid timestamp cannot be checked against the video: rejected
    if (!FOUFI_COINS.includes(coin) || !Number.isFinite(level) || level <= 0 || !FOUFI_LEVEL_KINDS.includes(l?.kind) || !t) continue;
    price_levels.push({ coin, level, kind: l.kind, t });
  }
  const horizon = FOUFI_HORIZONS.includes(raw.horizon) ? raw.horizon : 'unstated';
  return {
    version: FOUFI_EVIDENCE_VERSION,
    status: quotes.length ? 'ok' : 'no_valid_quote',
    quotes, horizon, horizon_quote: txt(raw.horizon_quote, 300), price_levels,
    dropped: { quotes: rq.length - quotes.length, price_levels: rl.length - price_levels.length },
  };
}

async function checkFoufiDigest(env, { force = false, videoOverride = null, videoObj = null } = {}) {
  if (!env.GEMINI_API_KEY) return { ok: false, error: 'GEMINI_API_KEY not configured on this Worker' };
  try {
    const video = videoObj
      ? videoObj
      : videoOverride
        ? { videoId: videoOverride, title: '(manual video id — RSS lookup skipped)', published: null, url: `https://www.youtube.com/watch?v=${videoOverride}` }
        : await fetchLatestFoufiVideo();

    if (!force) {
      // Only 'ok' (and 'unstructured' — Gemini answered, just not in the
      // expected shape, so retrying won't help) count as "already handled".
      // A prior 'error' (e.g. a transient Gemini 503) must NOT block a
      // retry, or the hourly cron would permanently skip any video that
      // happened to hit a transient failure on its first pass — silently,
      // with no future attempt ever made again.
      const existing = await env.DB.prepare('SELECT video_id, transcript_status FROM foufi_digest WHERE video_id = ?').bind(video.videoId).first();
      if (existing && existing.transcript_status !== 'error') return { ok: true, skipped: true, reason: 'already processed', video };
    }

    const { videoType, specialEdition } = classifyFoufiVideo(video.published, video.title);

    let summaryJson = null, geminiError = null, rawText = null;
    try {
      const prompt = `You are extracting a structured summary from this French-language crypto YouTube video by the analyst "Foufi". Base everything ONLY on what he actually says and shows in the video — do not add outside knowledge, do not speculate beyond what's covered. Use "not addressed in this video" for any topic he doesn't cover, and null for any coin he doesn't mention, rather than inventing content.

Respond in English. Plain text only (no markdown symbols). Follow this exact structure and order:

Market summary: [2-3 sentences: what crypto broadly did today, per Foufi]
Macro economy: [central banks, rates, inflation, FX, geopolitics, or "not addressed in this video"]
Micro economy: [individual company earnings/moves he discussed, or "not addressed in this video"]
TradFi correlation: [how he links crypto to stock indices like the S&P 500/Nasdaq specifically, or "not addressed in this video"]
BTC: [score, see scale below, or "not addressed"] — [one-line reason]
ETH: [same]
SOL: [same]
LINK: [same]
HYPE: [same]

Score scale for each coin: -2 very bearish, -1 bearish, 0 neutral, +1 bullish, +2 very bullish — based on his stated view for THAT coin specifically, not the market overall. Most videos only address BTC and sometimes ETH — leaving the others "not addressed" is the normal, expected case, not a failure.

Dominant short-term driver: [macro, tradfi, micro, or none — see definitions below]
Secondary driver: [same options, or none — only if a second distinct factor was also clearly in play]

These two fields are about what will move price in the NEXT FEW HOURS, not medium-term narratives. Concretely:
- macro = central bank decisions/signals, rate expectations, inflation prints, FX moves, geopolitical shocks (e.g. a surprise Fed comment, a Middle East escalation, a surprise CPI print)
- tradfi = a stock index or broad equity move dragging crypto with it (e.g. S&P 500 hitting a record high, a Nasdaq selloff, an equity-market risk-on/risk-off shift)
- micro = a single company's earnings or stock move creating an immediate ripple (e.g. a specific AI-stock earnings shock, a single liquidation cascade)
- none = no single identifiable short-term catalyst, or the video's tone was driven by pure technical levels
Do NOT use "macro" for adoption, partnership, infrastructure, or regulatory-approval news (e.g. a company acquiring a stablecoin business, an ETF approval) — these are real but they are multi-week stories, not next-few-hours price drivers. Leave both fields "none" rather than force-fitting a story that isn't actually a short-term catalyst.

Major pending catalyst: [only if Foufi specifically names a significant STILL-PENDING legislative, regulatory, or similarly structural event that the market is waiting on — e.g. a named bill working through a legislature, a major pending regulatory decision — give its name and his stated status/lean in one line, e.g. "CLARITY Act: Senate vote delayed, bearish near-term". If he doesn't mention anything like this, or only discusses something that already happened (an approval, a decision already made) rather than something still pending, write "none".]

This is deliberately NOT the same as macro/micro/tradfi above — a still-pending structural catalyst (something the whole market is waiting on, that hasn't resolved yet) is a different kind of thing than a same-day price driver, and deserves its own line so it isn't lost inside general macro commentary. Only ever name ONE such catalyst — the single most significant one he discusses, if any.

Evidence (for later human verification against the video):
- quotes: 1 to 3 short quotes (at most 300 characters each) in which Foufi states his BTC view or the main reason for it. Copy his exact French words as he speaks them: do not translate, do not paraphrase, do not correct his wording. Give the mm:ss timestamp (h:mm:ss for long videos) where each quote starts. If you cannot locate an exact quote with its time, return an empty quotes array. Never invent or reconstruct a quote.
- horizon: the time frame of his BTC view as he states it: "hours", "days", "weeks", "months", or "unstated" if he does not say. In horizon_quote, copy his exact French words that state it, or null.
- price_levels: price levels he names explicitly (up to 6), each with the coin, the number, its kind ("support", "resistance", "target" or "invalidation") and the mm:ss where he says it. Leave out a level if you cannot give its time. Empty array if he names none. Do not compute or infer levels he does not say.

On its own final line, nothing else on it:
FOUFI_JSON: {"market_summary":"...","macro":{"lean":"bullish|bearish|neutral","text":"..."},"micro":{"lean":"bullish|bearish|neutral","text":"..."},"tradfi":{"lean":"bullish|bearish|neutral","text":"..."},"coins":{"BTC":{"score":-2,"note":"..."},"ETH":{"score":null,"note":"not addressed in this video"},"SOL":{"score":null,"note":"..."},"LINK":{"score":null,"note":"..."},"HYPE":{"score":null,"note":"..."}},"dominant_driver":"macro|tradfi|micro|none","secondary_driver":"macro|tradfi|micro|none","major_catalyst":{"name":"...or null","status":"...or null"},"evidence":{"quotes":[{"t":"12:34","fr":"exact French words","supports":"BTC"}],"horizon":"hours|days|weeks|months|unstated","horizon_quote":"exact French words or null","price_levels":[{"coin":"BTC","level":90000,"kind":"support|resistance|target|invalidation","t":"12:34"}]}}`;

      const geminiRes = await fetch(
        `https://generativelanguage.googleapis.com/v1beta/models/gemini-3.6-flash:generateContent`,
        {
          method: 'POST',
          headers: { 'Content-Type': 'application/json', 'x-goog-api-key': env.GEMINI_API_KEY },
          body: JSON.stringify({
            contents: [{
              parts: [
                { text: prompt },
                { file_data: { file_uri: video.url } },
              ],
            }],
          }),
        }
      );
      if (!geminiRes.ok) {
        const errBody = await geminiRes.text();
        throw new Error(`Gemini API ${geminiRes.status}: ${errBody.slice(0, 400)}`);
      }
      const geminiJsonRes = await geminiRes.json();
      const text = geminiJsonRes?.candidates?.[0]?.content?.parts?.[0]?.text;
      if (!text) throw new Error('Empty or unexpected Gemini response shape: ' + JSON.stringify(geminiJsonRes).slice(0, 400));
      rawText = text.trim();
      const match = rawText.match(/FOUFI_JSON:\s*(\{[\s\S]*\})\s*$/);
      if (match) {
        try {
          summaryJson = JSON.parse(match[1]);
          // QUI-16 WP1: normalised, verifiable evidence (quotes with timestamps, horizon, price levels). Additive inside
          // summary_json; it never changes transcript_status, so existing readers are unaffected.
          if (summaryJson && typeof summaryJson === 'object' && !Array.isArray(summaryJson)) summaryJson.evidence = normalizeFoufiEvidence(summaryJson.evidence);
        }
        catch (e) { summaryJson = { raw: rawText, parseError: e.message }; }
      } else {
        summaryJson = { raw: rawText };
      }
    } catch (err) {
      geminiError = err.message;
    }

    // Legacy simple lean, kept for backward compatibility with anything still
    // reading the plain overall_lean column — derived from BTC's score sign
    // since BTC is addressed in essentially every video, unlike the others.
    const btcScore = summaryJson?.coins?.BTC?.score;
    const overallLean = typeof btcScore === 'number' ? (btcScore > 0 ? 'bullish' : btcScore < 0 ? 'bearish' : 'neutral') : null;

    const status = summaryJson && !geminiError && !summaryJson.raw ? 'ok' : (summaryJson?.raw ? 'unstructured' : 'error');
    const now = Date.now();
    await env.DB.prepare(
      'INSERT OR REPLACE INTO foufi_digest (video_id, published_ts, title, url, transcript_status, summary_json, overall_lean, fetched_ts, video_type, special_edition, error_message) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)'
    ).bind(
      video.videoId,
      video.published ? new Date(video.published).getTime() : null,
      video.title,
      video.url,
      status,
      summaryJson ? JSON.stringify(summaryJson) : null,
      overallLean,
      now,
      videoType,
      specialEdition,
      geminiError
    ).run();

    return { ok: true, video, videoType, specialEdition, status, geminiError, summary: summaryJson };
  } catch (err) {
    return { ok: false, error: err.message };
  }
}

// ---------- Telegram ----------
async function sendTelegram(env, text) {
  if (!env.TELEGRAM_BOT_TOKEN || !env.TELEGRAM_CHAT_ID) {
    console.warn('Telegram secrets not configured — alert not sent:', text);
    return { ok: false, detail: 'TELEGRAM_BOT_TOKEN or TELEGRAM_CHAT_ID secret not set on the Worker' };
  }
  try {
    const res = await fetch(`https://api.telegram.org/bot${env.TELEGRAM_BOT_TOKEN}/sendMessage`, {
      method: 'POST', headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ chat_id: env.TELEGRAM_CHAT_ID, text, parse_mode: 'HTML' }),
    });
    const body = await res.text();
    return { ok: res.ok, detail: res.ok ? 'sent' : `Telegram API ${res.status}: ${body}` };
  } catch (err) {
    console.warn('Telegram send failed:', err.message);
    return { ok: false, detail: 'Network error calling Telegram: ' + err.message };
  }
}

// ---------- Weekly cheap-window analysis (ported from CryptoPulse's client-side
// analyzeWeeklyHeatmap, unchanged logic — needs to run here too since the alert
// cron has no browser to ask) ----------
function analyzeWeeklyHeatmap(prices) {
  const weekKey = ts => { const d = new Date(ts); const mon = new Date(d); mon.setDate(d.getDate() - ((d.getDay() + 6) % 7)); return mon.toDateString(); };
  const weekSum = {};
  prices.forEach(([ts, p]) => { const k = weekKey(ts); (weekSum[k] ??= { s: 0, n: 0 }); weekSum[k].s += p; weekSum[k].n++; });
  const weekAvg = {}; Object.keys(weekSum).forEach(k => weekAvg[k] = weekSum[k].s / weekSum[k].n);
  const cellAgg = {}; const weekMin = {};
  prices.forEach(([ts, p]) => {
    const d = new Date(ts), k = weekKey(ts), rel = p / weekAvg[k] - 1;
    const ck = d.getDay() + '-' + Math.floor(d.getHours() / 3); (cellAgg[ck] ??= { s: 0, n: 0 }); cellAgg[ck].s += rel; cellAgg[ck].n++;
    if (!weekMin[k] || p < weekMin[k].p) weekMin[k] = { p, day: d.getDay() };
  });
  let best = null;
  for (let day = 0; day < 7; day++) {
    for (let block = 0; block < 8; block++) {
      const a = cellAgg[day + '-' + block]; const pct = a && a.n ? (a.s / a.n) * 100 : null;
      if (a && a.n >= 8 && (!best || pct < best.pct)) best = { day, block, pct };
    }
  }
  return best;
}

const CG = 'https://api.coingecko.com/api/v3';
const CG_IDS = { BTC: 'bitcoin', ETH: 'ethereum', SOL: 'solana', LINK: 'chainlink', HYPE: 'hyperliquid' };
async function fetchCoinGeckoPrice(sym) {
  const id = CG_IDS[sym]; if (!id) return null;
  const res = await fetch(`${CG}/simple/price?ids=${id}&vs_currencies=usd`, {
    headers: { 'User-Agent': 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/124.0.0.0 Safari/537.36' },
  });
  if (!res.ok) throw new Error('CoinGecko simple/price ' + res.status);
  const json = await res.json();
  return json[id]?.usd ?? null;
}
async function fetchCoinGecko7dAvgAndWindow(sym) {
  const id = CG_IDS[sym]; if (!id) return null;
  const res = await fetch(`${CG}/coins/${id}/market_chart?vs_currency=usd&days=90`, {
    headers: { 'User-Agent': 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/124.0.0.0 Safari/537.36' },
  });
  if (!res.ok) throw new Error('CoinGecko market_chart ' + res.status);
  const json = await res.json();
  const prices = json.prices || [];
  const cutoff = Date.now() - 7 * 86400000;
  const last7d = prices.filter(([ts]) => ts >= cutoff).map(([, p]) => p);
  const avg7d = last7d.length ? last7d.reduce((a, b) => a + b, 0) / last7d.length : null;
  const best = analyzeWeeklyHeatmap(prices);
  return { avg7d, best };
}

// FIX: real bug, confirmed via D1/client inspection -- CryptoPulse's
// embedded PRICE_HISTORY seed data stops at a fixed date (baked in at
// build time), and beyond that every day's price only gets recorded if
// that specific browser happened to open the app that specific day
// (client writes today's price to localStorage on each visit). Any day
// nobody opened the app -- or opened it on a different device -- has no
// entry, and the client's nearest-previous-date fallback silently
// reuses the last known price, frozen, for every missing day. Produces
// exactly what was reported: a flat plateau on the Total Portfolio Value
// chart during real price recovery, because the chart was drawing a
// stale frozen price instead of what the market actually did.
// This endpoint is the real fix: one canonical daily price history,
// server-side, available to any device/session on load -- not dependent
// on which days a particular browser happened to be open.
async function fetchPriceHistoryBackfill(sym) {
  const id = CG_IDS[sym]; if (!id) return null;
  const res = await fetch(`${CG}/coins/${id}/market_chart?vs_currency=usd&days=90&interval=daily`, {
    headers: { 'User-Agent': 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/124.0.0.0 Safari/537.36' },
  });
  if (!res.ok) throw new Error('CoinGecko market_chart ' + res.status);
  const json = await res.json();
  const prices = json.prices || [];
  // One entry per UTC calendar day -- last price seen for that day wins,
  // matching a daily-close convention (consistent with what the embedded
  // PRICE_HISTORY seed data already looks like: one value per date key).
  const byDay = {};
  for (const [ts, price] of prices) {
    const day = new Date(ts).toISOString().slice(0, 10);
    byDay[day] = price; // later entries for the same day overwrite -> last wins
  }
  return byDay;
}

// ---------- Coin-specific catalyst detection — runs alongside the 15-min
// alert cron ----------
// Real gap found and fixed: V2's own regime-anomaly detection already
// catches WHEN a coin is doing something statistically unusual compared to
// its own recent history (confirmed working in real time against a real
// event -- LINK's Standard Chartered $200-by-2030 target, Aug 2026 -- the
// anomaly flag fired within hours of the price actually starting to move,
// with zero news awareness at all) but nothing previously explained WHY.
// Modeled on the existing 9 Magnificent pattern in this file: detect the
// numeric fact first, THEN hand it to a small, honest LLM call with any
// matched headline -- explicitly allowed to say "no clear cause found"
// rather than forcing a connection, same standard as everywhere else in
// this app. V2 only models BTC and LINK -- ETH/SOL/HYPE have no anomaly
// signal to hook into at all, this mechanism can never cover them.
const COIN_KEYWORDS = {
  BTC: [/\bbitcoin\b/i, /\bBTC\b/],
  LINK: [/\bchainlink\b/i, /\bLINK\b/],
};
// FIX: real bug caught before deploy, not after -- this constant already
// existed but was declared INSIDE the main fetch() handler (function-local
// to the 9 Magnificent stock-move logic), invisible to checkCoinCatalysts()
// below, a separate top-level function. Would have thrown a runtime
// ReferenceError the first time the cron actually ran -- node --check only
// validates syntax, not scope, so this needed an explicit second look at
// the declaration's actual indentation, not just a passing syntax check.
// Promoted to genuine top-level scope so both places share one real source
// of truth; the original local declaration below is now removed.
const NINE_MAG_NEWS_THRESHOLD_PCT = 3.5; // 24h move magnitude that triggers a targeted news fetch
async function checkCoinCatalysts(env) {
  for (const coin of ['BTC', 'LINK']) {
    try {
      const table = coin === 'BTC' ? 'predictions' : 'link_predictions';
      const priceTable = coin === 'BTC' ? 'btc_data' : 'link_data';
      const priceField = coin === 'BTC' ? 'btc_price' : 'link_price';

      // Flip detection on the 24h horizon specifically (12h and 24h can
      // disagree on anomaly status at the same timestamp -- picking one
      // horizon avoids an ambiguous "is it anomalous right now" read).
      const { results: recent } = await env.DB.prepare(
        `SELECT ts, is_regime_anomaly FROM ${table} WHERE horizon_hours = 24 ORDER BY ts DESC LIMIT 4`
      ).all();
      if (recent.length < 2) continue;
      const nowAnomalous = recent[0].is_regime_anomaly === 1;
      const wasAnomalousBefore = recent.slice(1).some(r => r.is_regime_anomaly === 1);
      if (!nowAnomalous || wasAnomalousBefore) continue; // only a FRESH flip is worth a check, not sustained or absent

      // Dedup -- skip if already checked this coin within the last 6h, so a
      // flickering flag doesn't trigger repeated Llama calls for the same
      // underlying event.
      const last = await env.DB.prepare(
        'SELECT ts FROM coin_catalyst_log WHERE coin = ? ORDER BY ts DESC LIMIT 1'
      ).bind(coin).first();
      if (last && Date.now() - last.ts < 6 * 3600000) continue;

      // Price move over roughly the last 24h, from the authoritative price
      // table (not derived from the prediction rows themselves). Computed
      // BEFORE the magnitude gate below, since the gate needs it.
      const since = await env.DB.prepare(
        `SELECT ${priceField} as price FROM ${priceTable} WHERE ts >= ? ORDER BY ts ASC LIMIT 1`
      ).bind(Date.now() - 25 * 3600000).first();
      const latest = await env.DB.prepare(
        `SELECT ${priceField} as price FROM ${priceTable} ORDER BY ts DESC LIMIT 1`
      ).first();
      const priceMovePct = (since && latest && since.price) ? ((latest.price - since.price) / since.price) * 100 : null;

      // FIX: real bug, confirmed by checking what this actually logged in
      // the wild after shipping -- is_regime_anomaly measures distance from
      // any historical analog, which is NOT the same thing as "a notable
      // price move." Both real entries logged before this fix were
      // sub-1% BTC noise (-0.5%, -0.3%), while the actual motivating event
      // (LINK's +7% Standard Chartered week) never triggered at all. A
      // statistically novel PATTERN and a market-moving EVENT are different
      // things -- only the latter is worth a news search and a Llama call.
      // Reusing NINE_MAG_NEWS_THRESHOLD_PCT (3.5%) rather than inventing a
      // new number -- same proven bar already used for exactly this
      // "is this move big enough to explain" decision elsewhere in this file.
      if (priceMovePct == null || Math.abs(priceMovePct) < NINE_MAG_NEWS_THRESHOLD_PCT) continue;

      // Targeted search -- crypto + regulatory feeds, the two most likely to
      // carry a coin-specific analyst report, listing, or partnership story.
      const feeds = [
        { url: 'https://cointelegraph.com/rss', name: 'CoinTelegraph' },
        { url: 'https://www.coindesk.com/arc/outboundfeeds/rss/', name: 'CoinDesk' },
        { url: 'https://www.theblock.co/rss.xml', name: 'The Block' },
      ];
      const feedResults = await Promise.allSettled(feeds.map(async f => {
        const res = await fetch(f.url);
        if (!res.ok) throw new Error(f.name + ' ' + res.status);
        return parseRssTitles(await res.text(), f.name);
      }));
      const allItems = feedResults.flatMap(r => r.status === 'fulfilled' ? r.value : []);
      const keywords = COIN_KEYWORDS[coin];
      const matched = allItems.find(item => keywords.some(kw => kw.test(item.title) || kw.test(item.description)));

      let extractedReason = null, verdict = null;
      if (matched) {
        // FIX: real bug, confirmed from actual logged output -- the old
        // open-ended "1-2 plain sentences" prompt let the model hedge both
        // ways in the same breath ("this plausibly explains it... however
        // no clear cause was identified" -- an actual line this produced).
        // Now forces an explicit verdict as a separate, parseable first
        // line, so the two modes (plausible vs unclear) can never blend
        // into one contradictory sentence, and the backend can store a
        // clean boolean-ish verdict instead of re-parsing free prose.
        const prompt = `${coin} moved ${priceMovePct.toFixed(1)}% over roughly the last 24 hours -- large enough that CryptoPulse's own anomaly detector flagged it as unusual vs its recent history (not a prediction, just "this looks different from anything recently seen").

A headline mentioning ${coin} was found in today's news feeds:
"${matched.title}" (${matched.source})
${matched.description ? 'Summary: ' + matched.description : ''}

Respond in exactly this format, two lines, nothing else:
VERDICT: PLAUSIBLE or VERDICT: UNCLEAR
REASON: one sentence

Use PLAUSIBLE only if this headline is a real, specific, known type of price-moving event (an analyst price target, a partnership, an exchange listing, an exploit, a regulatory action) and could plausibly explain a move this size. Use UNCLEAR if the headline is unrelated, too vague, or you're not confident it's the actual cause -- do not write a PLAUSIBLE verdict and then hedge it in the reason, and do not write an UNCLEAR verdict and then argue it plausibly explains the move. Pick one and be consistent with it.`;
        try {
          const result = await env.AI.run('@cf/meta/llama-3.1-8b-instruct-fast', {
            messages: [{ role: 'user', content: prompt }],
            max_tokens: 150,
          });
          const raw = typeof result.response === 'string' ? result.response.trim() : '';
          const verdictMatch = raw.match(/VERDICT:\s*(PLAUSIBLE|UNCLEAR)/i);
          const reasonMatch = raw.match(/REASON:\s*(.+)/i); // no /s flag -- stop at the first line break, matches the "one sentence" instruction rather than greedily capturing any trailing model chatter
          verdict = verdictMatch ? verdictMatch[1].toUpperCase() : null;
          extractedReason = reasonMatch ? reasonMatch[1].trim() : (verdict ? null : raw || null); // fall back to raw text only if the format wasn't followed at all
        } catch (e) {
          extractedReason = null; verdict = null; // best-effort -- a failed explanation shouldn't block logging the raw fact
        }
      }

      await env.DB.prepare(
        'INSERT INTO coin_catalyst_log (ts, coin, price_move_pct, headline_matched, headline_source, extracted_reason, verdict) VALUES (?,?,?,?,?,?,?)'
      ).bind(Date.now(), coin, priceMovePct, matched ? matched.title : null, matched ? matched.source : null, extractedReason, verdict).run();
    } catch (err) {
      // Best-effort per coin -- one coin's check failing (a feed down, a
      // malformed row) should never block the other coin's check.
    }
  }
}

// ---------- Main alert evaluator — runs every 15 minutes ----------
async function evaluateAlerts(env) {
  const now = Date.now();
  const { results: configs } = await env.DB.prepare('SELECT * FROM alert_configs WHERE enabled = 1').all();
  if (!configs.length) return;

  // Latest sentiment/technical/gold/funding reading — as fresh as the last time
  // CryptoPulse was opened, not real-time (this was a deliberate, explicit
  // trade-off, not an oversight — see conversation history).
  const { results: latestRows } = await env.DB.prepare('SELECT * FROM history ORDER BY ts DESC LIMIT 1').all();
  const latest = latestRows[0] || null;
  let sources = {};
  try { sources = latest?.sources_json ? JSON.parse(latest.sources_json) : {}; } catch (e) {}

  const priceCache = {}, radarCache = {};
  async function getPrice(sym) { if (!(sym in priceCache)) priceCache[sym] = await fetchCoinGeckoPrice(sym).catch(() => null); return priceCache[sym]; }
  async function getRadar(sym) { if (!(sym in radarCache)) radarCache[sym] = await fetchCoinGecko7dAvgAndWindow(sym).catch(() => null); return radarCache[sym]; }

  // Returns { hit: bool, detail: string } for a single leaf condition (also used
  // to evaluate each side of a combo). Never throws — a data-fetch failure for
  // one leaf just makes that leaf (and any combo using it) not fire this cycle.
  async function evalCondition(type, p) {
    try {
      if (type === 'price') {
        const price = await getPrice(p.coin); if (price == null) return { hit: false };
        const hit = p.direction === 'above' ? price >= p.value : price <= p.value;
        return { hit, detail: `${p.coin} price $${price.toFixed(2)} (target ${p.direction} $${p.value})` };
      }
      if (type === 'radar_discount') {
        const r = await getRadar(p.coin); if (!r || r.avg7d == null) return { hit: false };
        const price = await getPrice(p.coin); if (price == null) return { hit: false };
        const discount = (price - r.avg7d) / r.avg7d * 100;
        const hit = discount <= -Math.abs(p.discountPct);
        return { hit, detail: `${p.coin} is ${discount.toFixed(2)}% vs 7d avg (price $${price.toFixed(2)})` };
      }
      if (type === 'radar_window') {
        const r = await getRadar(p.coin); if (!r || !r.best) return { hit: false };
        const d = new Date();
        const hit = d.getUTCDay() === r.best.day && Math.floor(d.getUTCHours() / 3) === r.best.block;
        return { hit, detail: `${p.coin} historically-cheapest weekly window is open now` };
      }
      if (type === 'score_threshold') {
        const val = p.metric === 'technical' ? latest?.technical_score : p.metric === 'combined'
          ? (latest?.score != null && latest?.technical_score != null ? (latest.score + latest.technical_score) / 2 : null)
          : latest?.score;
        if (val == null) return { hit: false };
        const hit = p.direction === 'above' ? val >= p.value : val <= p.value;
        return { hit, detail: `${p.metric} score is ${val.toFixed(0)} (target ${p.direction} ${p.value})` };
      }
      if (type === 'gold_regime') {
        const hit = latest?.gold_regime === 'competing-haven';
        return { hit, detail: 'Gold regime flipped to competing-haven (gold rising at BTC\u2019s expense)' };
      }
      if (type === 'funding_spike') {
        const val = sources[p.source]; if (val == null) return { hit: false };
        const hit = p.direction === 'above' ? val >= p.value : val <= p.value;
        return { hit, detail: `${p.source} score is ${val} (target ${p.direction} ${p.value})` };
      }
    } catch (err) { return { hit: false }; }
    return { hit: false };
  }

  for (const cfg of configs) {
    let params; try { params = JSON.parse(cfg.params_json); } catch (e) { continue; }
    // ---- Fire-twice-then-disable: an alert fires once, then at most one
    // follow-up exactly FOLLOWUP_MS later if the condition is STILL true,
    // then auto-disables. Replaces the old indefinite cooldown-repeat model,
    // which would re-fire forever (every cooldown_minutes) for as long as a
    // condition stayed true — e.g. a price alert re-firing hourly for days
    // while price just sat above the target. cooldown_minutes is no longer
    // used for repeat gating; kept in the schema only for backward
    // compatibility with existing rows. ----
    const FOLLOWUP_MS = 4 * 60 * 60 * 1000;
    const fireCount = cfg.fire_count || 0;
    if (fireCount >= 2) continue; // already fired twice — stays disabled until manually re-enabled
    if (fireCount === 1 && cfg.last_fired_ts && now - cfg.last_fired_ts < FOLLOWUP_MS) continue; // waiting out the 4h gap before the follow-up

    let hit = false, detail = '';
    if (cfg.type === 'combo') {
      const [a, b] = params.conditions || [];
      if (!a || !b) continue;
      const ra = await evalCondition(a.type, a.params);
      const rb = await evalCondition(b.type, b.params);
      hit = ra.hit && rb.hit;
      detail = [ra.detail, rb.detail].filter(Boolean).join(' AND ');
    } else {
      const r = await evalCondition(cfg.type, params);
      hit = r.hit; detail = r.detail;
    }

    if (hit) {
      const newCount = fireCount + 1;
      const label = newCount === 1 ? '' : ' (follow-up — this alert is now disabled)';
      const message = `\u26a1 <b>CryptoPulse Alert</b>${label}\n${detail}`;
      const sent = await sendTelegram(env, message);
      const stillEnabled = newCount < 2 ? 1 : 0;
      await env.DB.prepare('UPDATE alert_configs SET last_fired_ts = ?, fire_count = ?, enabled = ? WHERE id = ?').bind(now, newCount, stillEnabled, cfg.id).run();
      await env.DB.prepare('INSERT INTO alert_log (ts, config_id, type, message) VALUES (?, ?, ?, ?)')
        .bind(now, cfg.id, cfg.type, detail + label + (sent.ok ? '' : ' [Telegram: ' + sent.detail + ']')).run();
    }
  }
}

// ---------- FRED (Federal Reserve St. Louis) series config, used by /macro-proxy ----------
// Documented here so the meaning of each `series` param CryptoPulse sends is traceable.
const FRED_SERIES_LABELS = {
  DCOILWTICO: 'WTI Oil',
  DGS10: '10Y Treasury Yield',
  DTWEXBGS: 'US Dollar Index (broad)',
  NASDAQCOM: 'Nasdaq Composite',
  SP500: 'S&P 500',
};

// ---------- Hyperliquid BTC open interest -> V1 composite source "hloi" ----------
// Hyperliquid's public API has no OI history, so the hourly cron stores one
// BTC snapshot per hour (OI in coins, mark price) and /hl-oi scores the last
// 24h from those snapshots. Rule (hloi-v1, a documented heuristic, NOT a
// validated model): the 24h price move sets the direction; OI growth over the
// same 24h raises conviction (new positions behind the move) and OI decline
// lowers it (move driven by closing positions):
//   conviction = clamp(1 + oiChange% / 10, 0.5, 1.5)
//   score      = clamp(50 + 5 * priceChange% * conviction, 0, 100)
// Missing, stale (>2h) or <24h of history is reported as such, never as 50.
const HL_OI_SCORE_VERSION = 'hloi-v1';
const HL_OI_MAX_LATEST_AGE_MS = 2 * 60 * 60 * 1000;
const HL_OI_LOOKBACK_MS = 24 * 60 * 60 * 1000;
const HL_OI_LOOKBACK_TOLERANCE_MS = 90 * 60 * 1000;
const HL_OI_RETENTION_MS = 45 * 24 * 60 * 60 * 1000;

async function ensureHlOiTable(env) {
  await env.DB.prepare(
    'CREATE TABLE IF NOT EXISTS hl_oi_snapshots (ts INTEGER PRIMARY KEY, coin TEXT NOT NULL, open_interest REAL NOT NULL, mark_px REAL NOT NULL)'
  ).run();
}

function parseHlBtcCtx(payload) {
  if (!Array.isArray(payload) || payload.length < 2) throw new Error('unexpected metaAndAssetCtxs shape');
  const [meta, ctxs] = payload;
  const idx = ((meta && meta.universe) || []).findIndex(u => u.name === 'BTC');
  if (idx < 0 || !ctxs[idx]) throw new Error('BTC not in Hyperliquid universe');
  const oi = parseFloat(ctxs[idx].openInterest), px = parseFloat(ctxs[idx].markPx);
  if (!Number.isFinite(oi) || oi <= 0 || !Number.isFinite(px) || px <= 0) throw new Error(`invalid BTC ctx oi=${ctxs[idx].openInterest} px=${ctxs[idx].markPx}`);
  return { open_interest: oi, mark_px: px };
}

async function snapshotHyperliquidOi(env, now = Date.now()) {
  const res = await fetch('https://api.hyperliquid.xyz/info', {
    method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ type: 'metaAndAssetCtxs' }),
  });
  if (!res.ok) throw new Error(`Hyperliquid info HTTP ${res.status}`);
  const { open_interest, mark_px } = parseHlBtcCtx(await res.json());
  await ensureHlOiTable(env);
  const ts = Math.floor(now / 60000) * 60000;
  await env.DB.prepare('INSERT OR IGNORE INTO hl_oi_snapshots (ts, coin, open_interest, mark_px) VALUES (?, ?, ?, ?)')
    .bind(ts, 'BTC', open_interest, mark_px).run();
  await env.DB.prepare('DELETE FROM hl_oi_snapshots WHERE ts < ?').bind(now - HL_OI_RETENTION_MS).run();
  return { ts, open_interest, mark_px };
}

function scoreHlOi(latest, prior) {
  const oiChangePct = (latest.open_interest / prior.open_interest - 1) * 100;
  const priceChangePct = (latest.mark_px / prior.mark_px - 1) * 100;
  const conviction = Math.min(1.5, Math.max(0.5, 1 + oiChangePct / 10));
  const score = Math.min(100, Math.max(0, 50 + 5 * priceChangePct * conviction));
  return { score, oi_change_pct: oiChangePct, price_change_pct: priceChangePct, conviction };
}

async function getHlOiReading(env, now = Date.now()) {
  await ensureHlOiTable(env);
  const latest = await env.DB.prepare('SELECT ts, open_interest, mark_px FROM hl_oi_snapshots ORDER BY ts DESC LIMIT 1').first();
  const base = { ok: true, source: 'hloi', version: HL_OI_SCORE_VERSION };
  if (!latest) return { ...base, status: 'NO_DATA', reason: 'No Hyperliquid OI snapshot stored yet' };
  if (now - latest.ts > HL_OI_MAX_LATEST_AGE_MS) {
    return { ...base, status: 'STALE', latest_ts: latest.ts, reason: `Latest OI snapshot is ${((now - latest.ts) / 3600000).toFixed(1)}h old (>2h)` };
  }
  const target = latest.ts - HL_OI_LOOKBACK_MS;
  const prior = await env.DB.prepare(
    'SELECT ts, open_interest, mark_px FROM hl_oi_snapshots WHERE ts BETWEEN ? AND ? ORDER BY ABS(ts - ?) ASC LIMIT 1'
  ).bind(target - HL_OI_LOOKBACK_TOLERANCE_MS, target + HL_OI_LOOKBACK_TOLERANCE_MS, target).first();
  if (!prior) {
    return { ...base, status: 'INSUFFICIENT_HISTORY', latest_ts: latest.ts, reason: 'No OI snapshot within 90 min of 24h before the latest one yet' };
  }
  return { ...base, status: 'OK', latest_ts: latest.ts, prior_ts: prior.ts, open_interest: latest.open_interest, mark_px: latest.mark_px, ...scoreHlOi(latest, prior) };
}

// ---------- Research-only source snapshots (EXP-028, not in the composite) ----------
// Hourly raw values for candidate sources on the owner's roadmap, so they can
// be evaluated later against forward BTC returns. Never weighted, never read
// by the composite. A failed or malformed fetch stores nothing for that hour.
async function ensureResearchSnapshotTable(env) {
  await env.DB.prepare(
    'CREATE TABLE IF NOT EXISTS research_source_snapshots (ts INTEGER NOT NULL, source TEXT NOT NULL, value REAL NOT NULL, PRIMARY KEY (ts, source))'
  ).run();
}

function parseDeribitDvol(payload) {
  const rows = payload && payload.result && payload.result.data;
  if (!Array.isArray(rows) || !rows.length) throw new Error('Deribit DVOL: no data');
  const last = rows[rows.length - 1];
  const close = Number(last[4]);
  if (!Number.isFinite(close) || close <= 0) throw new Error(`Deribit DVOL: invalid close ${last[4]}`);
  return close;
}

function parseLlamaUsdtSupply(payload) {
  const assets = payload && payload.peggedAssets;
  if (!Array.isArray(assets)) throw new Error('DeFiLlama: no peggedAssets');
  const usdt = assets.find(a => a.symbol === 'USDT' && String(a.id) === '1');
  const v = usdt && usdt.circulating && Number(usdt.circulating.peggedUSD);
  if (!Number.isFinite(v) || v <= 0) throw new Error('DeFiLlama: USDT circulating missing');
  return v;
}

async function snapshotResearchSources(env, now = Date.now()) {
  const ts = Math.floor(now / 3600000) * 3600000;
  const jobs = [
    ['deribit_dvol_btc', async () => {
      const url = `https://www.deribit.com/api/v2/public/get_volatility_index_data?currency=BTC&start_timestamp=${now - 3 * 3600000}&end_timestamp=${now}&resolution=3600`;
      const r = await fetch(url); if (!r.ok) throw new Error(`Deribit HTTP ${r.status}`);
      return parseDeribitDvol(await r.json());
    }],
    ['defillama_usdt_supply', async () => {
      const r = await fetch('https://stablecoins.llama.fi/stablecoins?includePrices=false'); if (!r.ok) throw new Error(`DeFiLlama HTTP ${r.status}`);
      return parseLlamaUsdtSupply(await r.json());
    }],
  ];
  await ensureResearchSnapshotTable(env);
  const out = {};
  for (const [source, fetchValue] of jobs) {
    try {
      const value = await fetchValue();
      await env.DB.prepare('INSERT OR IGNORE INTO research_source_snapshots (ts, source, value) VALUES (?, ?, ?)').bind(ts, source, value).run();
      out[source] = value;
    } catch (e) {
      console.error(`Research snapshot ${source} failed:`, e.message);
      out[source] = null;
    }
  }
  return out;
}

// ---------- Risk Regime Shock -> V1 composite source "riskregime" ----------
// The MARKET component of the Risk Regime Shock research (PulseWorkerV2
// research/risk_regime_shock.py, branch claude/sweet-meitner-66ntx8): a broad,
// abnormal cross-asset move, read from Hyperliquid hourly candles. Rule
// rrs-v1, a documented heuristic, NOT a validated model:
//   - abnormal: an instrument's 6h return lies outside its own trailing 7-day
//     5th-95th percentile (>= 120 of 168 hourly points), as in the research;
//   - shock: >= 3 of the 7 breadth instruments abnormal (research threshold);
//   - direction: the a-priori "classic risk-off" signs (equity down, gold up,
//     copper down, EUR/USD down, 10Y yield down); silver and oil count for
//     breadth only. Each abnormal directional instrument votes risk-off or
//     risk-on; the winning side must be confirmed by >= 2 asset groups;
//   - score = 50 + 40 * (risk-on votes - risk-off votes) / measurable
//     directional instruments, so 10..90; a calm, isolated or mixed market
//     is a real neutral reading (50), not missing data.
// The GDELT geopolitical component and the GEO x MARKET convergence state are
// NOT used: the research found convergence at chance level (verdict
// INSUFFICIENT DATA). Weekend/closed underlying markets, fewer than 5
// measurable breadth instruments, or no fresh closed candle make the reading
// unavailable (excluded from the composite), never a neutral 50. Every input
// is a candle that CLOSED before the scoring hour (no look-ahead).
const RRS_VERSION = 'rrs-v1';
const RRS_HOUR_MS = 60 * 60 * 1000;
const RRS_HORIZON_H = 6;
const RRS_BASELINE_H = 7 * 24;
const RRS_MIN_BASELINE_POINTS = 120;
const RRS_MAX_CANDLE_AGE_MS = 2 * RRS_HOUR_MS;
const RRS_ACTIVE_LOOKBACK_H = 6;
const RRS_ABNORMAL_LO = 5, RRS_ABNORMAL_HI = 95;
const RRS_SHOCK_MIN_BREADTH = 3;
const RRS_MIN_MEASURABLE_BREADTH = 5;
const RRS_MIN_CONFIRMING_GROUPS = 2;
const RRS_SCORE_SPAN = 40;
const RRS_FETCH_HOURS = RRS_BASELINE_H + RRS_HORIZON_H + 12;
const RRS_MAX_READING_AGE_MS = 2 * RRS_HOUR_MS;
const RRS_RETENTION_MS = 45 * 24 * RRS_HOUR_MS;
const RRS_BASKET = [
  { symbol: 'xyz:SP500', label: 'S&P 500', group: 'equity', riskOff: 'down', breadth: true },
  { symbol: 'xyz:XYZ100', label: 'Nasdaq 100', group: 'equity', riskOff: 'down', breadth: false },
  { symbol: 'xyz:GOLD', label: 'Gold', group: 'commodity', riskOff: 'up', breadth: true },
  { symbol: 'xyz:SILVER', label: 'Silver', group: 'commodity', riskOff: null, breadth: true },
  { symbol: 'xyz:COPPER', label: 'Copper', group: 'commodity', riskOff: 'down', breadth: true },
  { symbol: 'xyz:BRENTOIL', label: 'Brent oil', group: 'commodity', riskOff: null, breadth: true },
  { symbol: 'xyz:EUR', label: 'EUR/USD', group: 'fx', riskOff: 'down', breadth: true },
  { symbol: 'para:10Y', label: 'US 10Y yield', group: 'rates', riskOff: 'down', breadth: true },
];

// candleSnapshot rows -> sorted, de-duplicated, validated candles. Throws on a
// malformed payload so a broken response can never become a reading.
function rrsParseCandles(rows) {
  if (!Array.isArray(rows)) throw new Error('candleSnapshot: expected a list');
  const seen = new Set(), out = [];
  for (const r of rows) {
    const c = { t: Number(r && r.t), T: Number(r && r.T), o: Number(r && r.o), h: Number(r && r.h), l: Number(r && r.l), c: Number(r && r.c), v: Number(r && r.v) };
    if (![c.t, c.T, c.o, c.h, c.l, c.c, c.v].every(Number.isFinite) || c.c <= 0 || c.o <= 0 || c.T <= c.t) throw new Error('candleSnapshot: malformed candle');
    if (seen.has(c.t)) continue;
    seen.add(c.t); out.push(c);
  }
  return out.sort((a, b) => a.t - b.t);
}

function rrsPercentileRank(value, history) {
  if (!history.length) return null;
  let below = 0, equal = 0;
  for (const h of history) { if (h < value) below++; else if (h === value) equal++; }
  return Math.round(10000 * (below + 0.5 * equal) / history.length) / 100;
}

// US/CME session approximation used by the research: shut Friday 21:00 to
// Sunday 22:00 UTC (holidays and the daily break not modelled).
function rrsUnderlyingOpen(tsMs) {
  const d = new Date(tsMs), wd = d.getUTCDay(), h = d.getUTCHours() + d.getUTCMinutes() / 60;
  if (wd === 6) return false;
  if (wd === 5 && h >= 21) return false;
  if (wd === 0 && h < 22) return false;
  return true;
}

// Point-in-time features of one instrument at scoringTs: only candles with
// close time T < scoringTs are used.
function rrsInstrumentFeatures(candles, scoringTs) {
  const closed = candles.filter(c => c.T < scoringTs);
  const last = closed[closed.length - 1];
  if (!last) return { status: 'NO_DATA' };
  const out = { last_close_ts: last.T + 1, age_min: Math.round((scoringTs - last.T) / 60000), close: last.c };
  if (scoringTs - last.T > RRS_MAX_CANDLE_AGE_MS) return { ...out, status: 'STALE' };
  const recent = closed.slice(-RRS_ACTIVE_LOOKBACK_H);
  const active = recent.some(c => c.v > 0 || !(c.o === c.h && c.h === c.l && c.l === c.c));
  if (!active) return { ...out, status: 'INACTIVE' };
  const byT = new Map(closed.map(c => [c.T, c.c]));
  const ret = (c) => { const p = byT.get(c.T - RRS_HORIZON_H * RRS_HOUR_MS); return p ? (c.c / p - 1) * 100 : null; };
  const r = ret(last);
  if (r == null) return { ...out, status: 'INSUFFICIENT_HISTORY' };
  const base = [];
  for (const c of closed) if (c.T < last.T && c.T > last.T - RRS_BASELINE_H * RRS_HOUR_MS) { const v = ret(c); if (v != null) base.push(v); }
  if (base.length < RRS_MIN_BASELINE_POINTS) return { ...out, status: 'INSUFFICIENT_HISTORY', ret_6h: r, baseline_points: base.length };
  const pct = rrsPercentileRank(r, base);
  const abnormal = pct <= RRS_ABNORMAL_LO ? 'down' : pct >= RRS_ABNORMAL_HI ? 'up' : null;
  return { ...out, status: 'OK', ret_6h: Math.round(r * 10000) / 10000, pct_6h: pct, baseline_points: base.length, abnormal };
}

// feats: { symbol: features } -> the rrs-v1 reading (pure, deterministic).
function scoreRiskRegime(feats, scoringTs) {
  const inputs = RRS_BASKET.map(b => {
    const f = feats[b.symbol] || { status: 'NO_DATA' };
    let vote = null;
    if (f.status === 'OK' && f.abnormal && b.riskOff) vote = f.abnormal === b.riskOff ? 'risk_off' : 'risk_on';
    return { symbol: b.symbol, label: b.label, group: b.group, risk_off_direction: b.riskOff, breadth: b.breadth, ...f, vote };
  });
  const base = { source: 'riskregime', version: RRS_VERSION, scoring_ts: scoringTs, underlying_open: rrsUnderlyingOpen(scoringTs), inputs };
  const breadthOk = inputs.filter(i => i.breadth && i.status === 'OK');
  const rejected = inputs.filter(i => i.status !== 'OK').map(i => `${i.label}: ${i.status}`);
  if (!base.underlying_open) {
    return { ...base, status: 'MARKETS_CLOSED', regime: null, rejected, reason: 'Underlying markets are shut (Fri 21:00 to Sun 22:00 UTC); Hyperliquid weekend prices are not the underlying market' };
  }
  if (breadthOk.length < RRS_MIN_MEASURABLE_BREADTH) {
    return { ...base, status: 'INSUFFICIENT_DATA', regime: null, rejected, reason: `Only ${breadthOk.length} of 7 breadth instruments measurable (need ${RRS_MIN_MEASURABLE_BREADTH})` };
  }
  const directional = inputs.filter(i => i.status === 'OK' && i.risk_off_direction);
  const breadth = breadthOk.filter(i => i.abnormal).length;
  const off = directional.filter(i => i.vote === 'risk_off'), on = directional.filter(i => i.vote === 'risk_on');
  const groupsOf = (xs) => [...new Set(xs.map(i => i.group))];
  const counts = { breadth_abnormal: breadth, breadth_measurable: breadthOk.length, directional_measurable: directional.length,
    risk_off_votes: off.length, risk_on_votes: on.length, risk_off_groups: groupsOf(off), risk_on_groups: groupsOf(on) };
  const describe = (xs) => xs.map(i => `${i.label} ${i.abnormal} (${i.pct_6h}th pct)`).join(', ');
  const ok = (score, regime, explanation) => ({ ...base, status: 'OK', score, regime, explanation, counts, rejected });
  if (breadth < RRS_SHOCK_MIN_BREADTH) {
    return ok(50, breadth === 0 ? 'CALM' : 'ISOLATED',
      breadth === 0 ? 'No basket instrument is outside its normal 6h range: no cross-asset regime shock.'
        : `${breadth} of ${breadthOk.length} instruments abnormal (need ${RRS_SHOCK_MIN_BREADTH} for a shock): isolated moves, not a regime shock.`);
  }
  const net = on.length - off.length;
  const winners = net > 0 ? on : off;
  if (net === 0 || groupsOf(winners).length < RRS_MIN_CONFIRMING_GROUPS) {
    return ok(50, net === 0 ? 'MIXED' : 'UNCONFIRMED',
      net === 0 ? `Broad abnormal moves (${breadth} instruments) but risk-off and risk-on votes cancel (${off.length} vs ${on.length}): contradictory regime.`
        : `Broad abnormal moves (${breadth} instruments) but the ${net > 0 ? 'risk-on' : 'risk-off'} side is confirmed by only one asset group.`);
  }
  const score = Math.round((50 + RRS_SCORE_SPAN * net / directional.length) * 10) / 10;
  return ok(score, net > 0 ? 'RISK_ON_SHOCK' : 'RISK_OFF_SHOCK',
    `${net > 0 ? 'Risk-on' : 'Risk-off'} cross-asset shock: ${breadth} of ${breadthOk.length} instruments abnormal; ${net > 0 ? 'risk-on' : 'risk-off'} votes ${winners.length} vs ${(net > 0 ? off : on).length} across ${groupsOf(winners).join(', ')} (${describe(winners)}).`);
}

async function rrsFetchCandles(symbol, scoringTs) {
  const res = await fetch('https://api.hyperliquid.xyz/info', {
    method: 'POST', headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ type: 'candleSnapshot', req: { coin: symbol, interval: '1h', startTime: scoringTs - RRS_FETCH_HOURS * RRS_HOUR_MS, endTime: scoringTs } }),
  });
  if (!res.ok) throw new Error(`Hyperliquid candleSnapshot ${symbol} HTTP ${res.status}`);
  return rrsParseCandles(await res.json());
}

async function ensureRiskRegimeTable(env) {
  await env.DB.prepare(
    'CREATE TABLE IF NOT EXISTS risk_regime_readings (ts INTEGER PRIMARY KEY, version TEXT NOT NULL, status TEXT NOT NULL, score REAL, regime TEXT, reading_json TEXT NOT NULL, generated_ts INTEGER NOT NULL)'
  ).run();
}

// Scores the current hour (inputs: candles closed before the top of the hour)
// and stores it once per hour: INSERT OR IGNORE on the hour key, so repeated
// cron runs or concurrent page loads never create duplicates.
async function computeRiskRegimeReading(env, now = Date.now()) {
  const scoringTs = Math.floor(now / RRS_HOUR_MS) * RRS_HOUR_MS;
  const feats = {};
  await Promise.all(RRS_BASKET.map(async (b) => {
    try { feats[b.symbol] = rrsInstrumentFeatures(await rrsFetchCandles(b.symbol, scoringTs), scoringTs); }
    catch (e) { feats[b.symbol] = { status: 'ERROR', error: String(e.message || e).slice(0, 160) }; }
  }));
  const reading = { ...scoreRiskRegime(feats, scoringTs), generated_ts: now };
  await ensureRiskRegimeTable(env);
  await env.DB.prepare('INSERT OR IGNORE INTO risk_regime_readings (ts, version, status, score, regime, reading_json, generated_ts) VALUES (?, ?, ?, ?, ?, ?, ?)')
    .bind(scoringTs, RRS_VERSION, reading.status, reading.status === 'OK' ? reading.score : null, reading.regime, JSON.stringify(reading), now).run();
  await env.DB.prepare('DELETE FROM risk_regime_readings WHERE ts < ?').bind(now - RRS_RETENTION_MS).run();
  return reading;
}

// GET /risk-regime: the stored reading for the current hour (scored and stored
// first if this hour has none yet), plus optional recent history. A reading
// older than 2h (e.g. collection failing) is STALE and carries no score.
async function getRiskRegimeReading(env, now = Date.now(), historyHours = 0) {
  await ensureRiskRegimeTable(env);
  const hourTs = Math.floor(now / RRS_HOUR_MS) * RRS_HOUR_MS;
  let row = await env.DB.prepare('SELECT ts, reading_json FROM risk_regime_readings ORDER BY ts DESC LIMIT 1').first();
  let computeError = null;
  if (!row || row.ts < hourTs) {
    try { await computeRiskRegimeReading(env, now); } catch (e) { computeError = String(e.message || e).slice(0, 200); }
    row = await env.DB.prepare('SELECT ts, reading_json FROM risk_regime_readings ORDER BY ts DESC LIMIT 1').first();
  }
  let out;
  if (!row) out = { ok: true, source: 'riskregime', version: RRS_VERSION, status: 'NO_DATA', reason: computeError || 'No reading stored yet' };
  else {
    const reading = JSON.parse(row.reading_json);
    out = now - row.ts > RRS_MAX_READING_AGE_MS
      ? { ok: true, source: 'riskregime', version: reading.version, status: 'STALE', scoring_ts: row.ts, reason: `Latest reading is ${((now - row.ts) / RRS_HOUR_MS).toFixed(1)}h old (>2h)${computeError ? `; refresh failed: ${computeError}` : ''}` }
      : { ok: true, ...reading };
  }
  if (historyHours > 0) {
    const h = await env.DB.prepare('SELECT ts, status, score, regime FROM risk_regime_readings WHERE ts >= ? ORDER BY ts ASC')
      .bind(hourTs - Math.min(historyHours, 24 * 14) * RRS_HOUR_MS).all();
    out.history = (h && h.results) || [];
  }
  return out;
}

// ---------- V1 sentiment-weight adaptation (SHADOW MODE) ----------
// Bounded, audited proposals for the V1 composite's source weights, based on
// each source's measured INCREMENTAL value: the composite's directional hit
// rate on the next-24h BTC move with vs without that source, on the same
// samples (so a redundant source scores ~0). Nothing here changes the live
// composite: proposals are recorded with their evidence, and only the owner
// can apply them through V1 Settings (existing per-browser overrides; "Reset
// to defaults" is the rollback). Each proposal is later scored ONLY on data
// that arrived after it was made (out of sample) against the unchanged
// default weights. The defaults below mirror CryptoPulse/index.html
// COMPOSITE_SOURCES_DEFAULTS at the version named here.
const SENTIMENT_DEFAULT_WEIGHTS_VERSION = '2026-12-17-btc-30d-reweight';
const SENTIMENT_DEFAULT_WEIGHTS = {
  fng: [13.48651349, 1.0], funding: [15.58441558, 1.0], longshort: [8.3916084, 0.5], global: [6, 1.0],
  cryptonews: [10.27543884, 0.7], macrogeo: [7.70657913, 0.7], geopolitics: [6.32700633, 0.6],
  regulatory: [7.15950717, 0.6], sosovalue: [16.26944484, 0.7], onchain: [8.3916084, 0.5], oil: [2.83050283, 0.6],
  yield10y: [4.66200467, 0.6], usd: [6.4935065, 0.6], nasdaq: [5.28043386, 0.7], sp500: [4.995005, 0.7],
  ninemag: [4.4955045, 0.6], foufi: [6, 0.4], etfflows: [10.86413586, 0.8], hypefunding: [2.997003, 0.4],
  gold: [2.7972028, 0.5], strc: [2.56885971, 0.35], hloi: [4, 0.3], riskregime: [4, 0.3],
};
const WEIGHT_ADAPT_POLICY = {
  mode: 'shadow', minFactor: 0.5, maxFactor: 1.5, maxStepPct: 10, maxSharePct: 20,
  minSamples: 30, minDeltaPts: 2, sampleSpacingHours: 6, horizonHours: 24, toleranceHours: 2,
};

async function ensureWeightAdaptationTable(env) {
  await env.DB.prepare(
    `CREATE TABLE IF NOT EXISTS sentiment_weight_adaptation (
       run_ts INTEGER PRIMARY KEY, mode TEXT NOT NULL, defaults_version TEXT NOT NULL, policy_json TEXT NOT NULL,
       prev_weights_json TEXT NOT NULL, new_weights_json TEXT NOT NULL, evidence_json TEXT NOT NULL,
       reason TEXT NOT NULL, n_samples INTEGER NOT NULL, changed INTEGER NOT NULL)`
  ).run();
}

// rows: [{ts, btc_price, sources}] -> one sample per spacing window with the
// BTC return over the following horizon (nearest row within tolerance).
function buildAdaptationSamples(rows, policy = WEIGHT_ADAPT_POLICY) {
  const H = 3600000, sorted = rows.filter(r => r.btc_price > 0 && r.sources).sort((a, b) => a.ts - b.ts);
  const out = []; let lastTs = -Infinity, j = 0;
  for (const r of sorted) {
    if (r.ts - lastTs < policy.sampleSpacingHours * H) continue;
    const target = r.ts + policy.horizonHours * H;
    while (j < sorted.length - 1 && sorted[j].ts < target) j++;
    const cands = [sorted[j - 1], sorted[j]].filter(x => x && Math.abs(x.ts - target) <= policy.toleranceHours * H);
    if (!cands.length) continue;
    const fwd = cands.sort((a, b) => Math.abs(a.ts - target) - Math.abs(b.ts - target))[0];
    out.push({ ts: r.ts, sources: r.sources, fwdReturn: fwd.btc_price / r.btc_price - 1 });
    lastTs = r.ts;
  }
  return out;
}

// Same arithmetic as V1's computeComposite (weight x confidence over the
// sources present), without the Foufi driver boost.
function compositeFrom(sources, weights, exclude = null) {
  let num = 0, den = 0;
  for (const [id, v] of Object.entries(sources)) {
    if (id === exclude || !weights[id] || typeof v !== 'number' || !Number.isFinite(v)) continue;
    const w = weights[id][0] * weights[id][1]; num += v * w; den += w;
  }
  return den > 0 ? num / den : null;
}

function hitRate(samples, weights, exclude = null) {
  let hits = 0, n = 0;
  for (const s of samples) {
    const c = compositeFrom(s.sources, weights, exclude);
    // Neutral (within float noise of 50) makes no directional call.
    if (c == null || Math.abs(c - 50) < 1e-9 || s.fwdReturn === 0) continue;
    n++; if ((c > 50) === (s.fwdReturn > 0)) hits++;
  }
  return { n, hitPct: n ? (hits / n) * 100 : null };
}

function effectiveShares(weights) {
  const tot = Object.values(weights).reduce((a, [w, c]) => a + w * c, 0) || 1;
  return Object.fromEntries(Object.entries(weights).map(([id, [w, c]]) => [id, (w * c / tot) * 100]));
}

// One bounded step from `current` given the samples. Returns the proposal and
// per-source evidence; never moves outside [min,max]xdefault, never more than
// maxStepPct per run, never above maxSharePct effective share.
function proposeWeights(samples, current, defaults = SENTIMENT_DEFAULT_WEIGHTS, policy = WEIGHT_ADAPT_POLICY) {
  const evidence = {};
  const next = Object.fromEntries(Object.entries(current).map(([k, v]) => [k, [...v]]));
  for (const id of Object.keys(defaults)) {
    const withIt = samples.filter(s => typeof s.sources[id] === 'number');
    if (withIt.length < policy.minSamples) {
      evidence[id] = { samples: withIt.length, decision: 'insufficient_samples' };
      continue;
    }
    const full = hitRate(withIt, current), without = hitRate(withIt, current, id);
    const delta = full.hitPct != null && without.hitPct != null ? full.hitPct - without.hitPct : null;
    const e = { samples: withIt.length, hit_with: full.hitPct, hit_without: without.hitPct, delta_pts: delta };
    if (delta == null || Math.abs(delta) < policy.minDeltaPts) { evidence[id] = { ...e, decision: 'no_change' }; continue; }
    const step = Math.sign(delta) * Math.min(policy.maxStepPct, Math.abs(delta)) / 100;
    const [dw] = defaults[id];
    // Rounding to 2 decimals goes toward the current weight and the bounds round inward, so with fractional
    // defaults the result still never exceeds maxStepPct nor leaves [min,max]xdefault.
    const raw = current[id][0] * (1 + step) * 100;
    const lo = Math.ceil(dw * policy.minFactor * 100) / 100, hi = Math.floor(dw * policy.maxFactor * 100) / 100;
    next[id][0] = Math.min(hi, Math.max(lo, (step > 0 ? Math.floor(raw) : Math.ceil(raw)) / 100));
    evidence[id] = { ...e, decision: next[id][0] === current[id][0] ? 'at_bound' : (step > 0 ? 'increase' : 'decrease') };
  }
  // Concentration cap: scale any source above maxSharePct back down (bounded below by minFactor).
  for (let pass = 0; pass < 5; pass++) {
    const shares = effectiveShares(next); let capped = false;
    for (const [id, sh] of Object.entries(shares)) {
      if (sh > policy.maxSharePct) {
        const floor = Math.ceil(defaults[id][0] * policy.minFactor * 100) / 100;
        next[id][0] = Math.max(floor, Math.round(next[id][0] * (policy.maxSharePct / sh) * 100) / 100);
        evidence[id] = { ...(evidence[id] || {}), decision: 'capped_share' }; capped = true;
      }
    }
    if (!capped) break;
  }
  const changed = Object.keys(next).filter(id => next[id][0] !== current[id][0]);
  return { weights: next, evidence, changed };
}

async function loadSentimentObservations(env) {
  const parse = (j) => { try { return JSON.parse(j); } catch { return null; } };
  const rows = new Map();
  try {
    const { results } = await env.DB.prepare('SELECT observation_ts AS ts, btc_price, sources_json FROM research_sentiment_archive').all();
    for (const r of results) rows.set(r.ts, { ts: r.ts, btc_price: r.btc_price, sources: parse(r.sources_json) });
  } catch (_) { /* archive table absent: history only */ }
  const { results } = await env.DB.prepare('SELECT ts, btc_price, sources_json FROM history').all();
  for (const r of results) if (!rows.has(r.ts)) rows.set(r.ts, { ts: r.ts, btc_price: r.btc_price, sources: parse(r.sources_json) });
  return [...rows.values()];
}

async function runWeightAdaptation(env, now = Date.now()) {
  await ensureWeightAdaptationTable(env);
  const last = await env.DB.prepare('SELECT new_weights_json, defaults_version FROM sentiment_weight_adaptation ORDER BY run_ts DESC LIMIT 1').first();
  // Restart from the defaults whenever V1's default weights changed.
  const current = last && last.defaults_version === SENTIMENT_DEFAULT_WEIGHTS_VERSION ? JSON.parse(last.new_weights_json) : SENTIMENT_DEFAULT_WEIGHTS;
  const samples = buildAdaptationSamples(await loadSentimentObservations(env));
  const { weights, evidence, changed } = samples.length >= WEIGHT_ADAPT_POLICY.minSamples
    ? proposeWeights(samples, current) : { weights: current, evidence: {}, changed: [] };
  const reason = samples.length < WEIGHT_ADAPT_POLICY.minSamples
    ? `insufficient evidence: ${samples.length} of ${WEIGHT_ADAPT_POLICY.minSamples} spaced samples with a resolved 24h outcome`
    : changed.length ? `adjusted ${changed.join(', ')} within policy bounds` : 'no source cleared the minimum incremental-value threshold';
  await env.DB.prepare(
    'INSERT OR REPLACE INTO sentiment_weight_adaptation (run_ts, mode, defaults_version, policy_json, prev_weights_json, new_weights_json, evidence_json, reason, n_samples, changed) VALUES (?,?,?,?,?,?,?,?,?,?)'
  ).bind(now, WEIGHT_ADAPT_POLICY.mode, SENTIMENT_DEFAULT_WEIGHTS_VERSION, JSON.stringify(WEIGHT_ADAPT_POLICY), JSON.stringify(current),
    JSON.stringify(weights), JSON.stringify(evidence), reason, samples.length, changed.length).run();
  return { run_ts: now, n_samples: samples.length, changed, reason };
}

// Out-of-sample: score the latest proposal only on samples after it was made.
function evaluateProposalOutOfSample(samples, proposal, defaults = SENTIMENT_DEFAULT_WEIGHTS, policy = WEIGHT_ADAPT_POLICY) {
  const after = samples.filter(s => s.ts > proposal.run_ts);
  const base = hitRate(after, defaults), shadow = hitRate(after, proposal.weights);
  const n = Math.min(base.n, shadow.n);
  let verdict = 'INSUFFICIENT_DATA';
  if (n >= policy.minSamples) {
    const d = shadow.hitPct - base.hitPct;
    verdict = d >= policy.minDeltaPts ? 'IMPROVED' : d <= -policy.minDeltaPts ? 'WORSE' : 'NO_DIFFERENCE';
  }
  return { samples_after: n, baseline_hit_pct: base.hitPct, shadow_hit_pct: shadow.hitPct, verdict,
    next_action: verdict === 'IMPROVED' ? 'eligible for owner approval' : verdict === 'WORSE' ? 'rollback: keep defaults' : 'continue shadow' };
}

async function getWeightAdaptation(env, now = Date.now()) {
  await ensureWeightAdaptationTable(env);
  const { results } = await env.DB.prepare('SELECT * FROM sentiment_weight_adaptation ORDER BY run_ts DESC LIMIT 10').all();
  const history = results.map(r => ({ run_ts: r.run_ts, mode: r.mode, defaults_version: r.defaults_version, reason: r.reason,
    n_samples: r.n_samples, changed: r.changed, weights: JSON.parse(r.new_weights_json), prev_weights: JSON.parse(r.prev_weights_json),
    evidence: JSON.parse(r.evidence_json) }));
  const latest = history[0] || null;
  // Before the first scheduled run: an unsaved preview of what a run would propose now.
  let preview = null;
  if (!latest) {
    const samples = buildAdaptationSamples(await loadSentimentObservations(env));
    const p = samples.length >= WEIGHT_ADAPT_POLICY.minSamples ? proposeWeights(samples, SENTIMENT_DEFAULT_WEIGHTS) : null;
    preview = { persisted: false, n_samples: samples.length, changed: p ? p.changed : [], evidence: p ? p.evidence : {},
      reason: p ? (p.changed.length ? `would adjust ${p.changed.join(', ')}` : 'no source clears the minimum incremental-value threshold')
        : `insufficient evidence: ${samples.length} of ${WEIGHT_ADAPT_POLICY.minSamples} spaced samples with a resolved 24h outcome` };
  }
  let evaluation = null;
  if (latest && latest.changed) {
    evaluation = evaluateProposalOutOfSample(buildAdaptationSamples(await loadSentimentObservations(env)), latest);
  }
  return { ok: true, mode: WEIGHT_ADAPT_POLICY.mode, policy: WEIGHT_ADAPT_POLICY, defaults_version: SENTIMENT_DEFAULT_WEIGHTS_VERSION,
    defaults: SENTIMENT_DEFAULT_WEIGHTS, default_shares_pct: effectiveShares(SENTIMENT_DEFAULT_WEIGHTS), latest, preview, evaluation,
    history: history.map(({ evidence, prev_weights, ...h }) => h), generated_ts: now };
}

// ═══ Sentiment history: provenance, write auth, append-only (2026-11-01) ═══
// Everything here is inert until the owner configures it, so deploying this code changes nothing on its own:
//   HISTORY_WRITE_TOKEN (secret)  -> POST /history and POST /backfill-sources require X-History-Token.
//                                    Not X-App-Secret: that value is embedded in the public V1 page.
//   HISTORY_PROVENANCE = "1" (var) -> each composite's inputs are recorded in history_provenance (append-only by
//                                    triggers; created only by migrations/0001_history_provenance.sql).
//   HISTORY_APPEND_ONLY = "1" (var)-> no pruning of history to 500 rows, and /backfill-sources is refused.
// A provenance failure never blocks the history write itself; it is reported in the response.
const V1_COMPOSITE_FORMULA = 'v1-composite-1';   // sum(score * w) / sum(w), w = base_weight * boost * confidence
const PROVENANCE_ID_RE = /^[a-z0-9_]{1,32}$/;
const IDEMPOTENCY_KEY_RE = /^[A-Za-z0-9:_-]{8,128}$/;
const PROVENANCE_SKIP_REASONS = new Set(['low_completeness']);

function timingSafeEqualStr(a, b) {
  if (typeof a !== 'string' || typeof b !== 'string') return false;
  let diff = a.length ^ b.length;
  for (let i = 0; i < Math.max(a.length, b.length); i++) diff |= (a.charCodeAt(i) || 0) ^ (b.charCodeAt(i) || 0);
  return diff === 0;
}

// 'token' (valid token), 'open' (no token configured: legacy behaviour), or 'rejected'.
function historyWriteAuth(request, env) {
  if (!env.HISTORY_WRITE_TOKEN) return 'open';
  return timingSafeEqualStr(request.headers.get('X-History-Token') || '', env.HISTORY_WRITE_TOKEN) ? 'token' : 'rejected';
}

const finiteIn = (v, lo, hi) => typeof v === 'number' && Number.isFinite(v) && v >= lo && v <= hi;

// Validates and normalises the client's provenance. Returns { ok: true, value } or { ok: false, error }.
function normalizeProvenance(p) {
  if (!p || typeof p !== 'object') return { ok: false, error: 'provenance object required' };
  if (p.formula_version !== V1_COMPOSITE_FORMULA) return { ok: false, error: `formula_version must be ${V1_COMPOSITE_FORMULA}` };
  if (!finiteIn(p.computed_at, 1e12, 1e13)) return { ok: false, error: 'computed_at (epoch ms) required' };
  if (!Array.isArray(p.sources) || p.sources.length > 64) return { ok: false, error: 'sources[] (max 64) required' };
  const missing = Array.isArray(p.missing) ? p.missing : [];
  if (missing.length > 64) return { ok: false, error: 'missing[] max 64' };
  const seen = new Set();
  const sources = [];
  for (const s of p.sources) {
    if (!s || !PROVENANCE_ID_RE.test(s.id) || seen.has(s.id)) return { ok: false, error: 'source id invalid or duplicated' };
    if (!finiteIn(s.score, 0, 100) || !finiteIn(s.base_weight, 0, 1000) || !finiteIn(s.confidence, 0, 1) || !finiteIn(s.boost ?? 1, 0, 10)) {
      return { ok: false, error: `source ${s.id}: score 0-100, base_weight 0-1000, confidence 0-1, boost 0-10 required` };
    }
    if (s.observed_at != null && !finiteIn(s.observed_at, 1e12, 1e13)) return { ok: false, error: `source ${s.id}: observed_at must be epoch ms or null` };
    seen.add(s.id);
    sources.push({ id: s.id, score: s.score, base_weight: s.base_weight, confidence: s.confidence, boost: s.boost ?? 1,
      observed_at: s.observed_at ?? null });
  }
  const miss = [];
  for (const m of missing) {
    if (!m || !PROVENANCE_ID_RE.test(m.id) || seen.has(m.id)) return { ok: false, error: 'missing id invalid or also listed as a source' };
    seen.add(m.id);
    miss.push({ id: m.id, base_weight: finiteIn(m.base_weight, 0, 1000) ? m.base_weight : null,
      reason: typeof m.reason === 'string' && m.reason ? m.reason.slice(0, 200) : 'unspecified' });
  }
  const total = sources.reduce((a, s) => a + s.base_weight * s.boost * s.confidence, 0);
  for (const s of sources) s.effective_weight_pct = total > 0 ? Math.round(s.base_weight * s.boost * s.confidence / total * 1e6) / 1e4 : null;
  return { ok: true, value: {
    formula_version: V1_COMPOSITE_FORMULA, computed_at: p.computed_at,
    weights_version: typeof p.weights_version === 'string' ? p.weights_version.slice(0, 64) : null,
    weights_overridden: Array.isArray(p.weights_overridden) ? p.weights_overridden.filter(id => PROVENANCE_ID_RE.test(id)).slice(0, 64) : [],
    completeness: finiteIn(p.completeness, 0, 1) ? p.completeness : null,
    sources, missing: miss,
  } };
}

// Server-side recomputation of the composite from the recorded inputs (formula v1-composite-1).
function recomputeComposite(sources) {
  let num = 0, den = 0;
  for (const s of sources) { const w = s.base_weight * s.boost * s.confidence; num += s.score * w; den += w; }
  return den > 0 ? num / den : null;
}

// Stable JSON (sorted keys) so identical content always gives the same idempotency hash.
function canonicalJson(v) {
  if (Array.isArray(v)) return '[' + v.map(canonicalJson).join(',') + ']';
  if (v && typeof v === 'object') return '{' + Object.keys(v).sort().map(k => JSON.stringify(k) + ':' + canonicalJson(v[k])).join(',') + '}';
  return JSON.stringify(v ?? null);
}

async function sha256Hex(text) {
  const buf = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(text));
  return [...new Uint8Array(buf)].map(b => b.toString(16).padStart(2, '0')).join('');
}

function provenanceRecord(prov, clientScore, now, authState, historyTs, skipReason) {
  const server = recomputeComposite(prov.sources);
  const ages = prov.sources.filter(s => s.observed_at != null).map(s => prov.computed_at - s.observed_at);
  return {
    history_ts: historyTs, received_ts: now, client_computed_ts: prov.computed_at, formula_version: prov.formula_version,
    client_score: clientScore, server_score: server == null ? null : Math.round(server * 1e4) / 1e4,
    // the client rounds the composite to an integer, so it is reproducible when the exact value rounds to it
    reproducible: server != null && clientScore != null && Math.abs(server - clientScore) <= 0.5 + 1e-9 ? 1 : 0,
    completeness: prov.completeness, n_active: prov.sources.length, n_missing: prov.missing.length,
    n_freshness_known: ages.length, max_source_age_ms: ages.length ? Math.max(...ages) : null,
    weights_version: prov.weights_version, weights_overridden: prov.weights_overridden.length ? 1 : 0,
    n_boosted: prov.sources.filter(s => s.boost !== 1).length, skip_reason: skipReason, auth_state: authState,
  };
}

const HISTORY_INSERT_COLS = 'ts, score, technical_score, btc_price, gold_regime, sources_json, regime_mag, bottom_score, global_mcap';

function historyInsertValues(body, now) {
  const { score, technicalScore, btcPrice, sources, goldRegime, regimeMag, bottomScore, globalMcap } = body;
  return [now, score, typeof technicalScore === 'number' ? technicalScore : null, btcPrice ?? null, goldRegime ?? null,
    sources ? JSON.stringify(sources) : null, typeof regimeMag === 'number' ? regimeMag : null,
    typeof bottomScore === 'number' ? bottomScore : null, typeof globalMcap === 'number' ? globalMcap : null];
}

// POST /history. Without HISTORY_PROVENANCE the history write is exactly the legacy one.
async function handleHistoryPost(request, env, corsHeaders, now = Date.now()) {
  const json = (obj, status = 200) => new Response(JSON.stringify(obj), { status, headers: { ...corsHeaders, 'Content-Type': 'application/json' } });
  const auth = historyWriteAuth(request, env);
  if (auth === 'rejected') return json({ error: 'unauthorized' }, 401);
  let body;
  try { body = await request.json(); } catch { return json({ error: 'invalid JSON' }, 400); }
  const provenanceOn = env.HISTORY_PROVENANCE === '1';
  const appendOnly = env.HISTORY_APPEND_ONLY === '1';

  // A reading the client computed but did not store (e.g. under the completeness floor): provenance only.
  if (body && body.provenanceOnly) {
    if (!PROVENANCE_SKIP_REASONS.has(body.skipReason)) return json({ error: 'skipReason must be one of ' + [...PROVENANCE_SKIP_REASONS].join(', ') }, 400);
    if (!provenanceOn) return json({ ok: true, recorded: false, reason: 'provenance disabled' });
    const n = normalizeProvenance(body.provenance);
    if (!n.ok) return json({ error: 'provenance: ' + n.error }, 400);
    const score = finiteIn(body.score, 0, 100) ? body.score : null;
    const key = IDEMPOTENCY_KEY_RE.test(body.idempotencyKey || '') ? body.idempotencyKey : 'h:' + await sha256Hex(canonicalJson({ score, skip: body.skipReason, p: n.value }));
    const rec = provenanceRecord(n.value, score, now, auth, null, body.skipReason);
    try {
      const r = await env.DB.prepare(provenanceInsertSql()).bind(...provenanceInsertValues(key, rec, n.value, crypto.randomUUID())).run();
      return json({ ok: true, recorded: true, duplicate: (r.meta?.changes ?? 1) === 0, idempotency_key: key });
    } catch (e) {
      return json({ ok: false, recorded: false, error: 'provenance store unavailable: ' + String(e.message || e) }, 503);
    }
  }

  const { score } = body || {};
  if (typeof score !== 'number' || !Number.isFinite(score)) return json({ error: 'score (number) requis' }, 400);

  let provenance = { recorded: false, reason: provenanceOn ? 'no provenance sent' : 'provenance disabled' };
  let ts = now;
  if (provenanceOn && body.provenance !== undefined) {
    const n = normalizeProvenance(body.provenance);
    if (!n.ok) {
      provenance = { recorded: false, reason: 'invalid provenance: ' + n.error };
    } else {
      const key = IDEMPOTENCY_KEY_RE.test(body.idempotencyKey || '') ? body.idempotencyKey : 'h:' + await sha256Hex(canonicalJson({ score, p: n.value }));
      const rec = provenanceRecord(n.value, score, now, auth, now, null);
      const requestId = crypto.randomUUID();
      try {
        // One transaction: the provenance row claims the idempotency key; the history row is inserted only if this
        // request's own provenance row (matched by its random request_id) holds the key. A retry writes neither.
        const [p] = await env.DB.batch([
          env.DB.prepare(provenanceInsertSql()).bind(...provenanceInsertValues(key, rec, n.value, requestId)),
          env.DB.prepare(`INSERT INTO history (${HISTORY_INSERT_COLS}) SELECT ?, ?, ?, ?, ?, ?, ?, ?, ? WHERE EXISTS (SELECT 1 FROM history_provenance WHERE idempotency_key = ? AND request_id = ?)`)
            .bind(...historyInsertValues(body, now), key, requestId),
        ]);
        if ((p.meta?.changes ?? 1) === 0) {
          const prev = await env.DB.prepare('SELECT history_ts FROM history_provenance WHERE idempotency_key = ?').bind(key).first();
          return json({ ok: true, duplicate: true, ts: prev ? prev.history_ts : null, idempotency_key: key });
        }
        provenance = { recorded: true, idempotency_key: key, reproducible: rec.reproducible === 1, server_score: rec.server_score };
        if (!appendOnly) await pruneHistory(env);
        return json({ ok: true, ts, provenance });
      } catch (e) {
        const msg = String(e.message || e);
        // Only a missing table (migration not applied) falls back to the legacy unkeyed write. Any other failure may
        // be transient: answer 503 and write nothing, so the client's retry with the same key stays idempotent.
        if (!/no such table/i.test(msg)) return json({ ok: false, error: 'history write failed, retry: ' + msg }, 503);
        provenance = { recorded: false, reason: 'provenance store unavailable: ' + msg };
      }
    }
  }
  await env.DB.prepare(`INSERT INTO history (${HISTORY_INSERT_COLS}) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`).bind(...historyInsertValues(body, now)).run();
  if (!appendOnly) await pruneHistory(env);
  return json({ ok: true, ts, provenance });
}

async function pruneHistory(env) {
  await env.DB.prepare('DELETE FROM history WHERE id NOT IN (SELECT id FROM history ORDER BY ts DESC LIMIT 500)').run();
}

function provenanceInsertSql() {
  return `INSERT OR IGNORE INTO history_provenance (idempotency_key, history_ts, received_ts, client_computed_ts, formula_version,
    client_score, server_score, reproducible, completeness, n_active, n_missing, n_freshness_known, max_source_age_ms,
    weights_version, weights_overridden, n_boosted, skip_reason, auth_state, request_id, provenance_json)
    VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`;
}

function provenanceInsertValues(key, r, prov, requestId) {
  return [key, r.history_ts, r.received_ts, r.client_computed_ts, r.formula_version, r.client_score, r.server_score,
    r.reproducible, r.completeness, r.n_active, r.n_missing, r.n_freshness_known, r.max_source_age_ms, r.weights_version,
    r.weights_overridden, r.n_boosted, r.skip_reason, r.auth_state, requestId, JSON.stringify(prov)];
}

// ═══ Server-side V1 sentiment collection (scomp-v1, 2026-11-01) ═══
// The V1 composite only existed while a browser had V1 open (PEV-1: 23 gaps > 4.8 h in 22 days). This collects
// every source that the Worker can reach with its own permissions on the hourly cron, scores each one with a faithful
// port of the browser's scorer, and stores per-source observations plus a composite with full provenance.
// INERT until the owner sets SERVER_COMPOSITE = "1" and applies db/migrations/0002_server_composite.sql. It never
// writes to `history`: feeding V2 from it is a separate decision.
// Rules: a source that fails, times out or is stale is recorded with its reason and excluded (weight renormalised
// over the sources that answered, exactly like the browser); it is never replaced by a neutral score. Observation
// times are the publisher's when the API provides one, otherwise the fetch time, and the registry says which.
const SERVER_COMPOSITE_VERSION = 'scomp-v1';
const SCOMP_TIMEOUT_MS = 8000;
const SCOMP_COMPLETENESS_FLOOR = 0.5;           // same disclosed floor as the browser; below it the reading is flagged
const SCOMP_H = 3600000;
// Registry: who owns each source, how it is reached, its cadence, timestamp semantics and limitations.
const SCOMP_SOURCE_REGISTRY = {
  fng:         { owner: 'alternative.me', endpoint: 'GET https://api.alternative.me/fng/?limit=1', cadence: 'daily', timestamp: 'publisher (data[0].timestamp)', auth: 'none', limits: 'public free API', maxAgeMs: 36 * SCOMP_H, status: 'implemented' },
  funding:     { owner: 'Hyperliquid', endpoint: 'POST api.hyperliquid.xyz/info metaAndAssetCtxs', cadence: 'live', timestamp: 'fetch time (live snapshot)', auth: 'none', limits: 'public, weight-based rate limit', status: 'implemented' },
  longshort:   { owner: 'Hyperliquid', endpoint: 'same call as funding (5-asset funding proxy)', cadence: 'live', timestamp: 'fetch time (live snapshot)', auth: 'none', limits: 'approximation, see V1 comment', status: 'implemented' },
  hypefunding: { owner: 'Hyperliquid', endpoint: 'same call as funding', cadence: 'live', timestamp: 'fetch time (live snapshot)', auth: 'none', limits: '', status: 'implemented' },
  oil:         { owner: 'Hyperliquid xyz dex', endpoint: 'POST api.hyperliquid.xyz/info metaAndAssetCtxs dex=xyz (xyz:BRENTOIL)', cadence: 'live', timestamp: 'fetch time; value is mark vs prevDayPx (24 h)', auth: 'none', limits: '', status: 'implemented' },
  usd:         { owner: 'Hyperliquid xyz dex', endpoint: 'same call (xyz:EUR)', cadence: 'live', timestamp: 'fetch time; mark vs prevDayPx', auth: 'none', limits: '', status: 'implemented' },
  gold:        { owner: 'Hyperliquid xyz dex', endpoint: 'same call (xyz:GOLD)', cadence: 'live', timestamp: 'fetch time; mark vs prevDayPx', auth: 'none', limits: 'competing-haven inversion needs nasdaq/sp500 this cycle; without them it is not inverted (same as the browser when FRED fails)', status: 'implemented' },
  global:      { owner: 'CoinGecko', endpoint: 'GET api.coingecko.com/api/v3/global', cadence: '~minutes', timestamp: 'publisher (data.updated_at)', auth: 'optional COINGECKO_DEMO_API_KEY secret (x-cg-demo-api-key); keyless fallback is best-effort', limits: 'Demo plan: 100 calls/min and 10,000 calls/month; hourly collection uses ~720 calls/month; no immediate retry on 429', maxAgeMs: 2 * SCOMP_H, status: 'implemented' },
  onchain:     { owner: 'mempool.space', endpoint: 'GET mempool.space/api/v1/difficulty-adjustment', cadence: 'per block', timestamp: 'fetch time', auth: 'none', limits: 'public API, fair use', status: 'implemented' },
  cryptonews:  { owner: 'CoinTelegraph RSS', endpoint: 'https://cointelegraph.com/rss', cadence: 'continuous', timestamp: 'fetch time (latest 15 items)', auth: 'none', limits: 'RSS syndication feed', status: 'implemented' },
  macrogeo:    { owner: 'Investing.com RSS', endpoint: 'https://www.investing.com/rss/news_14.rss', cadence: 'continuous', timestamp: 'fetch time', auth: 'none', limits: 'RSS feed; terms of use should be confirmed by the owner for automated polling', status: 'implemented' },
  geopolitics: { owner: 'BBC World RSS', endpoint: 'https://feeds.bbci.co.uk/news/world/rss.xml', cadence: 'continuous', timestamp: 'fetch time', auth: 'none', limits: 'RSS syndication feed', status: 'implemented' },
  regulatory:  { owner: 'CoinDesk + The Block RSS', endpoint: 'coindesk.com/arc/outboundfeeds/rss/, theblock.co/rss.xml', cadence: 'continuous', timestamp: 'fetch time', auth: 'none', limits: 'best-effort per feed', status: 'implemented' },
  hloi:        { owner: 'this Worker (hl_oi_snapshots)', endpoint: 'internal getHlOiReading', cadence: 'hourly', timestamp: 'latest snapshot ts', auth: 'internal', limits: '', status: 'implemented' },
  riskregime:  { owner: 'this Worker (risk_regime_readings)', endpoint: 'internal getRiskRegimeReading', cadence: 'hourly', timestamp: 'reading ts', auth: 'internal', limits: 'excluded unless status OK', status: 'implemented' },
  foufi:       { owner: 'this Worker (foufi_digest)', endpoint: 'internal foufi_digest', cadence: '1-2/day', timestamp: 'publisher (published_ts)', auth: 'internal', limits: 'excluded when > 30 h old (browser rule)', maxAgeMs: 30 * SCOMP_H, status: 'implemented' },
  yield10y:    { owner: 'FRED (St. Louis Fed)', endpoint: 'api.stlouisfed.org series DGS10', cadence: 'daily, published with lag', timestamp: 'observation date', auth: 'FRED_API_KEY secret', limits: 'free key, 120 req/min', status: 'requires_secret' },
  nasdaq:      { owner: 'FRED', endpoint: 'series NASDAQCOM', cadence: 'daily, lagged', timestamp: 'observation date', auth: 'FRED_API_KEY secret', limits: '', status: 'requires_secret' },
  sp500:       { owner: 'FRED', endpoint: 'series SP500', cadence: 'daily, lagged', timestamp: 'observation date', auth: 'FRED_API_KEY secret', limits: '', status: 'requires_secret' },
  sosovalue:   { owner: 'SoSoValue', endpoint: 'openapi.sosovalue.com /openapi/v1/news', cadence: 'continuous', timestamp: 'fetch time', auth: 'SOSO_API_KEY secret', limits: 'account API key and its terms', status: 'requires_secret' },
  etfflows:    { owner: 'SoSoValue', endpoint: 'SoSoValue ETF flow API (browser panel)', cadence: 'daily', timestamp: 'flow date', auth: 'SOSO_API_KEY secret', limits: 'not ported yet: depends on the browser ETF panel logic', status: 'not_ported' },
  ninemag:     { owner: 'Yahoo Finance (same call as this Worker\'s /stock-proxy)', endpoint: 'GET query1.finance.yahoo.com/v8/finance/chart/{9 symbols}?interval=1d&range=3mo', cadence: 'US market hours', timestamp: 'publisher (oldest regularMarketTime of the symbols used)', auth: 'none', limits: 'unofficial Yahoo chart endpoint already used in production by /stock-proxy; out of market hours the value is the last close (same as the browser)', status: 'implemented' },
  strc:        { owner: 'Yahoo Finance (same call as this Worker\'s /strc-proxy)', endpoint: 'GET query1.finance.yahoo.com/v8/finance/chart/STRC?interval=1d&range=3mo', cadence: 'US market hours', timestamp: 'publisher (regularMarketTime)', auth: 'none', limits: 'same endpoint as /strc-proxy', status: 'implemented' },
};

const scompTo0100 = (sat) => Math.round((sat + 1) * 50);
const scompSatur = (x, scale) => Math.tanh(x / scale);
const SCOMP_HL_ASSETS = ['BTC', 'ETH', 'HYPE', 'SOL', 'LINK'];
const SCOMP_HL_FUNDING_FLOOR_HOURLY = 0.0000125;
// Port of the browser SENT_LEXICON (CryptoPulse index.html). A test asserts both copies stay identical.
const SCOMP_SENT_LEXICON = {
  surge: 2, rally: 2, soar: 2, bullish: 2, gain: 1, gains: 1, rise: 1, rises: 1, rising: 1,
  jump: 1, jumps: 1, boost: 1, boosts: 1, record: 1, high: 1, highs: 1, growth: 1, grows: 1,
  approval: 2, approve: 2, approves: 2, partnership: 1, adoption: 2, upgrade: 1, breakthrough: 2,
  recovery: 1, recovers: 1, inflow: 1, inflows: 1, buy: 1, buying: 1, optimism: 2, stabilize: 1,
  ease: 1, eases: 1, cut: 1, cuts: 1, 'rate cut': 2, stimulus: 1, expansion: 1, strong: 1, beat: 1,
  crash: -2, plunge: -2, plunges: -2, bearish: -2, drop: -1, drops: -1, falls: -1, falling: -1,
  decline: -1, declines: -1, slump: -2, 'sell-off': -2, selloff: -2, fear: -1, fears: -1, panic: -2,
  ban: -2, bans: -2, banned: -2, hack: -2, hacked: -2, exploit: -2, lawsuit: -1, sue: -1, sues: -1,
  sanction: -2, sanctions: -2, war: -2, conflict: -1, tension: -1, tensions: -1, attack: -2,
  inflation: -1, recession: -2, default: -2, bankruptcy: -2, bankrupt: -2, liquidation: -1,
  liquidations: -1, hike: -1, hikes: -1, 'rate hike': -2, crackdown: -2, investigation: -1, fraud: -2,
  outflow: -1, outflows: -1, downturn: -1, volatility: -1, uncertainty: -1, risk: -1, risks: -1,
  tariff: -1, tariffs: -1, 'trade war': -2, stagflation: -2, escalate: -1, escalation: -1,
  blockade: -2, strikes: -1, hawkish: -1,
  ceasefire: 2, 'de-escalate': 1, 'de-escalation': 1, 'peace treaty': 2, dovish: 1,
};
const SCOMP_WORD_KEYS = Object.keys(SCOMP_SENT_LEXICON).filter(k => /^[a-z0-9_]+$/.test(k));
const SCOMP_PHRASE_RES = Object.keys(SCOMP_SENT_LEXICON).filter(k => !/^[a-z0-9_]+$/.test(k))
  .map(k => [k, new RegExp('\\b' + k.replace(/[.*+?^${}()|[\]\\]/g, '\\$&') + '\\b')]);

// Same result as the browser's scoreHeadline (one \b-bounded regex per lexicon key), computed by tokenising on
// non-word characters (the JS \b definition) so a cron run stays well inside the Workers CPU budget.
function scompScoreHeadline(title) {
  const t = String(title).toLowerCase();
  const tokens = new Set(t.split(/[^a-z0-9_]+/));
  let score = 0, hits = 0;
  for (const w of SCOMP_WORD_KEYS) if (tokens.has(w)) { score += SCOMP_SENT_LEXICON[w]; hits++; }
  for (const [k, re] of SCOMP_PHRASE_RES) if (re.test(t)) { score += SCOMP_SENT_LEXICON[k]; hits++; }
  return { score, hits };
}
function scompScoreHeadlineBatch(titles) {
  const scored = titles.map(scompScoreHeadline);
  const hits = scored.reduce((s, x) => s + x.hits, 0);
  const total = scored.reduce((s, x) => s + x.score, 0);
  return scompTo0100(scompSatur(hits > 0 ? total / hits : 0, 1.5));
}

// Pure scorers: identical arithmetic to the browser src* functions (contract-tested against index.html).
const scompScorers = {
  funding: (assets) => {
    const btc = assets.BTC, eth = assets.ETH;
    if (!btc || !eth) throw new Error('BTC/ETH not found in Hyperliquid universe');
    const r = ((parseFloat(btc.funding) - SCOMP_HL_FUNDING_FLOOR_HOURLY) * 8 + (parseFloat(eth.funding) - SCOMP_HL_FUNDING_FLOOR_HOURLY) * 8) / 2;
    return scompTo0100(scompSatur(r * 100, 0.05));
  },
  longshort: (assets) => {
    const rates = SCOMP_HL_ASSETS.map(s => assets[s] ? parseFloat(assets[s].funding) - SCOMP_HL_FUNDING_FLOOR_HOURLY : null).filter(v => v != null);
    if (!rates.length) throw new Error('No Hyperliquid funding data for any tracked asset');
    return scompTo0100(scompSatur((rates.reduce((a, b) => a + b, 0) / rates.length) * 8 * 100, 0.05));
  },
  hypefunding: (assets) => {
    const c = assets.HYPE;
    if (!c) throw new Error('HYPE not found in Hyperliquid universe');
    return scompTo0100(scompSatur((parseFloat(c.funding) - SCOMP_HL_FUNDING_FLOOR_HOURLY) * 24 * 365 * 100, 50));
  },
  xyzPct: (xyz, name) => {
    const c = xyz[name];
    if (!c) throw new Error(name + ' not found on the xyz dex');
    const mark = parseFloat(c.markPx), prev = parseFloat(c.prevDayPx);
    if (!Number.isFinite(mark) || !Number.isFinite(prev) || prev === 0) throw new Error(name + ' has no usable markPx/prevDayPx');
    return ((mark - prev) / prev) * 100;
  },
  oil: (xyz) => scompTo0100(scompSatur(-scompScorers.xyzPct(xyz, 'xyz:BRENTOIL'), 3)),
  usd: (xyz) => scompTo0100(scompSatur(scompScorers.xyzPct(xyz, 'xyz:EUR'), 1.5)),
  gold: (xyz, { btcChg = null, equitiesScore = null } = {}) => {
    const pct = scompScorers.xyzPct(xyz, 'xyz:GOLD');
    let invert = false;
    if (btcChg != null && equitiesScore != null) {
      const goldUp = pct > 0, btcUp = btcChg > 0, eqUp = equitiesScore > 50;
      if (goldUp !== btcUp && eqUp === btcUp) invert = true;
    }
    return scompTo0100(scompSatur(invert ? -pct : pct, 2));
  },
  global: (json) => {
    const change = json?.data?.market_cap_change_percentage_24h_usd;
    if (typeof change !== 'number') throw new Error('CoinGecko global: no market_cap_change_percentage_24h_usd');
    return scompTo0100(scompSatur(-change, 5));
  },
  onchain: (json) => {
    if (typeof json?.difficultyChange !== 'number') throw new Error('mempool.space: no difficultyChange');
    return scompTo0100(scompSatur(json.difficultyChange, 4));
  },
  fred: (obs, { scale, invert }) => {
    if (!obs || obs.length < 2) throw new Error('Not enough FRED points');
    const latest = parseFloat(obs[0].value), previous = parseFloat(obs[1].value);
    if (!Number.isFinite(latest) || !Number.isFinite(previous) || previous === 0) throw new Error('FRED value not numeric');
    const pct = ((latest - previous) / previous) * 100;
    return scompTo0100(scompSatur(invert ? -pct : pct, scale));
  },
  foufi: (btcScore) => ((btcScore + 2) / 4) * 100,
  // Port of the browser computeNineMagScore + to0_100(satur(avgPct, 2.5)): cap-weighted when every quote has a market
  // cap (Yahoo chart meta usually has none -> equal weights), SPCX down-weighted until 180 days after its IPO.
  ninemag: (quotes, now) => {
    const spcx = Math.max(SCOMP_SPCX_WEIGHT_FLOOR, Math.min(1, ((now - SCOMP_SPCX_IPO_TS) / 86400000) / SCOMP_SPCX_MATURITY_DAYS));
    const usable = SCOMP_NINE_MAG.filter(sym => { const q = quotes[sym]; return q && !q.error && q.price != null && q.prevClose != null; });
    if (!usable.length) throw new Error('no usable 9 Magnificent quote');
    const weighted = usable.every(sym => quotes[sym].marketCap);
    let ws = 0, wt = 0;
    for (const sym of usable) {
      const q = quotes[sym];
      let w = weighted ? q.marketCap : 1;
      if (sym === 'SPCX') w *= spcx;
      ws += (q.price - q.prevClose) / q.prevClose * 100 * w; wt += w;
    }
    return scompTo0100(scompSatur(ws / wt, 2.5));
  },
  // Port of the browser strcHealthScore: distance from the $100 par, steeper above par.
  strc: (price) => {
    if (price == null || !Number.isFinite(price)) throw new Error('STRC: no price');
    const d = (price - 100) / 100 * 100;
    return Math.max(0, Math.min(100, Math.round(d >= 0 ? 50 + d * 5 : 50 + d * 1.7)));
  },
};
const SCOMP_NINE_MAG = ['NVDA', 'AVGO', 'AAPL', 'MSFT', 'GOOGL', 'AMZN', 'META', 'TSLA', 'SPCX'];
const SCOMP_SPCX_IPO_TS = Date.parse('2026-06-12T00:00:00Z');
const SCOMP_SPCX_MATURITY_DAYS = 180;
const SCOMP_SPCX_WEIGHT_FLOOR = 0.25;
const SCOMP_YAHOO_UA = 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/124.0.0.0 Safari/537.36';

// Same request and previous-close rule as /stock-proxy and /strc-proxy (daily, 3 months): the previous close is the
// second-to-last daily close, else meta.previousClose / chartPreviousClose.
async function scompYahooQuote(sym, opts) {
  const res = await scompFetch(`https://query1.finance.yahoo.com/v8/finance/chart/${sym}?interval=1d&range=3mo`, { headers: { 'User-Agent': SCOMP_YAHOO_UA } }, opts);
  const result = (await res.json())?.chart?.result?.[0];
  const meta = result?.meta;
  if (!meta || meta.regularMarketPrice == null) throw new Error(sym + ' no price data');
  const closes = result.indicators?.quote?.[0]?.close || [];
  const series = (result.timestamp || []).map((t, i) => closes[i]).filter(c => c != null);
  const prevClose = series.length >= 2 ? series[series.length - 2] : (meta.previousClose ?? meta.chartPreviousClose);
  return { price: meta.regularMarketPrice, prevClose, marketCap: meta.marketCap ?? null,
    observedAt: Number.isFinite(meta.regularMarketTime) ? meta.regularMarketTime * 1000 : null, attempts: res.attempts };
}
const SCOMP_FRED = { yield10y: { series: 'DGS10', scale: 1.2, invert: true }, nasdaq: { series: 'NASDAQCOM', scale: 2, invert: false }, sp500: { series: 'SP500', scale: 2, invert: false } };

// FRED returns daily observations as strings and uses "." for missing values.
// Validate the publisher payload before scoring; never turn malformed or empty
// responses into a neutral/valid source observation.
function scompParseFredObservations(payload) {
  if (payload?.error_message) throw new Error('FRED API error: ' + String(payload.error_message).slice(0, 160));
  if (!payload || !Array.isArray(payload.observations)) throw new Error('FRED: missing observations array');
  const byDate = new Map();
  for (const row of payload.observations) {
    if (row?.value === '.') continue; // FRED's documented missing-value marker
    if (typeof row?.date !== 'string' || !/^\d{4}-\d{2}-\d{2}$/.test(row.date)) throw new Error('FRED: invalid observation date');
    const ts = Date.parse(row.date + 'T00:00:00Z');
    if (typeof row.value !== 'string' || row.value.trim() === '') throw new Error('FRED: non-numeric observation value');
    const value = Number(row.value);
    if (!Number.isFinite(ts) || new Date(ts).toISOString().slice(0, 10) !== row.date) throw new Error('FRED: invalid observation date');
    if (!Number.isFinite(value)) throw new Error('FRED: non-numeric observation value');
    if (!byDate.has(row.date)) byDate.set(row.date, { date: row.date, value: String(value) });
  }
  return [...byDate.values()].sort((a, b) => b.date.localeCompare(a.date));
}
const SCOMP_NEWS_FEEDS = {
  cryptonews: [{ url: 'https://cointelegraph.com/rss', name: 'CoinTelegraph' }],
  macrogeo: [{ url: 'https://www.investing.com/rss/news_14.rss', name: 'Investing.com Economy' }],
  geopolitics: [{ url: 'https://feeds.bbci.co.uk/news/world/rss.xml', name: 'BBC World News' }],
  regulatory: [{ url: 'https://www.coindesk.com/arc/outboundfeeds/rss/', name: 'CoinDesk' }, { url: 'https://www.theblock.co/rss.xml', name: 'The Block' }],
};

// fetch with a hard timeout and at most `retries` retries on network error, timeout, 429 or 5xx.
async function scompFetch(url, init = {}, { timeoutMs = SCOMP_TIMEOUT_MS, retries = 1, delays = null, sleep = (ms) => new Promise(r => setTimeout(r, ms)), fetchImpl = fetch } = {}) {
  let lastErr = null, attempts = 0;
  for (let i = 0; i <= retries; i++) {
    attempts++;
    const ctl = new AbortController();
    const timer = setTimeout(() => ctl.abort(), timeoutMs);
    try {
      const res = await fetchImpl(url, { ...init, signal: ctl.signal });
      if (res.status === 429 || res.status >= 500) { lastErr = new Error(`HTTP ${res.status}`); lastErr.httpStatus = res.status; }
      else if (!res.ok) { const e = new Error(`HTTP ${res.status}`); e.attempts = attempts; throw e; }
      else { res.attempts = attempts; return res; }
    } catch (e) {
      if (e.attempts) throw e;                                  // non-retryable HTTP error
      lastErr = e.name === 'AbortError' ? new Error(`timeout after ${timeoutMs} ms`) : e;
    } finally { clearTimeout(timer); }
    if (i < retries) await sleep(delays?.[i] ?? 1000 * (i + 1));
  }
  lastErr.attempts = attempts;
  throw lastErr;
}

// Collects every source once. Returns { slotTs, observations: [{ source_id, status, score, observed_at, fetched_at,
// latency_ms, attempts, error }] }. Never throws for a source failure: it is recorded instead.
// `raw` (optional, cpx-raw.js) receives each provider value BEFORE it is scored, for CryptoPredict X. It never changes the scores.
async function collectServerSources(env, { now = Date.now(), fetchImpl = fetch, sleep, raw = null } = {}) {
  const tap = (fn) => { if (raw) { try { fn(raw.tap, raw.capture); } catch (e) { console.error('Raw capture failed:', e.message); } } };
  const slotTs = Math.floor(now / SCOMP_H) * SCOMP_H;
  const opts = { fetchImpl, ...(sleep ? { sleep } : {}) };
  const obs = {};
  const record = (id, o) => { obs[id] = { source_id: id, status: 'ok', score: null, observed_at: null, fetched_at: now, latency_ms: null, attempts: null, error: null, ...o }; };
  const run = async (ids, fn) => {
    const t0 = Date.now();
    try {
      const out = await fn();
      for (const id of ids) {
        const r = out[id];
        if (r instanceof Error) record(id, { status: 'error', error: r.message.slice(0, 300), latency_ms: Date.now() - t0, attempts: out.__attempts ?? null });
        else record(id, { ...r, latency_ms: Date.now() - t0, attempts: out.__attempts ?? null });
      }
    } catch (e) {
      for (const id of ids) record(id, { status: /timeout/.test(e.message) ? 'timeout' : 'error', error: String(e.message || e).slice(0, 300), latency_ms: Date.now() - t0, attempts: e.attempts ?? null });
    }
  };
  const each = (ids, f) => { const o = {}; for (const id of ids) { try { o[id] = f(id); } catch (e) { o[id] = e; } } return o; };
  const hlPost = (body) => scompFetch('https://api.hyperliquid.xyz/info', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body) }, opts);
  let btcChg = null;
  // FRED publishes these series once per working day, so it is read three times a day (cpx-raw.js), not each hour.
  const fredStored = lastFredReads(env).catch(e => { console.error('Stored FRED values not readable:', e.message); return new Map(); });

  await Promise.all([
    run(['funding', 'longshort', 'hypefunding'], async () => {
      const res = await hlPost({ type: 'metaAndAssetCtxs' });
      const [meta, ctxs] = await res.json();
      const assets = {};
      (meta?.universe || []).forEach((u, i) => { if (SCOMP_HL_ASSETS.includes(u.name)) assets[u.name] = ctxs[i]; });
      const b = assets.BTC; if (b) { const m = parseFloat(b.markPx), p = parseFloat(b.prevDayPx); if (Number.isFinite(m) && p) btcChg = (m - p) / p * 100; }
      tap((t, c) => { for (const [id, v] of Object.entries(c.hlFunding(assets))) t(id, v); });
      return { ...each(['funding', 'longshort', 'hypefunding'], id => ({ score: scompScorers[id](assets), observed_at: now })), __attempts: res.attempts };
    }),
    run(['fng'], async () => {
      const res = await scompFetch('https://api.alternative.me/fng/?limit=1', {}, opts);
      const d = (await res.json())?.data?.[0];
      const v = parseInt(d?.value, 10), ts = parseInt(d?.timestamp, 10) * 1000;
      if (!Number.isFinite(v)) throw new Error('alternative.me: no value');
      if (Number.isFinite(ts)) tap((t, c) => t('fng', c.fng(d), ts));
      if (!Number.isFinite(ts)) return { fng: new Error('alternative.me: no publisher timestamp'), __attempts: res.attempts };
      if (now - ts > SCOMP_SOURCE_REGISTRY.fng.maxAgeMs) return { fng: { status: 'stale', score: null, observed_at: ts, error: `published ${((now - ts) / SCOMP_H).toFixed(1)} h ago` }, __attempts: res.attempts };
      return { fng: { score: v, observed_at: ts }, __attempts: res.attempts };
    }),
    run(['global'], async () => {
      // Prefer an owner-provisioned CoinGecko Demo API key. The keyless public
      // tier is shared by all Cloudflare egress users and can return 403/429
      // even at an hourly cadence; a Demo key provides a stable per-account
      // quota. Never log or persist the secret.
      const headers = { accept: 'application/json', 'User-Agent': SCOMP_YAHOO_UA };
      if (typeof env.COINGECKO_DEMO_API_KEY === 'string' && env.COINGECKO_DEMO_API_KEY.trim()) {
        headers['x-cg-demo-api-key'] = env.COINGECKO_DEMO_API_KEY.trim();
      }
      // Do not immediately retry a 429: it consumes another request and can
      // extend the provider's shared-IP throttle. Other sources keep the
      // collector's normal retry policy.
      const res = await scompFetch('https://api.coingecko.com/api/v3/global', { headers }, { ...opts, retries: 0 });
      const j = await res.json();
      tap((t, c) => t('global', c.global(j?.data), Number.isFinite(j?.data?.updated_at) ? j.data.updated_at * 1000 : now));
      if (!j?.data || typeof j.data.market_cap_change_percentage_24h_usd !== 'number') {
        throw new Error('CoinGecko global: invalid response schema (market_cap_change_percentage_24h_usd missing)');
      }
      const ts = Number.isFinite(j.data.updated_at) ? j.data.updated_at * 1000 : null;
      if (ts != null && now - ts > SCOMP_SOURCE_REGISTRY.global.maxAgeMs) return { global: { status: 'stale', observed_at: ts, error: 'CoinGecko global not updated for > 2 h' }, __attempts: res.attempts };
      return { global: { score: scompScorers.global(j), observed_at: ts ?? now }, __attempts: res.attempts };
    }),
    run(['onchain'], async () => {
      const res = await scompFetch('https://mempool.space/api/v1/difficulty-adjustment', {}, opts);
      const j = await res.json();
      tap((t, c) => t('onchain', c.onchain(j)));
      return { onchain: { score: scompScorers.onchain(j), observed_at: now }, __attempts: res.attempts };
    }),
    ...Object.entries(SCOMP_NEWS_FEEDS).map(([id, feeds]) => run([id], async () => {
      const results = await Promise.allSettled(feeds.map(async f => parseRssTitles(await (await scompFetch(f.url, {}, opts)).text(), f.name)));
      const per = results.map(r => r.status === 'fulfilled' ? r.value : []);
      const merged = [];
      for (let i = 0; i < Math.max(0, ...per.map(a => a.length)); i++) per.forEach(a => { if (a[i]) merged.push(a[i]); });
      const titles = merged.slice(0, 15).map(a => a.title).filter(t => t && t.trim());
      if (!titles.length) throw new Error('no headlines: ' + results.map(r => r.reason?.message).filter(Boolean).join('; '));
      tap((t, c) => t(id, c.titles(titles)));
      return { [id]: { score: scompScoreHeadlineBatch(titles), observed_at: now } };
    })),
    run(['hloi'], async () => {
      const r = await getHlOiReading(env, now);
      if (r.status !== 'OK' || !Number.isFinite(r.score)) return { hloi: { status: r.status === 'STALE' ? 'stale' : 'error', error: `${r.status}: ${r.reason || 'no score'}` } };
      return { hloi: { score: r.score, observed_at: r.latest_ts ?? r.ts ?? now } };
    }),
    run(['riskregime'], async () => {
      const r = await getRiskRegimeReading(env, now, 0);
      if (r.status !== 'OK' || !Number.isFinite(r.score)) return { riskregime: { status: 'error', error: `${r.status}: ${r.reason || 'no score'}` } };
      return { riskregime: { score: r.score, observed_at: r.ts ?? now } };
    }),
    run(['foufi'], async () => {
      const { results } = await env.DB.prepare('SELECT published_ts, transcript_status, summary_json FROM foufi_digest ORDER BY published_ts DESC LIMIT 2').all();
      for (const row of results || []) {
        let s = null; try { s = JSON.parse(row.summary_json || 'null'); } catch { s = null; }
        if (row.transcript_status === 'ok' && s?.coins?.BTC?.score != null) {
          if (now - row.published_ts > SCOMP_SOURCE_REGISTRY.foufi.maxAgeMs) return { foufi: { status: 'stale', observed_at: row.published_ts, error: 'latest usable digest > 30 h old' } };
          return { foufi: { score: scompScorers.foufi(s.coins.BTC.score), observed_at: row.published_ts } };
        }
      }
      return { foufi: new Error('no usable Foufi digest') };
    }),
    ...Object.entries(SCOMP_FRED).map(([id, cfg]) => run([id], async () => {
      if (typeof env.FRED_API_KEY !== 'string' || !env.FRED_API_KEY.trim()) {
        return { [id]: { status: 'unavailable', error: 'requires FRED_API_KEY secret on the Worker' } };
      }
      const stored = (await fredStored).get(id);
      let o, date, attempts = 0, note = null;
      if (!stored || fredReadDue(stored.fetched_at, now)) {
        try {
          const u = `https://api.stlouisfed.org/fred/series/observations?series_id=${cfg.series}&api_key=${encodeURIComponent(env.FRED_API_KEY.trim())}&file_type=json&sort_order=desc&limit=5`;
          const res = await scompFetch(u, { headers: FRED_HEADERS, cf: { cacheTtl: 0, cacheEverything: false } }, { ...opts, retries: 2, delays: [5000, 20000] });
          attempts = res.attempts;
          const read = scompParseFredObservations(await res.json());
          if (read.length < 2) throw new Error('FRED: fewer than two valid observations');
          const readDate = Date.parse(read[0].date + 'T00:00:00Z');
          if (!Number.isFinite(readDate)) throw new Error('FRED: latest publisher date is invalid');
          if (readDate > now + 5 * 60000) throw new Error('FRED: publisher date is in the future');
          tap((t, c) => t(id, c.fred(read), readDate));
          o = read; date = readDate;
        } catch (e) {
          if (!stored) throw e;
          // The stored value is used, and fetched_at stays old, so the next hourly run tries again.
          attempts = e.attempts ?? attempts;
          note = `read failed (${e.message}), last stored value used`.slice(0, 300);
        }
      }
      if (!o) { o = stored.observations; date = stored.observed_at; }
      // FRED daily series are published on business days. Five calendar days
      // allows normal weekends/holidays while still flagging a stalled feed.
      if (now - date > 5 * 24 * SCOMP_H) {
        return { [id]: { status: 'stale', observed_at: date, error: 'FRED latest observation is older than 5 calendar days' }, __attempts: attempts };
      }
      return { [id]: { score: scompScorers.fred(o, cfg), observed_at: date, error: note }, __attempts: attempts };
    })),
    run(['ninemag'], async () => {
      const settled = await Promise.allSettled(SCOMP_NINE_MAG.map(sym => scompYahooQuote(sym, opts)));
      const quotes = {};
      settled.forEach((r, i) => { quotes[SCOMP_NINE_MAG[i]] = r.status === 'fulfilled' ? r.value : { error: String(r.reason?.message || r.reason) }; });
      if (!Object.values(quotes).some(q => !q.error)) throw new Error('no usable 9 Magnificent quote: ' + settled.map(r => r.reason?.message).filter(Boolean).slice(0, 3).join('; '));
      const times = Object.values(quotes).filter(q => !q.error && q.observedAt != null).map(q => q.observedAt);
      tap((t, c) => t('ninemag', c.yahoo(quotes), times.length ? Math.min(...times) : now));
      return { ninemag: { score: scompScorers.ninemag(quotes, now), observed_at: times.length ? Math.min(...times) : null } };
    }),
    run(['strc'], async () => {
      const q = await scompYahooQuote('STRC', opts);
      tap((t, c) => t('strc', c.yahoo({ STRC: q }), q.observedAt));
      return { strc: { score: scompScorers.strc(q.price), observed_at: q.observedAt }, __attempts: q.attempts };
    }),
    run(['sosovalue'], async () => {
      if (!env.SOSO_API_KEY) return { sosovalue: { status: 'unavailable', error: 'requires SOSO_API_KEY secret on the Worker' } };
      const res = await scompFetch('https://openapi.sosovalue.com/openapi/v1/news?page_num=1&page_size=15&category_list=1,2,3,4,7,13', { headers: { 'x-soso-api-key': env.SOSO_API_KEY } }, opts);
      const titles = ((await res.json())?.data?.list || []).slice(0, 15).map(a => a.title || '').filter(t => t.trim());
      if (!titles.length) throw new Error('SoSoValue: no usable titles');
      return { sosovalue: { score: scompScoreHeadlineBatch(titles), observed_at: now }, __attempts: res.attempts };
    }),
  ]);
  // Gold last: its competing-haven test needs this cycle's equities scores, exactly like the browser.
  await run(['gold', 'oil', 'usd'], async () => {
    const res = await hlPost({ type: 'metaAndAssetCtxs', dex: 'xyz' });
    const [meta, ctxs] = await res.json();
    const xyz = {}; (meta?.universe || []).forEach((u, i) => { xyz[u.name] = ctxs[i]; });
    tap((t, c) => { for (const [id, v] of Object.entries(c.xyz(xyz))) t(id, v); });
    const eq = ['nasdaq', 'sp500'].map(k => obs[k]?.status === 'ok' ? obs[k].score : null).filter(v => v != null);
    const equitiesScore = eq.length ? eq.reduce((a, b) => a + b, 0) / eq.length : null;
    return { ...each(['gold', 'oil', 'usd'], id => ({ score: id === 'gold' ? scompScorers.gold(xyz, { btcChg, equitiesScore }) : scompScorers[id](xyz), observed_at: now })), __attempts: res.attempts };
  });
  for (const [id, reg] of Object.entries(SCOMP_SOURCE_REGISTRY)) {
    if (reg.status === 'not_ported') record(id, { status: 'unavailable', error: 'not collected server-side: ' + reg.limits });
  }
  for (const o of Object.values(obs)) if (o.status === 'ok' && !(Number.isFinite(o.score) && o.score >= 0 && o.score <= 100)) { o.status = 'error'; o.error = 'score outside 0-100'; o.score = null; }
  return { slotTs, observations: SCOMP_ORDER.map(id => obs[id]) };
}
const SCOMP_ORDER = Object.keys(SCOMP_SOURCE_REGISTRY);

// Composite from the collected observations with the V1 default weights (SENTIMENT_DEFAULT_WEIGHTS) and the browser's
// arithmetic; provenance in the v1-composite-1 shape so the same validator and recomputation apply.
function buildServerComposite(collected, weights = SENTIMENT_DEFAULT_WEIGHTS, now = Date.now()) {
  const ok = collected.observations.filter(o => o.status === 'ok' && weights[o.source_id]);
  const sources = ok.map(o => ({ id: o.source_id, score: o.score, base_weight: weights[o.source_id][0], confidence: weights[o.source_id][1], boost: 1, observed_at: o.observed_at }));
  const missing = collected.observations.filter(o => o.status !== 'ok' && weights[o.source_id]).map(o => ({ id: o.source_id, base_weight: weights[o.source_id][0], reason: `${o.status}: ${o.error || ''}`.slice(0, 200) }));
  const totalPossible = Object.values(weights).reduce((a, w) => a + w[0], 0) || 1;
  const completeness = sources.reduce((a, s) => a + s.base_weight, 0) / totalPossible;
  const exact = recomputeComposite(sources);
  return {
    slot_ts: collected.slotTs, computed_ts: now, version: SERVER_COMPOSITE_VERSION, weights_version: SENTIMENT_DEFAULT_WEIGHTS_VERSION,
    composite: exact == null ? null : Math.round(exact), composite_exact: exact, completeness,
    below_floor: completeness < SCOMP_COMPLETENESS_FLOOR ? 1 : 0, n_ok: sources.length, n_missing: missing.length,
    provenance: { formula_version: V1_COMPOSITE_FORMULA, computed_at: now, weights_version: SENTIMENT_DEFAULT_WEIGHTS_VERSION,
      weights_overridden: [], completeness, sources, missing, boost_applied: false, collector: SERVER_COMPOSITE_VERSION },
  };
}

// One hourly run. Idempotent per hour slot: a re-run of the same slot writes nothing (INSERT OR IGNORE on keys).
async function runServerComposite(env, { now = Date.now(), fetchImpl = fetch, sleep, raw = null } = {}) {
  const collected = await collectServerSources(env, { now, fetchImpl, sleep, raw });
  const c = buildServerComposite(collected, SENTIMENT_DEFAULT_WEIGHTS, now);
  const stmts = collected.observations.map(o => env.DB.prepare(
    `INSERT OR IGNORE INTO server_source_observations (slot_ts, source_id, status, score, observed_at, fetched_at, latency_ms, attempts, error, collector_version)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`).bind(collected.slotTs, o.source_id, o.status, o.score, o.observed_at, o.fetched_at, o.latency_ms, o.attempts, o.error, SERVER_COMPOSITE_VERSION));
  stmts.push(env.DB.prepare(
    `INSERT OR IGNORE INTO server_composite_readings (slot_ts, computed_ts, version, weights_version, composite, composite_exact, completeness, below_floor, n_ok, n_missing, provenance_json)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`).bind(c.slot_ts, c.computed_ts, c.version, c.weights_version, c.composite, c.composite_exact, c.completeness, c.below_floor, c.n_ok, c.n_missing, JSON.stringify(c.provenance)));
  const res = await env.DB.batch(stmts);
  return { ok: true, slot_ts: c.slot_ts, composite: c.composite, completeness: c.completeness, below_floor: !!c.below_floor,
    n_ok: c.n_ok, n_missing: c.n_missing, duplicate: (res.at(-1)?.meta?.changes ?? 1) === 0 };
}

// Read-only hourly readings for display (V1 app chart, owner decision 2026-11-16): one row per hour slot, composite and
// completeness only, oldest first. Below-floor readings are returned flagged (the client decides how to show them);
// nothing here writes, and `history` is not read or changed. Bounded: at most 24 * 90 rows (one per slot).
const SCOMP_READINGS_MAX_HOURS = 24 * 90;
async function getServerCompositeReadings(env, now = Date.now(), hours = 168) {
  const h = Math.min(SCOMP_READINGS_MAX_HOURS, Math.max(1, Math.floor(Number(hours)) || 168));
  const since = now - h * SCOMP_H;
  try {
    const { results } = await env.DB.prepare(
      'SELECT slot_ts, composite, completeness, below_floor, n_ok, n_missing FROM server_composite_readings WHERE slot_ts >= ? AND slot_ts <= ? ORDER BY slot_ts ASC LIMIT ?')
      .bind(since, now, SCOMP_READINGS_MAX_HOURS + 1).all();
    const readings = (results || []).map(r => ({ ts: Number(r.slot_ts), score: r.composite === null ? null : Number(r.composite),
      completeness: Number(r.completeness), below_floor: Number(r.below_floor) === 1, n_ok: Number(r.n_ok), n_missing: Number(r.n_missing) }));
    return { ok: true, enabled: env.SERVER_COMPOSITE === '1', version: SERVER_COMPOSITE_VERSION, weights_version: SENTIMENT_DEFAULT_WEIGHTS_VERSION,
      hours: h, completeness_floor: SCOMP_COMPLETENESS_FLOOR, readings };
  } catch (e) {
    return { ok: false, enabled: env.SERVER_COMPOSITE === '1', version: SERVER_COMPOSITE_VERSION, readings: [],
      error: /no such table/i.test(String(e.message)) ? 'tables not created: apply db/migrations/0002_server_composite.sql' : String(e.message || e) };
  }
}

// Read-only coverage, freshness and completeness monitor over the last `hours`.
async function getServerCompositeStatus(env, now = Date.now(), hours = 168) {
  const since = now - hours * SCOMP_H;
  const expectedSlots = Math.floor(now / SCOMP_H) - Math.floor(since / SCOMP_H);
  try {
    const { results: per } = await env.DB.prepare(
      `SELECT source_id, COUNT(*) AS n, SUM(status = 'ok') AS n_ok, MAX(CASE WHEN status = 'ok' THEN observed_at END) AS last_ok_observed_at,
              MAX(CASE WHEN status = 'ok' THEN slot_ts END) AS last_ok_slot, AVG(CASE WHEN status = 'ok' THEN fetched_at - observed_at END) AS mean_age_ms
       FROM server_source_observations WHERE slot_ts >= ? GROUP BY source_id`).bind(since).all();
    const { results: comp } = await env.DB.prepare(
      'SELECT COUNT(*) AS n, SUM(below_floor) AS n_below_floor, AVG(completeness) AS mean_completeness, MIN(completeness) AS min_completeness, MAX(slot_ts) AS last_slot FROM server_composite_readings WHERE slot_ts >= ?').bind(since).all();
    const bySource = Object.fromEntries((per || []).map(r => [r.source_id, r]));
    return { ok: true, enabled: env.SERVER_COMPOSITE === '1', version: SERVER_COMPOSITE_VERSION, window_hours: hours, expected_slots: expectedSlots,
      readings: comp?.[0] || null,
      sources: SCOMP_ORDER.map(id => ({ id, registry: SCOMP_SOURCE_REGISTRY[id], n: bySource[id]?.n ?? 0, n_ok: bySource[id]?.n_ok ?? 0,
        coverage: expectedSlots ? (bySource[id]?.n_ok ?? 0) / expectedSlots : null, last_ok_observed_at: bySource[id]?.last_ok_observed_at ?? null,
        mean_age_ms: bySource[id]?.mean_age_ms ?? null })) };
  } catch (e) {
    return { ok: false, enabled: env.SERVER_COMPOSITE === '1', version: SERVER_COMPOSITE_VERSION, error: /no such table/i.test(String(e.message)) ? 'tables not created: apply db/migrations/0002_server_composite.sql' : String(e.message || e) };
  }
}


// ═══ Collection acceptance criteria (scomp-acceptance-v1) ═══
// Measurable pass/fail criteria for the server-side collector, computed from what it stored (read-only). The window
// starts at the later of (now - hours) and the first stored slot, so activation time is not counted as a gap.
// Thresholds are fixed here and in SERVER_COMPOSITE.md; a window shorter than 24 expected slots is INSUFFICIENT.
const SCOMP_ACCEPTANCE = {
  version: 'scomp-acceptance-v1',
  min_expected_slots: 24,
  hourly_completeness: 0.95,      // A1 readings / expected hour slots
  above_floor_share: 0.90,        // A2 readings with completeness >= 50%
  source_ok_share: 0.90,          // A3 per implemented source: ok observations / expected slots
  passing_weight_share: 0.60,     // A3 base-weight share of sources meeting source_ok_share
  fresh_share: 0.99,              // A4 ok observations within the source's freshness limit
  valid_timestamp_share: 1.0,     // A5 every ok observation has a valid observation time (strict: an invalid one is a defect)
  clock_skew_ms: 5 * 60000,
  max_attempts: 2,                // A6 one retry at most
};
// Freshness limit per source: publisher-timestamped sources by their cadence; live snapshots must be ~fetch time.
const SCOMP_PUBLISHER_TS = new Set(['fng', 'global', 'foufi', 'yield10y', 'nasdaq', 'sp500', 'ninemag', 'strc', 'hloi', 'riskregime']);
function scompMaxAgeMs(id) {
  const reg = SCOMP_SOURCE_REGISTRY[id] || {};
  if (reg.maxAgeMs) return reg.maxAgeMs;
  if (['yield10y', 'nasdaq', 'sp500'].includes(id)) return 5 * 24 * SCOMP_H;   // daily series, weekend + holiday lag
  if (['ninemag', 'strc'].includes(id)) return 4 * 24 * SCOMP_H;              // last close over a long weekend
  if (['hloi', 'riskregime'].includes(id)) return 2 * SCOMP_H;                // this Worker's hourly snapshots
  return SCOMP_H;                                                             // live snapshots stamped at fetch time
}

// Pure: observations [{slot_ts, source_id, status, score, observed_at, fetched_at, attempts, error}],
// readings [{slot_ts, completeness, below_floor}] -> criteria with value, threshold, pass.
function evaluateCollectionAcceptance(observations, readings, { now, hours, weights = SENTIMENT_DEFAULT_WEIGHTS } = {}) {
  const A = SCOMP_ACCEPTANCE;
  const slots = [...new Set(readings.map(r => r.slot_ts))].sort((a, b) => a - b);
  const windowStart = Math.max(Math.floor((now - hours * SCOMP_H) / SCOMP_H) * SCOMP_H, slots.length ? slots[0] : now);
  const lastFull = Math.floor(now / SCOMP_H) * SCOMP_H;                 // the current hour's slot may still be running
  const expected = Math.max(0, Math.round((lastFull - windowStart) / SCOMP_H) + (slots.includes(lastFull) ? 1 : 0));
  const inWin = (x) => x.slot_ts >= windowStart;
  const R = readings.filter(inWin), O = observations.filter(inWin);
  const implemented = Object.keys(SCOMP_SOURCE_REGISTRY).filter(id => SCOMP_SOURCE_REGISTRY[id].status === 'implemented');
  const share = (n, d) => (d ? n / d : null);
  const crit = {};
  const put = (k, value, threshold, extra = {}) => { crit[k] = { value: value == null ? null : Math.round(value * 1e4) / 1e4, threshold, pass: value != null && value >= threshold, ...extra }; };
  put('A1_hourly_completeness', share(new Set(R.map(r => r.slot_ts)).size, expected), A.hourly_completeness, { readings: R.length, expected_slots: expected });
  put('A2_above_completeness_floor', share(R.filter(r => !r.below_floor).length, R.length), A.above_floor_share);
  const perSource = {};
  for (const id of Object.keys(SCOMP_SOURCE_REGISTRY)) {
    const rows = O.filter(o => o.source_id === id);
    const byStatus = {};
    for (const o of rows) byStatus[o.status] = (byStatus[o.status] || 0) + 1;
    const lastErr = rows.filter(o => o.status !== 'ok').sort((a, b) => b.slot_ts - a.slot_ts)[0];
    perSource[id] = { implemented: implemented.includes(id), ok_share: share(byStatus.ok || 0, expected), by_status: byStatus,
      last_error: lastErr ? { slot_ts: lastErr.slot_ts, status: lastErr.status, error: lastErr.error } : null };
  }
  const passing = implemented.filter(id => (perSource[id].ok_share ?? 0) >= A.source_ok_share);
  const wTotal = Object.values(weights).reduce((a, w) => a + w[0], 0) || 1;
  put('A3_source_coverage_weight', passing.reduce((a, id) => a + (weights[id]?.[0] || 0), 0) / wTotal, A.passing_weight_share,
    { sources_passing: passing, sources_failing: implemented.filter(id => !passing.includes(id)) });
  const ok = O.filter(o => o.status === 'ok');
  put('A4_freshness', share(ok.filter(o => o.observed_at != null && o.fetched_at - o.observed_at <= scompMaxAgeMs(o.source_id)).length, ok.length), A.fresh_share);
  put('A5_timestamp_validity', share(ok.filter(o => o.observed_at != null && o.observed_at <= o.fetched_at + A.clock_skew_ms
    && (SCOMP_PUBLISHER_TS.has(o.source_id) || Math.abs(o.fetched_at - o.observed_at) <= A.clock_skew_ms)).length, ok.length), A.valid_timestamp_share);
  const overAttempts = O.filter(o => o.attempts != null && o.attempts > A.max_attempts).length;
  crit.A6_retry_bounded = { value: overAttempts, threshold: 0, pass: overAttempts === 0, retried_share: share(O.filter(o => o.attempts === 2).length, O.filter(o => o.attempts != null).length) };
  const perSlot = {};
  for (const o of O) perSlot[o.slot_ts] = (perSlot[o.slot_ts] || 0) + 1;
  const nSources = Object.keys(SCOMP_SOURCE_REGISTRY).length;
  const dupReadings = R.length - new Set(R.map(r => r.slot_ts)).size;
  const badSlots = Object.values(perSlot).filter(n => n !== nSources).length;
  crit.A7_idempotency = { value: dupReadings + badSlots, threshold: 0, pass: dupReadings + badSlots === 0, duplicate_readings: dupReadings, slots_without_exactly_one_row_per_source: badSlots };
  const silent = O.filter(o => o.status !== 'ok' && !(o.error && String(o.error).trim())).length;
  crit.A8_error_visibility = { value: silent, threshold: 0, pass: silent === 0, failed_observations: O.filter(o => o.status !== 'ok').length };
  const sufficient = expected >= A.min_expected_slots;
  return { version: A.version, window: { start: windowStart, now, expected_slots: expected }, verdict: !sufficient ? 'INSUFFICIENT_WINDOW'
    : Object.values(crit).every(c => c.pass) ? 'PASS' : 'FAIL', criteria: crit, sources: perSource };
}

async function getServerCompositeAcceptance(env, now = Date.now(), hours = 24) {
  const since = Math.floor((now - hours * SCOMP_H) / SCOMP_H) * SCOMP_H;
  try {
    const { results: obs } = await env.DB.prepare('SELECT slot_ts, source_id, status, score, observed_at, fetched_at, attempts, error FROM server_source_observations WHERE slot_ts >= ?').bind(since).all();
    const { results: rd } = await env.DB.prepare('SELECT slot_ts, completeness, below_floor FROM server_composite_readings WHERE slot_ts >= ?').bind(since).all();
    return { ok: true, enabled: env.SERVER_COMPOSITE === '1', ...evaluateCollectionAcceptance(obs || [], rd || [], { now, hours }) };
  } catch (e) {
    return { ok: false, error: /no such table/i.test(String(e.message)) ? 'tables not created: apply db/migrations/0002_server_composite.sql' : String(e.message || e) };
  }
}

export default {
  async scheduled(event, env, ctx) {
    // Three crons share this handler now (see wrangler.toml): "0 6,18 * * *"
    // for the existing technical eval, "*/15 * * * *" for the alert checker,
    // "0 * * * *" (hourly) for the Foufi digest check. Hourly rather than a
    // single fixed daily time because Foufi's actual publish time varies
    // (seen anywhere from morning to evening) — checkFoufiDigest's own dedup
    // (skip if that video_id is already in foufi_digest) makes the other 23
    // hourly runs each day a cheap no-op (one D1 SELECT) rather than 23
    // redundant Gemini video calls, so hourly costs almost nothing extra
    // over guessing a single fixed time and often being late or early.
    if (event.cron === '*/15 * * * *') {
      ctx.waitUntil(evaluateAlerts(env));
      ctx.waitUntil(checkCoinCatalysts(env));
    } else if (event.cron === '0 * * * *') {
      const firstReading = checkFoufiDigest(env);
      ctx.waitUntil(firstReading);
      // Second, detailed reading for CryptoPredict X: inert unless the owner sets FOUFI_DETAIL = "1" (cpx-foufi-detail.js).
      ctx.waitUntil(detailAfterFirst(env, firstReading).catch(e => console.error('Foufi detail failed:', e.message)));
      // Hugo digest (cpx-hugo.js): display only, never used in a score. Never throws.
      ctx.waitUntil(checkHugoDigest(env, normalizeFoufiEvidence).then(r => { if (!r.ok) console.error('Hugo digest failed:', r.error); }));
      ctx.waitUntil(snapshotHyperliquidOi(env).catch(e => console.error('Hyperliquid OI snapshot failed:', e.message)));
      ctx.waitUntil(computeRiskRegimeReading(env).catch(e => console.error('Risk Regime Shock reading failed:', e.message)));
      ctx.waitUntil(snapshotResearchSources(env).catch(e => console.error('Research source snapshots failed:', e.message)));
      // Server-side V1 composite (scomp-v1): inert unless the owner sets SERVER_COMPOSITE = "1".
      // The same provider calls also feed the CryptoPredict X raw store (cpx-raw.js), taken before scoring and saved even
      // when the composite is off or fails.
      const rawNow = Date.now(), { tap: rawTapFn, rows: rawRows } = rawTap(rawNow), raw = { tap: rawTapFn, capture: CAPTURE };
      ctx.waitUntil((env.SERVER_COMPOSITE === '1' ? runServerComposite(env, { now: rawNow, raw }) : collectServerSources(env, { now: rawNow, raw }))
        .catch(e => console.error('Server composite failed:', e.message))
        .then(() => storeRaw(env, rawRows, rawNow)).catch(e => console.error('Raw source store failed:', e.message)));
      ctx.waitUntil(collectExtra(env, { now: rawNow }).catch(e => console.error('Extra raw sources failed:', e.message)));
    } else {
      ctx.waitUntil(runTechnicalEvaluation(env));
      // Once a day (06:00 tick of "0 6,18 * * *"): shadow weight proposal.
      if (new Date(event.scheduledTime || Date.now()).getUTCHours() === 6) {
        ctx.waitUntil(runWeightAdaptation(env).catch(e => console.error('Weight adaptation failed:', e.message)));
      }
    }
  },

  async fetch(request, env) {
    const url = new URL(request.url);
    const corsHeaders = {
      'Access-Control-Allow-Origin': '*',
      'Access-Control-Allow-Methods': 'GET, POST, OPTIONS',
      'Access-Control-Allow-Headers': 'Content-Type, X-App-Secret, X-History-Token',
    };

    // Passkey login, and the lock of the private routes (purchase list, portfolio value).
    const passkeyRoute = await passkeyGate(request, env);
    if (passkeyRoute) return passkeyRoute;
    // No browser and no cache on the way may keep a private answer. Every answer of these routes, errors too, uses corsHeaders.
    if (PRIVATE_ROUTES.includes(url.pathname)) corsHeaders['Cache-Control'] = 'no-store';

    // CryptoPredict X: authenticated read-only context API (raw sources, no scores or forecasts).
    const cpxContextRoute = await handleCryptoPredictContextApi(request, env, "pulseworker-v1");
    if (cpxContextRoute) return cpxContextRoute;

    // GET /weight-adaptation -- read-only: shadow weight proposals, evidence, out-of-sample check.
    if (url.pathname === '/weight-adaptation' && request.method === 'GET') {
      try {
        return new Response(JSON.stringify(await getWeightAdaptation(env)), { headers: { ...corsHeaders, 'Content-Type': 'application/json', 'Cache-Control': 'no-store' } });
      } catch (err) {
        return new Response(JSON.stringify({ ok: false, error: String(err) }), { status: 500, headers: { ...corsHeaders, 'Content-Type': 'application/json' } });
      }
    }

    // GET /server-composite/status -- read-only coverage/freshness/completeness of the server-side collector.
    // GET /server-composite/acceptance?hours=24 -- read-only pass/fail of the collection acceptance criteria.
    if (url.pathname === '/server-composite/acceptance' && request.method === 'GET') {
      const hours = Math.min(168, Math.max(1, parseInt(url.searchParams.get('hours') || '24', 10) || 24));
      return new Response(JSON.stringify(await getServerCompositeAcceptance(env, Date.now(), hours)), { headers: { ...corsHeaders, 'Content-Type': 'application/json', 'Cache-Control': 'no-store' } });
    }
    // GET /server-composite/readings?hours=168 -- read-only hourly server composite readings (V1 app chart).
    if (url.pathname === '/server-composite/readings' && request.method === 'GET') {
      const hours = parseInt(url.searchParams.get('hours') || '168', 10) || 168;
      return new Response(JSON.stringify(await getServerCompositeReadings(env, Date.now(), hours)), { headers: { ...corsHeaders, 'Content-Type': 'application/json', 'Cache-Control': 'public, max-age=300' } });
    }
    if (url.pathname === '/server-composite/status' && request.method === 'GET') {
      const hours = Math.min(24 * 90, Math.max(1, parseInt(url.searchParams.get('hours') || '168', 10) || 168));
      return new Response(JSON.stringify(await getServerCompositeStatus(env, Date.now(), hours)), { headers: { ...corsHeaders, 'Content-Type': 'application/json', 'Cache-Control': 'no-store' } });
    }

    // GET /hl-oi -- read-only scored reading for the V1 composite's "hloi" source.
    if (url.pathname === '/hl-oi' && request.method === 'GET') {
      try {
        return new Response(JSON.stringify(await getHlOiReading(env)), { headers: { ...corsHeaders, 'Content-Type': 'application/json', 'Cache-Control': 'no-store' } });
      } catch (err) {
        return new Response(JSON.stringify({ ok: false, error: String(err) }), { status: 500, headers: { ...corsHeaders, 'Content-Type': 'application/json' } });
      }
    }
    // GET /risk-regime[?history=N] -- scored reading for the V1 composite's "riskregime" source (rrs-v1).
    if (url.pathname === '/risk-regime' && request.method === 'GET') {
      try {
        const hist = Math.max(0, Math.min(336, parseInt(url.searchParams.get('history') || '0', 10) || 0));
        return new Response(JSON.stringify(await getRiskRegimeReading(env, Date.now(), hist)), { headers: { ...corsHeaders, 'Content-Type': 'application/json', 'Cache-Control': 'no-store' } });
      } catch (err) {
        return new Response(JSON.stringify({ ok: false, error: String(err) }), { status: 500, headers: { ...corsHeaders, 'Content-Type': 'application/json' } });
      }
    }
    if (request.method === 'OPTIONS') return new Response(null, { headers: corsHeaders });

    // ---- GET /news-proxy?source=crypto|macro|geopolitics|regulatory ----
    if (url.pathname === '/news-proxy' && request.method === 'GET') {
      const source = url.searchParams.get('source');
      try {
        if (source === 'crypto') {
          const res = await fetch('https://cointelegraph.com/rss');
          if (!res.ok) throw new Error('CoinTelegraph ' + res.status);
          const xml = await res.text();
          return new Response(JSON.stringify({ items: parseRssTitles(xml, 'CoinTelegraph') }), { headers: { ...corsHeaders, 'Content-Type': 'application/json' } });
        }
        if (source === 'macro') {
          const res = await fetch('https://www.investing.com/rss/news_14.rss');
          if (!res.ok) throw new Error('Investing.com ' + res.status);
          const xml = await res.text();
          return new Response(JSON.stringify({ items: parseRssTitles(xml, 'Investing.com Economy') }), { headers: { ...corsHeaders, 'Content-Type': 'application/json' } });
        }
        if (source === 'geopolitics') {
          const res = await fetch('https://feeds.bbci.co.uk/news/world/rss.xml');
          if (!res.ok) throw new Error('BBC World ' + res.status);
          const xml = await res.text();
          return new Response(JSON.stringify({ items: parseRssTitles(xml, 'BBC World News') }), { headers: { ...corsHeaders, 'Content-Type': 'application/json' } });
        }
        if (source === 'regulatory') {
          // Both feeds, per explicit choice — crypto-specific regulatory/legislative
          // coverage (Clarity Act, SEC actions, etc.) that the generic macro/
          // geopolitics feeds above aren't focused on catching. Merged and
          // interleaved by index so one feed being briefly down doesn't wipe out
          // the whole source (best-effort per-feed, not all-or-nothing).
          const feeds = [
            { url: 'https://www.coindesk.com/arc/outboundfeeds/rss/', name: 'CoinDesk' },
            { url: 'https://www.theblock.co/rss.xml', name: 'The Block' },
          ];
          const results = await Promise.allSettled(feeds.map(async f => {
            const res = await fetch(f.url);
            if (!res.ok) throw new Error(f.name + ' ' + res.status);
            return parseRssTitles(await res.text(), f.name);
          }));
          const perFeed = results.map(r => r.status === 'fulfilled' ? r.value : []);
          const merged = [];
          const maxLen = Math.max(...perFeed.map(a => a.length), 0);
          for (let i = 0; i < maxLen; i++) perFeed.forEach(a => { if (a[i]) merged.push(a[i]); });
          if (!merged.length) throw new Error('Both regulatory feeds failed: ' + results.map(r => r.reason?.message).filter(Boolean).join('; '));
          return new Response(JSON.stringify({ items: merged.slice(0, 15) }), { headers: { ...corsHeaders, 'Content-Type': 'application/json' } });
        }
        return new Response(JSON.stringify({ error: 'source doit être crypto, macro, geopolitics ou regulatory' }), { status: 400, headers: corsHeaders });
      } catch (err) {
        return new Response(JSON.stringify({ error: err.message }), { status: 502, headers: corsHeaders });
      }
    }

    // ---- GET /whale-proxy — Whale Alert mirrors its own feed (same data that
    // costs $29.95-$699/mo via their official API) to a public Telegram
    // channel for free: t.me/s/whale_alert_io. That /s/ path is Telegram's
    // documented public-preview feature (built for embedding), not a scraping
    // workaround — different situation from scraping X, which has no
    // equivalent free/intentional public surface.
    // Parses the alert PATTERN directly out of the page's visible text
    // ("821 $BTC (52,363,952 USD) transferred from #Kraken to unknown
    // wallet") rather than depending on Telegram's exact div/class names —
    // the pattern is confirmed stable (verified against the live page before
    // writing this), the class names are not, and depending on the latter
    // would be the most fragile possible choice for a page with no documented
    // schema. Mint/burn events ("250,000,000 $USDC ... minted at USDC
    // Treasury") and analysis/story posts are deliberately NOT captured —
    // only wallet-to-wallet transfers are a directional flow signal.
    // No per-item timestamp extraction — the preview page only ever returns
    // roughly the last ~20 messages, which is used as-is as "recent" rather
    // than filtered to a precise window; simpler and far more robust than
    // pairing timestamps to messages via fragile positional matching. ----
    if (url.pathname === '/whale-proxy' && request.method === 'GET') {
      try {
        // A default Workers fetch() sends no User-Agent, which can make
        // Telegram (and many sites) serve a stripped-down/empty response
        // instead of the real page — this mimics a normal browser request.
        const res = await fetch('https://t.me/s/whale_alert_io', {
          headers: {
            'User-Agent': 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/124.0.0.0 Safari/537.36',
            'Accept-Language': 'en-US,en;q=0.9',
          },
        });
        if (!res.ok) throw new Error('Telegram t.me ' + res.status);
        const html = await res.text();
        const plain = html
          .replace(/<script[\s\S]*?<\/script>/g, ' ')
          .replace(/<style[\s\S]*?<\/style>/g, ' ')
          .replace(/<br\s*\/?>/gi, '\n')
          .replace(/<\/div>/gi, '\n')
          .replace(/<[^>]+>/g, ' ')
          // Generic numeric HTML entity decode (&#36; or &#036; or any other
          // zero-padding — parseInt tolerates leading zeros) instead of
          // hardcoding specific entities one at a time and finding a new bug
          // for each padding variant, which is exactly what happened here.
          .replace(/&#0*(\d+);/g, (_, code) => String.fromCharCode(parseInt(code, 10)))
          .replace(/&amp;/g, '&').replace(/&quot;/g, '"')
          .replace(/[ \t]+/g, ' ');
        const re = /([\d,]+(?:\.\d+)?)\s+\$([A-Z0-9]{2,10})\s+\(([\d,]+)\s*USD\)\s+transferred from ([^\n]+?) to ([^\n]+?)(?=\n|$)/g;
        const items = [];
        let m;
        while ((m = re.exec(plain)) !== null && items.length < 50) {
          items.push({
            qty: parseFloat(m[1].replace(/,/g, '')),
            symbol: m[2],
            usd: parseFloat(m[3].replace(/,/g, '')),
            from: m[4].trim().replace(/\s*Details.*$/, ''),
            to: m[5].trim().replace(/\s*Details.*$/, ''),
          });
        }
        // If nothing matched, include a real text sample rather than guess at
        // another regex fix blindly — this shows EXACTLY what the text looks
        // like around a real transfer mention (spacing, hidden characters,
        // unexpected formatting) so the next fix is evidence-based. Char
        // codes (numbers) are included too, immune to any HTML
        // re-interpretation that could silently mislead a text sample alone
        // (exactly what happened with the first attempt at this).
        let debug;
        if (items.length === 0) {
          const idx = plain.indexOf('transferred');
          const sampleAroundTransferred = idx >= 0 ? plain.slice(Math.max(0, idx - 150), idx + 150) : null;
          const tickerMatch = plain.match(/\d\s*.{0,4}(USDT|USDC|BTC|ETH|SOL|LINK)\b/);
          const charsBeforeTicker = tickerMatch
            ? tickerMatch[0].split('').map(c => ({ char: c, code: c.charCodeAt(0) }))
            : null;
          debug = {
            htmlLength: html.length,
            containsTransferredWord: plain.includes('transferred'),
            containsDollarSign: plain.includes('$'),
            sampleAroundTransferred,
            charsBeforeTicker,
          };
        }
        return new Response(JSON.stringify({ items, ...(debug ? { debug } : {}) }), { headers: { ...corsHeaders, 'Content-Type': 'application/json' } });
      } catch (err) {
        return new Response(JSON.stringify({ error: err.message }), { status: 502, headers: corsHeaders });
      }
    }

    // ---- GET /strc-proxy — Strategy's (MSTR) "Stretch" perpetual preferred
    // (STRC), fetched the same way as 9 Magnificent (Yahoo Finance v8/chart,
    // same unofficial-endpoint caveats apply). Deliberately a SEPARATE route
    // rather than folding into NINE_MAG_SYMBOLS above: that route's
    // semantics (market-cap weighting, SpaceX-style IPO dampening, a 3.5%
    // move threshold tuned for common-stock volatility) don't fit STRC,
    // which is a par-anchored ($100) low-volatility-by-design instrument —
    // even its real stress episodes played out as a gradual drift over
    // weeks, not single-day spikes. Confirmed via research (Strategy's own
    // June 29 2026 policy announcement, SEC 8-Ks, CoinDesk coverage) before
    // building: Strategy's stated target is STRC trading in a $99-$100
    // range; real deviations below that have historically correlated with
    // thin dividend-reserve coverage and, in the worst case, forced BTC
    // sales specifically to fund dividends — this is a health/stress proxy
    // for the whole capital-raising machine, not a simple "higher=bullish"
    // signal. See strcHealthScore on the frontend for the scoring logic
    // this feeds. ----
    if (url.pathname === '/strc-proxy' && request.method === 'GET') {
      try {
        const yUrl = `https://query1.finance.yahoo.com/v8/finance/chart/STRC?interval=1d&range=3mo`;
        const res = await fetch(yUrl, {
          headers: { 'User-Agent': 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/124.0.0.0 Safari/537.36' },
        });
        if (!res.ok) throw new Error('STRC ' + res.status);
        const json = await res.json();
        const result = json?.chart?.result?.[0];
        const meta = result?.meta;
        if (!meta || meta.regularMarketPrice == null) throw new Error('STRC no price data');
        const timestamps = result.timestamp || [];
        const closes = result.indicators?.quote?.[0]?.close || [];
        const series = timestamps.map((t, i) => ({ ts: t * 1000, close: closes[i] })).filter((p) => p.close != null);
        // Same fix already proven necessary for 9 Magnificent: derive
        // prevClose from the daily series itself, not meta.previousClose/
        // chartPreviousClose, which reflects the close before the requested
        // 3mo RANGE began rather than yesterday's actual close.
        const prevClose = series.length >= 2 ? series[series.length - 2].close : (meta.previousClose ?? meta.chartPreviousClose);
        const pct = prevClose ? ((meta.regularMarketPrice - prevClose) / prevClose) * 100 : null;
        return new Response(JSON.stringify({
          price: meta.regularMarketPrice, prevClose, pct, series, ts: Date.now(),
        }), { headers: { ...corsHeaders, 'Content-Type': 'application/json' } });
      } catch (err) {
        return new Response(JSON.stringify({ error: err.message }), { status: 502, headers: corsHeaders });
      }
    }

    // ---- GET /stock-proxy — "9 Magnificent" (Broadcom, Apple, Tesla,
    // Microsoft, Meta, Alphabet, Amazon, Nvidia, SpaceX), fetched server-side
    // via Yahoo Finance's v8/finance/chart endpoint. This is an unofficial,
    // undocumented API — no CORS header for arbitrary browser origins
    // either way, hence the proxy — and it has a documented history of
    // access changes (the older v7/finance/quote endpoint was locked down
    // in late 2024/2025; v8/chart is the current working replacement). No
    // evidence found of the Binance/Bybit-style hard geoblock against cloud
    // IPs specifically, but this is inherently less stable than a real
    // published API and may need re-checking if it stops working. ----
    const NINE_MAG_SYMBOLS = ['NVDA', 'AVGO', 'AAPL', 'MSFT', 'GOOGL', 'AMZN', 'META', 'TSLA', 'SPCX'];
    // NINE_MAG_NEWS_THRESHOLD_PCT now declared at top-level (see near
    // COIN_KEYWORDS above) -- shared with checkCoinCatalysts(), which needs
    // the same threshold. Removed the duplicate that used to be declared
    // right here.
    if (url.pathname === '/stock-proxy' && request.method === 'GET') {
      // ?granularity=intraday — 5-minute candles over the current/most
      // recent trading session, for the 24H tab specifically. Separate
      // request shape from the daily/3mo one used for 7D/30D/90D (stocks
      // only trade ~6.5h/day, so "24H" here means "today's session," the
      // conventional meaning on stock dashboards, not a literal rolling
      // 24-hour clock). range=2d as a buffer so there's still a session to
      // show if markets are currently closed (evening/weekend). Only
      // fetched when the client actually requests this tab, not on every
      // regular refresh, given this source's documented fragility.
      const isIntraday = url.searchParams.get('granularity') === 'intraday';
      try {
        const results = await Promise.allSettled(NINE_MAG_SYMBOLS.map(async (sym) => {
          // range=3mo — enough history that range-tab switching (7D/30D/90D)
          // can slice client-side from one fetch, rather than re-calling
          // this unofficial endpoint on every range switch.
          const yUrl = isIntraday
            ? `https://query1.finance.yahoo.com/v8/finance/chart/${sym}?interval=5m&range=2d`
            : `https://query1.finance.yahoo.com/v8/finance/chart/${sym}?interval=1d&range=3mo`;
          const res = await fetch(yUrl, {
            headers: { 'User-Agent': 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/124.0.0.0 Safari/537.36' },
          });
          if (!res.ok) throw new Error(sym + ' ' + res.status);
          const json = await res.json();
          const result = json?.chart?.result?.[0];
          const meta = result?.meta;
          if (!meta || meta.regularMarketPrice == null) throw new Error(sym + ' no price data');
          const timestamps = result.timestamp || [];
          const closes = result.indicators?.quote?.[0]?.close || [];
          const series = timestamps.map((t, i) => ({ ts: t * 1000, close: closes[i] })).filter((p) => p.close != null);
          // FIX: meta.previousClose / chartPreviousClose became unreliable
          // once range was extended to 3mo (confirmed via real screenshot
          // evidence: "24h" cards showing -9% to +26%, which are implausible
          // as one-day moves but match 1-3 month reality almost exactly —
          // chartPreviousClose appears to reflect the close before the
          // requested RANGE began, not yesterday). Derive prevClose directly
          // from the daily series instead — the second-to-last point vs the
          // last — removing dependency on that ambiguous meta field. For
          // intraday requests, keep using meta's previousClose (a genuine
          // prior-session close, appropriate here since the series itself
          // is 5-minute intrasession data, not daily closes).
          const prevClose = isIntraday
            ? (meta.previousClose ?? meta.chartPreviousClose)
            : (series.length >= 2 ? series[series.length - 2].close : (meta.previousClose ?? meta.chartPreviousClose));
          const pct = prevClose ? ((meta.regularMarketPrice - prevClose) / prevClose) * 100 : null;
          // Targeted, threshold-triggered news — only for daily-mode
          // requests (not every 24H-tab click) and only when the move is
          // large enough to plausibly have a real cause worth explaining.
          // Reuses the same generic RSS parser already used for the
          // crypto/macro news-proxy above, against Yahoo's per-ticker feed
          // (same trusted domain already confirmed working for this Worker,
          // not a new unvetted source). Non-fatal if it fails — the price
          // data itself doesn't depend on this succeeding.
          let headlines = null;
          if (!isIntraday && pct != null && Math.abs(pct) >= NINE_MAG_NEWS_THRESHOLD_PCT) {
            try {
              const newsRes = await fetch(`https://feeds.finance.yahoo.com/rss/2.0/headline?s=${sym}&region=US&lang=en-US`, {
                headers: { 'User-Agent': 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/124.0.0.0 Safari/537.36' },
              });
              if (newsRes.ok) {
                const xml = await newsRes.text();
                headlines = parseRssTitles(xml, sym).slice(0, 3);
              }
            } catch (e) { /* non-fatal — omit headlines, price data still returned */ }
          }
          return { sym, price: meta.regularMarketPrice, prevClose, marketCap: meta.marketCap ?? null, series, pct, headlines };
        }));
        const quotes = {};
        results.forEach((r, i) => {
          const sym = NINE_MAG_SYMBOLS[i];
          if (r.status === 'fulfilled') quotes[sym] = { price: r.value.price, prevClose: r.value.prevClose, marketCap: r.value.marketCap, series: r.value.series, pct: r.value.pct, headlines: r.value.headlines };
          else quotes[sym] = { error: r.reason?.message || String(r.reason) };
        });
        return new Response(JSON.stringify({ quotes, ts: Date.now() }), { headers: { ...corsHeaders, 'Content-Type': 'application/json' } });
      } catch (err) {
        return new Response(JSON.stringify({ error: err.message }), { status: 502, headers: corsHeaders });
      }
    }

    // ---- POST /whale-analysis — LLM narration of the whale transfers
    // CryptoPulse already fetched and classified (exchange outflow/inflow),
    // plus any concentration/bidirectional/high-volume flags CryptoPulse
    // already detected (deterministic threshold checks, not an LLM judgment).
    // Same rule as /trader-analysis: the Worker only explains numbers/flags
    // it's given, it never computes, invents, or second-guesses one.
    // Written for someone with no trading background — explains outflow/
    // inflow in plain terms the first time, leads with any elevated-activity
    // flag if present, and is explicitly forbidden from calling this "smart
    // money" or predicting price, since this data has no entity-level
    // attribution and isn't backtested. ----
    if (url.pathname === '/whale-analysis' && request.method === 'POST') {
      try {
        const { transfers, concentration } = await request.json();
        if (!Array.isArray(transfers) || !transfers.length) {
          return new Response(JSON.stringify({ error: 'transfers[] requis et non vide' }), { status: 400, headers: corsHeaders });
        }
        const lines = transfers.slice(0, 10).map(t =>
          `${t.symbol} $${(t.usd / 1e6).toFixed(1)}M moved from "${t.from}" to "${t.to}" — classified as ${t.direction === 'outflow' ? 'OUTFLOW (left a named exchange for an unlabeled wallet)' : 'INFLOW (moved from an unlabeled wallet onto a named exchange)'}`
        ).join('\n');
        const flagLines = (concentration?.flags || []).map(f =>
          f.type === 'concentration'
            ? `CONCENTRATION FLAG: ${f.count} separate transfers all involved "${f.exchange}" in this snapshot (already detected by CryptoPulse, a fixed threshold of 3+, not an LLM judgment call)`
            : `BIDIRECTIONAL FLAG: "${f.exchange}" shows BOTH outflow ($${(f.outflowUsd / 1e6).toFixed(1)}M) AND inflow ($${(f.inflowUsd / 1e6).toFixed(1)}M) at the same time in this snapshot`
        ).join('\n');
        const volumeLine = concentration?.highVolume
          ? `HIGH VOLUME FLAG: total moved across all listed transfers is $${(concentration.totalUsd / 1e6).toFixed(0)}M in this single snapshot (already flagged by CryptoPulse against a fixed $500M floor, not a calibrated historical baseline)`
          : '';
        const prompt = `You are explaining a list of recent large cryptocurrency exchange movements to someone with NO trading background, in the simplest possible everyday language.

DATA (each line is one real transfer that already happened; OUTFLOW/INFLOW labels were already determined, do not recompute or second-guess them):
${lines}

PATTERN FLAGS (already detected by CryptoPulse using fixed threshold checks — do NOT invent your own flags, do NOT decide something is elevated on your own judgment, only narrate what's listed here; if this section is empty, say plainly that nothing unusual stood out this time):
${flagLines || volumeLine ? [flagLines, volumeLine].filter(Boolean).join('\n') : '(none this cycle)'}

RULES:
- If any PATTERN FLAG is present, lead your answer with it in plain language — this is the most important thing to communicate. Explain concentration as "an unusually large number of transfers all touching the same exchange, which is more attention-worthy than one transfer alone." Explain bidirectional as "money moving in AND out of the same exchange around the same time, which often means active repositioning or uncertainty rather than a clean one-directional trend."
- Frame any flag as "elevated activity worth being aware of," NEVER as "volatility is about to increase" or any other price prediction — you were not given data that validates a volatility forecast, only a pattern-concentration check.
- The very first time you use the word "outflow" or "inflow" in your answer, briefly explain what it means in plain words (outflow = coins left an exchange for a private wallet, often read as someone moving funds off the exchange rather than preparing to sell; inflow = coins moved onto an exchange, often read as possible preparation to trade or sell, though it could also just mean depositing for other reasons).
- Do NOT call any of this "smart money" — there is no information here about WHO moved these coins, only that a named exchange was on one side.
- Do NOT state or imply that this predicts a future price move, even when a pattern flag is present. This is not backtested or statistically validated.
- End with one plain sentence reminding the reader that a single transfer usually means very little on its own, and this is background context, not a signal to act on.
- Keep the entire answer to 4-6 short sentences, no jargon, no markdown symbols.`;
        const result = await env.AI.run('@cf/meta/llama-3.1-8b-instruct-fast', {
          messages: [{ role: 'user', content: prompt }],
          max_tokens: 400,
        });
        const text = typeof result.response === 'string' ? result.response : JSON.stringify(result.response || '');
        if (!text) throw new Error('Empty model response');
        return new Response(JSON.stringify({ analysis: text.trim(), ts: Date.now() }), {
          headers: { ...corsHeaders, 'Content-Type': 'application/json', 'Cache-Control': 'no-store' },
        });
      } catch (err) {
        return new Response(JSON.stringify({ error: err.message }), { status: 500, headers: corsHeaders });
      }
    }

    // ---- POST /whale-log — persists what the client already fetched and
    // classified (CryptoPulse's own /whale-proxy call, its own exchange-vs-
    // unknown-wallet classification, its own concentration/bidirectional/
    // high-volume flag detection) into D1. This route computes NOTHING new
    // and never re-derives direction or flags — it only writes down numbers
    // the client already has, the same "log what's already being fetched"
    // principle already used for other tiles. Built specifically because
    // whale activity had NO persistence at all — confirmed via a direct D1
    // table listing that no such table existed, meaning it could never be
    // checked against real-world figures the way ETF flows just were.
    // Fires once per client-side whale-tile render (whenever the Sentiment
    // tab is visited with real data available) — not cron-driven, so
    // history density depends on how often the app is actually used, not a
    // uniform snapshot cadence. No deduplication guard: near-duplicate
    // entries from repeated visits in one sitting are accepted as a
    // reasonable tradeoff for staying simple; revisit only if the table
    // grows enough to matter. ----
    if (url.pathname === '/whale-log' && request.method === 'POST') {
      try {
        const { transfers, concentration } = await request.json();
        const list = Array.isArray(transfers) ? transfers : [];
        let inflowCount = 0, outflowCount = 0, inflowUsd = 0, outflowUsd = 0;
        list.forEach((t) => {
          if (t.direction === 'inflow') { inflowCount++; inflowUsd += t.usd || 0; }
          else if (t.direction === 'outflow') { outflowCount++; outflowUsd += t.usd || 0; }
        });
        await env.DB.prepare(
          'INSERT INTO whale_snapshots (ts, total_usd, elevated, inflow_count, outflow_count, inflow_usd, outflow_usd, transfers_json) VALUES (?,?,?,?,?,?,?,?)'
        ).bind(
          Date.now(), concentration?.totalUsd || 0, concentration?.elevated ? 1 : 0,
          inflowCount, outflowCount, inflowUsd, outflowUsd, JSON.stringify(list)
        ).run();
        return new Response(JSON.stringify({ ok: true }), { headers: { ...corsHeaders, 'Content-Type': 'application/json' } });
      } catch (err) {
        return new Response(JSON.stringify({ error: err.message }), { status: 500, headers: corsHeaders });
      }
    }

    // ---- GET /whale-history?days=N — aggregated daily totals, for
    // checking logged whale activity against real-world reporting (e.g. a
    // news figure like "$1.2B this week") without pulling every raw
    // snapshot client-side. ----
    // ---- GET /coin-catalyst-log?coin=BTC|LINK&limit=N — recent catalyst
    // checks. See checkCoinCatalysts's comment for the full design.
    if (url.pathname === '/coin-catalyst-log' && request.method === 'GET') {
      try {
        const coin = (url.searchParams.get('coin') || '').toUpperCase();
        const limit = Math.min(50, parseInt(url.searchParams.get('limit') || '10', 10));
        let query, binding;
        if (coin === 'BTC' || coin === 'LINK') {
          query = 'SELECT * FROM coin_catalyst_log WHERE coin = ? ORDER BY ts DESC LIMIT ?';
          binding = [coin, limit];
        } else {
          query = 'SELECT * FROM coin_catalyst_log ORDER BY ts DESC LIMIT ?';
          binding = [limit];
        }
        const { results } = await env.DB.prepare(query).bind(...binding).all();
        return new Response(JSON.stringify({ ok: true, entries: results }), { headers: { ...corsHeaders, 'Content-Type': 'application/json' } });
      } catch (err) {
        return new Response(JSON.stringify({ ok: false, error: err.message }), { status: 500, headers: corsHeaders });
      }
    }

    if (url.pathname === '/whale-history' && request.method === 'GET') {
      try {
        const days = Math.min(90, parseInt(url.searchParams.get('days') || '7', 10));
        const since = Date.now() - days * 86400000;
        const { results } = await env.DB.prepare(
          `SELECT
             strftime('%Y-%m-%d', ts / 1000, 'unixepoch') as day,
             COUNT(*) as snapshots,
             SUM(inflow_usd) as inflow_usd,
             SUM(outflow_usd) as outflow_usd,
             SUM(inflow_count) as inflow_count,
             SUM(outflow_count) as outflow_count,
             SUM(CASE WHEN elevated=1 THEN 1 ELSE 0 END) as elevated_snapshots
           FROM whale_snapshots WHERE ts >= ? GROUP BY day ORDER BY day ASC`
        ).bind(since).all();
        return new Response(JSON.stringify({ days: results }), { headers: { ...corsHeaders, 'Content-Type': 'application/json' } });
      } catch (err) {
        return new Response(JSON.stringify({ error: err.message }), { status: 500, headers: corsHeaders });
      }
    }

    // ---- POST /portfolio-log — persists a total-portfolio-value snapshot
    // the client already computed (same "log what's already being fetched/
    // computed" principle as /whale-log), enabling a genuine intraday 24H
    // chart. This is a NEW, fully separate table from anything the existing
    // 1W/1M/3M/YTD/All views use (those stay computed live client-side from
    // transaction history + historical daily prices, completely untouched
    // by this) — purely additive, cannot affect the existing daily views
    // even if this table were empty or wrong. Stores both USD and EUR at
    // log time (not just one, converted later) so the 24H chart can switch
    // currency without needing a live FX rate applied to historical points.
    // Also stores per-asset prices (prices_json) — needed for feature
    // parity with the other ranges, where selecting a specific coin shows
    // ITS price, not total portfolio value. Without this the 24H view could
    // only ever show the total, regardless of which coin chip was active. ----
    if (url.pathname === '/portfolio-log' && request.method === 'POST') {
      try {
        const { value_usd, value_eur, fx, prices } = await request.json();
        if (value_usd == null) throw new Error('value_usd required');
        await env.DB.prepare(
          'INSERT INTO portfolio_snapshots (ts, value_usd, value_eur, fx, prices_json) VALUES (?,?,?,?,?)'
        ).bind(Date.now(), value_usd, value_eur ?? null, fx ?? null, prices ? JSON.stringify(prices) : null).run();
        return new Response(JSON.stringify({ ok: true }), { headers: { ...corsHeaders, 'Content-Type': 'application/json' } });
      } catch (err) {
        return new Response(JSON.stringify({ error: err.message }), { status: 500, headers: corsHeaders });
      }
    }

    // ---- POST /txs-backup, GET /txs-backup — automatic server-side backup
    // of the user's real transaction ledger. Exists specifically because
    // this already happened: browser storage got evicted mid-session,
    // CryptoPulse silently fell back to a stale build-time snapshot, and
    // six weeks of real transactions vanished from every number in the app
    // with zero warning. localStorage is fine as the primary store, but it
    // had no backup at all -- this is that backup, not a replacement.
    //
    // KNOWN GAP, DELIBERATE: this route has no auth yet (the audit that
    // flagged this exact endpoint class also flagged the fix -- a shared
    // secret header -- which needs the user to set a Worker secret I can't
    // set myself). Until that's added, this write route is exactly as
    // exposed as the existing unauthenticated ones (/portfolio-log,
    // /whale-log). The shape validation below is a partial mitigation
    // (rejects obviously-malformed payloads), not a substitute for real
    // auth -- a determined attacker could still write a plausible-looking
    // fake backup. Flagging this loudly rather than quietly shipping a
    // write endpoint that looks "done."
    // Extracted into its own named function specifically so it's testable
    // in isolation (see PulseWorker/tests/txs-backup-validation.test.js) --
    // this is the one thing standing between this unauthenticated route and
    // a malformed/malicious payload actually landing in D1, worth pinning
    // down with real test cases rather than trusting it by inspection alone.
    function isValidTxsPayload(txs) {
      if (!Array.isArray(txs)) return { valid: false, error: 'txs[] required' };
      if (txs.length > 5000) return { valid: false, error: 'txs[] too large (max 5000) -- refusing, this looks wrong' };
      const allValid = txs.every(t => t && typeof t.asset === 'string' && typeof t.date === 'string'
        && (t.type === 'buy' || t.type === 'sell') && typeof t.qty === 'number' && t.qty > 0);
      if (!allValid) return { valid: false, error: 'one or more transactions missing required fields (asset, date, type, qty) -- refusing the whole batch rather than silently backing up something malformed' };
      return { valid: true };
    }

    if (url.pathname === '/txs-backup' && request.method === 'POST') {
      try {
        // `version` is the number of the list that the page read before. The database compares and writes in one statement,
        // so when two devices save at the same time, one is refused and must read again. A page from before this rule sends none.
        const { txs, version } = await request.json();
        if (version !== undefined && !(Number.isSafeInteger(version) && version >= 0)) throw new Error('bad version');
        const check = isValidTxsPayload(txs);
        if (!check.valid) throw new Error(check.error);
        const json = JSON.stringify(txs);
        if (json.length > 2_000_000) throw new Error('payload too large -- refusing');
        const saved = version === undefined
          ? await env.DB.prepare('INSERT INTO txs_backup (ts, n_txs, txs_json) VALUES (?,?,?)').bind(Date.now(), txs.length, json).run()
          : await env.DB.prepare('INSERT INTO txs_backup (ts, n_txs, txs_json) SELECT ?,?,? WHERE COALESCE((SELECT MAX(id) FROM txs_backup),0)=?').bind(Date.now(), txs.length, json, version).run();
        if (version !== undefined && saved.meta.changes !== 1) return new Response(JSON.stringify({ ok: false, error: 'changed' }), { status: 409, headers: { ...corsHeaders, 'Content-Type': 'application/json' } });
        // By number, not by time: two saves in the same moment can have their times in the wrong order.
        await env.DB.prepare('DELETE FROM txs_backup WHERE id NOT IN (SELECT id FROM txs_backup ORDER BY id DESC LIMIT 10)').run();
        return new Response(JSON.stringify({ ok: true }), { headers: { ...corsHeaders, 'Content-Type': 'application/json' } });
      } catch (err) {
        return new Response(JSON.stringify({ ok: false, error: err.message }), { status: 400, headers: { ...corsHeaders, 'Content-Type': 'application/json' } });
      }
    }
    if (url.pathname === '/txs-backup' && request.method === 'GET') {
      try {
        const row = await env.DB.prepare('SELECT id, ts, n_txs, txs_json FROM txs_backup ORDER BY id DESC LIMIT 1').first();
        if (!row) return new Response(JSON.stringify({ ok: true, found: false, version: 0 }), { headers: { ...corsHeaders, 'Content-Type': 'application/json' } });
        return new Response(JSON.stringify({ ok: true, found: true, version: row.id, ts: row.ts, n_txs: row.n_txs, txs: JSON.parse(row.txs_json) }), { headers: { ...corsHeaders, 'Content-Type': 'application/json' } });
      } catch (err) {
        return new Response(JSON.stringify({ ok: false, error: err.message }), { status: 500, headers: corsHeaders });
      }
    }

    // ---- GET /portfolio-history?hours=N — raw snapshots for the 24H chart. ----
    // FIX: real bug, confirmed via D1 — found a pair of snapshots 46 seconds
    // apart with byte-for-byte identical prices_json but a $312.88 difference
    // in value_usd. Since the client computes value_usd and prices from the
    // SAME loop over the SAME price variable, identical prices ruled out any
    // price-fetch staleness (already guarded client-side, see CryptoPulse's
    // allHeldPricesLive comment) — the only remaining explanation is the
    // client's HOLDINGS (state.txs, per-device localStorage) differing
    // between sessions. Root cause: the client's plausibility guard
    // (lastLoggedPortfolioUsd) is a plain JS variable that resets on every
    // page load, so a fresh tab/device/session's FIRST snapshot is
    // completely unguarded — if that session's localStorage happens to be
    // out of sync (missed a CSV import, stale cache, etc.), its one bad
    // snapshot logs freely, then the next healthy session's snapshot
    // "corrects" it moments later, producing a V-shaped spike-and-recover.
    // Fixed the client-side gap too (seeds from the real last-logged value
    // now, not null) — this read-side filter is the second, independent
    // layer: it protects the chart regardless of which client logged the
    // bad point, including ones running an older cached page that never
    // got the client-side fix.
    //
    // Run-aware, not single-point: the real data showed most bad readings
    // repeat for several consecutive logs within a session (same wrong
    // localStorage state gets logged on every render until that tab closes
    // or corrects), not just once — an earlier single-point-only version of
    // this filter caught only 2 of 27 confirmed-bad points in this session's
    // actual data. This version tracks an accepted baseline and, whenever a
    // point diverges past `threshold`, scans forward for the run of
    // consecutive divergent points; if values return within `threshold` of
    // the pre-run baseline afterward, the ENTIRE run is dropped regardless
    // of length. If they never return before the data ends, the run is kept
    // — a genuine deposit/withdrawal doesn't self-reverse, so real portfolio
    // changes are never touched by this. Verified against this session's
    // full real dataset: removed all 27 anomalous points (all in the
    // $2142-2154 range), kept all 169 legitimate ones (all in the real
    // $2452-2473 band) — zero false positives or negatives on this sample.
    function filterSnapshotSpikes(points, threshold = 0.08) {
      if (points.length < 3) return points;
      const out = [];
      let i = 0;
      while (i < points.length) {
        const baseline = out.length ? out[out.length - 1].value_usd : null;
        if (baseline == null || !points[i].value_usd || Math.abs(points[i].value_usd - baseline) / baseline <= threshold) {
          out.push(points[i]); i++; continue;
        }
        let j = i;
        while (j < points.length && points[j].value_usd && Math.abs(points[j].value_usd - baseline) / baseline > threshold) j++;
        const returned = j < points.length && points[j].value_usd && Math.abs(points[j].value_usd - baseline) / baseline <= threshold;
        if (returned) {
          i = j; // whole run [i, j) was a temporary excursion that came back — drop it
        } else {
          while (i < j) { out.push(points[i]); i++; } // never returned — keep, not proven to be a spike
        }
      }
      return out;
    }
    if (url.pathname === '/portfolio-history' && request.method === 'GET') {
      try {
        const hours = Math.min(168, parseInt(url.searchParams.get('hours') || '24', 10));
        const since = Date.now() - hours * 3600000;
        const { results } = await env.DB.prepare(
          'SELECT ts, value_usd, value_eur, prices_json FROM portfolio_snapshots WHERE ts >= ? ORDER BY ts ASC'
        ).bind(since).all();
        return new Response(JSON.stringify({ points: filterSnapshotSpikes(results) }), { headers: { ...corsHeaders, 'Content-Type': 'application/json' } });
      } catch (err) {
        return new Response(JSON.stringify({ error: err.message }), { status: 500, headers: corsHeaders });
      }
    }
    // ---- GET /price-history-backfill?coin=BTC — canonical daily closes,
    // last 90 days, server-side. See fetchPriceHistoryBackfill's comment
    // for the full root-cause writeup this exists to fix. ----
    if (url.pathname === '/price-history-backfill' && request.method === 'GET') {
      try {
        const coin = (url.searchParams.get('coin') || '').toUpperCase();
        if (!CG_IDS[coin]) return new Response(JSON.stringify({ ok: false, error: 'unknown coin' }), { status: 400, headers: { ...corsHeaders, 'Content-Type': 'application/json' } });
        const prices = await fetchPriceHistoryBackfill(coin);
        return new Response(JSON.stringify({ ok: true, coin, prices }), { headers: { ...corsHeaders, 'Content-Type': 'application/json' } });
      } catch (err) {
        return new Response(JSON.stringify({ ok: false, error: err.message }), { status: 500, headers: corsHeaders });
      }
    }
    // modeled liquidation levels (leverage-tier calculation on real
    // Hyperliquid mark price + funding), the crowding/elevated flags, and the
    // monthly persistence check — all already computed by CryptoPulse, the
    // Worker only explains them. Gives a DAILY reading (today's snapshot) and
    // a separate MONTHLY reading (has this crowding been persistent or is it
    // new) for the focus asset, since those are genuinely different
    // information, not the same snapshot restated twice. Explicitly
    // forbidden from treating the model as measured real positions or a
    // price prediction — every public liquidation heatmap makes the same
    // entry-price assumption this does, and says so; this must too. ----
    if (url.pathname === '/liquidation-analysis' && request.method === 'POST') {
      try {
        const { assets, focus, chartContext } = await request.json();
        if (!assets || typeof assets !== 'object' || !Object.keys(assets).length) {
          return new Response(JSON.stringify({ error: 'assets{} requis et non vide' }), { status: 400, headers: corsHeaders });
        }
        const lines = Object.entries(assets).map(([sym, d]) => {
          const levelsStr = (d.levels || []).map(l =>
            `${l.leverage}x: long liq $${l.longLiq.toFixed(l.longLiq < 10 ? 4 : 0)}, short liq $${l.shortLiq.toFixed(l.shortLiq < 10 ? 4 : 0)}`
          ).join(' | ');
          const crowdStr = d.flags?.crowded
            ? `${d.flags.crowdedSide === 'long' ? 'LONGS' : 'SHORTS'} crowded (premium ${d.premiumPct >= 0 ? '+' : ''}${d.premiumPct.toFixed(1)}% APR), nearest ${d.flags.crowdedSide} liq level is ${d.flags.nearestDistPct.toFixed(1)}% away${d.flags.elevated ? ' — ELEVATED FLAG (within the 8% proximity threshold)' : ''}`
            : `balanced, no strongly crowded side (premium ${d.premiumPct >= 0 ? '+' : ''}${d.premiumPct.toFixed(1)}% APR)`;
          const monthlyStr = d.monthly
            ? `Monthly persistence: this same side has been dominant in ${d.monthly.pct}% of the last ${d.monthly.count} logged readings`
            : 'Monthly persistence: not enough logged history yet to say whether this is new or sustained';
          return `${sym}: mark price $${d.markPx.toFixed(d.markPx < 10 ? 4 : 0)}. Modeled liquidation levels (assuming a position opened at today's price): ${levelsStr}. Crowding: ${crowdStr}. ${monthlyStr}.`;
        }).join('\n');
        // The actual heatmap the user is looking at (specific asset + range
        // currently selected) — the real "next fresh cluster" prices computed
        // the SAME way the chart itself draws them, so the narration can cite
        // real numbers from the visible graph instead of only the coarser
        // per-tier snapshot above.
        let chartLine = '';
        if (chartContext && chartContext.livePrice) {
          const pctAbove = chartContext.nextClusterAbove != null ? ((chartContext.nextClusterAbove - chartContext.livePrice) / chartContext.livePrice * 100) : null;
          const pctBelow = chartContext.nextClusterBelow != null ? ((chartContext.livePrice - chartContext.nextClusterBelow) / chartContext.livePrice * 100) : null;
          chartLine = `\n\nCURRENT GRAPH (${chartContext.asset}, ${chartContext.range} view — this is literally what the user is looking at right now): live price $${chartContext.livePrice.toFixed(chartContext.livePrice < 10 ? 4 : 0)}. `
            + (pctAbove != null ? `Nearest fresh (un-eaten) significant cluster ABOVE price: $${chartContext.nextClusterAbove.toFixed(chartContext.nextClusterAbove < 10 ? 4 : 0)}, which is ${pctAbove.toFixed(1)}% higher. ` : 'No significant fresh cluster above price in the visible range. ')
            + (pctBelow != null ? `Nearest fresh (un-eaten) significant cluster BELOW price: $${chartContext.nextClusterBelow.toFixed(chartContext.nextClusterBelow < 10 ? 4 : 0)}, which is ${pctBelow.toFixed(1)}% lower.` : 'No significant fresh cluster below price in the visible range.');
          // Probability of reaching each cluster within the current horizon —
          // computed by CryptoPulse using the same volatility model already
          // used for Break-even Probability elsewhere in the app, NOT
          // computed or estimated by you. Calibration (if present) is a real
          // check of past predictions of similar confidence against what
          // actually happened, not a theoretical adjustment.
          if (chartContext.probAbove != null) {
            chartLine += `\n\nMODELED PROBABILITY of reaching the cluster ABOVE within this ${chartContext.range} horizon: ${(chartContext.probAbove * 100).toFixed(0)}% (from CryptoPulse's volatility model, already computed — do not recompute).`;
            chartLine += chartContext.calibrationAbove
              ? ` Historical calibration: among ${chartContext.calibrationAbove.count} past predictions of similar confidence, ${(chartContext.calibrationAbove.empiricalRate * 100).toFixed(0)}% actually hit their target (${chartContext.calibrationAbove.totalResolved} total resolved predictions logged so far).`
              : ' Not enough resolved historical predictions yet to check this model\u2019s real accuracy for similar setups.';
          }
          if (chartContext.probBelow != null) {
            chartLine += `\n\nMODELED PROBABILITY of reaching the cluster BELOW within this ${chartContext.range} horizon: ${(chartContext.probBelow * 100).toFixed(0)}% (from CryptoPulse's volatility model, already computed — do not recompute).`;
            chartLine += chartContext.calibrationBelow
              ? ` Historical calibration: among ${chartContext.calibrationBelow.count} past predictions of similar confidence, ${(chartContext.calibrationBelow.empiricalRate * 100).toFixed(0)}% actually hit their target (${chartContext.calibrationBelow.totalResolved} total resolved predictions logged so far).`
              : ' Not enough resolved historical predictions yet to check this model\u2019s real accuracy for similar setups.';
          }
        }
        const prompt = `You are explaining a modeled crypto liquidation-level snapshot to someone with NO trading background, in the simplest possible everyday language. The focus asset for this explanation is ${focus || 'BTC'}, but you may briefly mention other assets only if they show an ELEVATED FLAG.

DATA (already computed by CryptoPulse — do not recompute, second-guess, or invent any number; all leverage tiers, prices, and flags are given, not your job to determine):
${lines}${chartLine}

RULES:
- The first time you use the term "liquidation level" or "liquidation price", explain in plain words what it means: a modeled price at which a leveraged position would be automatically force-closed by the exchange, assuming someone opened that position today at the current price.
- Explicitly say this is a MODEL based on standard leverage tiers and real mark price / funding data — NOT measured real positions, since no public source gives that (every public liquidation heatmap, including the well-known paid ones, makes this same assumption).
- If CURRENT GRAPH data is present, reference its exact cluster prices and % distances directly — that's literally the chart the user is looking at, so cite it specifically (e.g. "the next real cluster above is about $X, roughly Y% away") rather than only speaking generally.
- If a MODELED PROBABILITY is present, state it plainly as a modeled estimate (e.g. "the model gives roughly a 30% chance of reaching that level"), never as a confident forecast or guarantee. Include the calibration sentence exactly as given — if it says not enough data yet, say that plainly rather than implying the model is unproven or proven either way.
- Give a DAILY reading for the focus asset: today's crowding direction (which side, longs or shorts, is currently more exposed) and how close the nearest relevant level is right now, in 1-2 plain sentences.
- Give a separate MONTHLY reading for the focus asset: whether this same crowding direction has been persistent over the logged history, or whether today's reading is new/different from the recent pattern, in 1 plain sentence. If there's not enough logged history, say so plainly instead of guessing.
- If any asset (including ones other than the focus) shows an ELEVATED FLAG, mention it explicitly: explain that a crowded side with its liquidation level very close to the current price means forced selling or buying could accelerate a move if price reaches that level — but do NOT say this WILL happen or WHEN.
- Do NOT state or imply this predicts a future price move or its timing. This is a model, not a forecast.
- Keep the entire answer to 7-9 short sentences, no jargon, no markdown symbols.`;
        const result = await env.AI.run('@cf/meta/llama-3.1-8b-instruct-fast', {
          messages: [{ role: 'user', content: prompt }],
          max_tokens: 480,
        });
        const text = typeof result.response === 'string' ? result.response : JSON.stringify(result.response || '');
        if (!text) throw new Error('Empty model response');
        return new Response(JSON.stringify({ analysis: text.trim(), ts: Date.now() }), {
          headers: { ...corsHeaders, 'Content-Type': 'application/json', 'Cache-Control': 'no-store' },
        });
      } catch (err) {
        return new Response(JSON.stringify({ error: err.message }), { status: 500, headers: corsHeaders });
      }
    }

    // ---- GET /history — sentiment + technical score history for the combined chart ----
    if (url.pathname === '/history' && request.method === 'GET') {
      try {
        const { results } = await env.DB.prepare(
          'SELECT ts, score, technical_score as technicalScore, btc_price as btc, gold_regime as goldRegime, sources_json, regime_mag as regimeMag, bottom_score as bottomScore, global_mcap as globalMcap FROM history ORDER BY ts DESC LIMIT 500'
        ).all();
        return new Response(JSON.stringify({ history: results.reverse() }), { headers: { ...corsHeaders, 'Content-Type': 'application/json' } });
      } catch (err) {
        return new Response(JSON.stringify({ error: err.message }), { status: 500, headers: corsHeaders });
      }
    }

    // ---- POST /history — log one snapshot point (sentiment, technical, price, sources). See handleHistoryPost:
    // optional write token, optional provenance, optional append-only; legacy behaviour when none is configured. ----
    if (url.pathname === '/history' && request.method === 'POST') {
      try {
        return await handleHistoryPost(request, env, corsHeaders);
      } catch (err) {
        return new Response(JSON.stringify({ error: err.message }), { status: 500, headers: corsHeaders });
      }
    }

    // ---- POST /backfill-sources — patch specific source values onto EXISTING
    // history rows, matched by exact ts. Used for retroactively filling in a
    // newly-added source (e.g. gold) or a source that changed data provider
    // partway through (e.g. usd moving from FRED to Hyperliquid) — computed
    // client-side from real historical price data, never invented. Only the
    // named keys are touched; everything else in that row's sources_json (and
    // the row's own score/technical_score/btc_price) is left exactly as-is. ----
    if (url.pathname === '/backfill-sources' && request.method === 'POST') {
      // It rewrites stored rows, so it is subject to the history write token and refused once history is append-only.
      if (historyWriteAuth(request, env) === 'rejected') {
        return new Response(JSON.stringify({ error: 'unauthorized' }), { status: 401, headers: { ...corsHeaders, 'Content-Type': 'application/json' } });
      }
      if (env.HISTORY_APPEND_ONLY === '1') {
        return new Response(JSON.stringify({ error: 'history is append-only: backfill-sources is disabled' }), { status: 409, headers: { ...corsHeaders, 'Content-Type': 'application/json' } });
      }
      try {
        const { updates } = await request.json();
        if (!Array.isArray(updates)) {
          return new Response(JSON.stringify({ error: 'updates[] requis' }), { status: 400, headers: corsHeaders });
        }
        let rowsPatched = 0;
        for (const u of updates) {
          if (!u || typeof u.ts !== 'number' || !u.patch || typeof u.patch !== 'object') continue;
          for (const [key, val] of Object.entries(u.patch)) {
            if (typeof val !== 'number') continue;
            await env.DB.prepare(
              "UPDATE history SET sources_json = json_set(COALESCE(sources_json,'{}'), '$.' || ?, ?) WHERE ts = ?"
            ).bind(key, val, u.ts).run();
          }
          rowsPatched++;
        }
        return new Response(JSON.stringify({ ok: true, rowsPatched }), { headers: { ...corsHeaders, 'Content-Type': 'application/json' } });
      } catch (err) {
        return new Response(JSON.stringify({ error: err.message }), { status: 500, headers: corsHeaders });
      }
    }

    // ═══ Alerts system ═══ — config CRUD, log read, and a manual test-send.
    // The actual checking happens in evaluateAlerts() on the 15-min cron above;
    // these routes just let CryptoPulse manage what to check.

    // ---- GET /alert-configs — list all (enabled + disabled) ----
    if (url.pathname === '/alert-configs' && request.method === 'GET') {
      try {
        const { results } = await env.DB.prepare('SELECT * FROM alert_configs ORDER BY created_ts DESC').all();
        return new Response(JSON.stringify({ configs: results }), { headers: { ...corsHeaders, 'Content-Type': 'application/json' } });
      } catch (err) {
        return new Response(JSON.stringify({ error: err.message }), { status: 500, headers: corsHeaders });
      }
    }

    // ---- POST /alert-configs — create a new alert ----
    if (url.pathname === '/alert-configs' && request.method === 'POST') {
      try {
        const { type, params, cooldownMinutes } = await request.json();
        const validTypes = ['price', 'radar_discount', 'radar_window', 'score_threshold', 'gold_regime', 'funding_spike', 'combo'];
        if (!validTypes.includes(type)) {
          return new Response(JSON.stringify({ error: 'type invalide' }), { status: 400, headers: corsHeaders });
        }
        const now = Date.now();
        const res = await env.DB.prepare(
          'INSERT INTO alert_configs (type, enabled, params_json, cooldown_minutes, created_ts) VALUES (?, 1, ?, ?, ?)'
        ).bind(type, JSON.stringify(params || {}), cooldownMinutes || 60, now).run();
        return new Response(JSON.stringify({ ok: true, id: res.meta.last_row_id }), { headers: { ...corsHeaders, 'Content-Type': 'application/json' } });
      } catch (err) {
        return new Response(JSON.stringify({ error: err.message }), { status: 500, headers: corsHeaders });
      }
    }

    // ---- POST /alert-configs/toggle {id, enabled} ----
    if (url.pathname === '/alert-configs/toggle' && request.method === 'POST') {
      try {
        const { id, enabled } = await request.json();
        // Re-enabling resets fire_count so the alert gets a fresh
        // fire-once-then-followup-then-disable cycle, rather than
        // immediately re-disabling itself next cron tick because it had
        // already used both of its fires from before.
        if (enabled) {
          await env.DB.prepare('UPDATE alert_configs SET enabled = 1, fire_count = 0, last_fired_ts = NULL WHERE id = ?').bind(id).run();
        } else {
          await env.DB.prepare('UPDATE alert_configs SET enabled = 0 WHERE id = ?').bind(id).run();
        }
        return new Response(JSON.stringify({ ok: true }), { headers: { ...corsHeaders, 'Content-Type': 'application/json' } });
      } catch (err) {
        return new Response(JSON.stringify({ error: err.message }), { status: 500, headers: corsHeaders });
      }
    }

    // ---- POST /alert-configs/delete {id} ----
    if (url.pathname === '/alert-configs/delete' && request.method === 'POST') {
      try {
        const { id } = await request.json();
        await env.DB.prepare('DELETE FROM alert_configs WHERE id = ?').bind(id).run();
        return new Response(JSON.stringify({ ok: true }), { headers: { ...corsHeaders, 'Content-Type': 'application/json' } });
      } catch (err) {
        return new Response(JSON.stringify({ error: err.message }), { status: 500, headers: corsHeaders });
      }
    }

    // ---- GET /alert-log?limit=50 — recently fired alerts ----
    if (url.pathname === '/alert-log' && request.method === 'GET') {
      try {
        const limit = Math.min(200, parseInt(url.searchParams.get('limit') || '50', 10));
        const { results } = await env.DB.prepare('SELECT * FROM alert_log ORDER BY ts DESC LIMIT ?').bind(limit).all();
        return new Response(JSON.stringify({ log: results }), { headers: { ...corsHeaders, 'Content-Type': 'application/json' } });
      } catch (err) {
        return new Response(JSON.stringify({ error: err.message }), { status: 500, headers: corsHeaders });
      }
    }

    // ---- POST /test-telegram — manual send, to verify secrets are configured right ----
    if (url.pathname === '/test-telegram' && request.method === 'POST') {
      const sent = await sendTelegram(env, '\u2705 CryptoPulse alerts are wired up correctly. This is a test message.');
      return new Response(JSON.stringify(sent), { headers: { ...corsHeaders, 'Content-Type': 'application/json' } });
    }

    // ---- GET /analysis?lagHours=24 — Pearson correlation, sentiment -> future BTC move ----
    if (url.pathname === '/analysis' && request.method === 'GET') {
      try {
        function pearson(xs, ys) {
          const n = xs.length;
          if (n < 2) return null;
          const mx = xs.reduce((a, b) => a + b, 0) / n, my = ys.reduce((a, b) => a + b, 0) / n;
          let num = 0, dx2 = 0, dy2 = 0;
          for (let i = 0; i < n; i++) {
            const dx = xs[i] - mx, dy = ys[i] - my;
            num += dx * dy; dx2 += dx * dx; dy2 += dy * dy;
          }
          const denom = Math.sqrt(dx2 * dy2);
          return denom === 0 ? null : num / denom;
        }
        function buildPairs(scoreExtractor) {
          const xs = [], ys = [];
          for (let i = 0; i < results.length; i++) {
            const p = results[i];
            if (p.btc == null) continue;
            const targetTs = p.ts + lagMs;
            let best = null, bestDiff = Infinity;
            for (let j = i + 1; j < results.length; j++) {
              if (results[j].btc == null) continue;
              const diff = Math.abs(results[j].ts - targetTs);
              if (diff < bestDiff) { bestDiff = diff; best = results[j]; }
            }
            if (!best || bestDiff > lagMs * 0.2) continue;
            const futureReturn = (best.btc - p.btc) / p.btc * 100;
            const score = scoreExtractor(p);
            if (score == null) continue;
            xs.push(score); ys.push(futureReturn);
          }
          return { xs, ys };
        }

        const lagHours = parseFloat(url.searchParams.get('lagHours') || '24');
        const lagMs = lagHours * 60 * 60 * 1000;
        const { results } = await env.DB.prepare(
          'SELECT ts, score, technical_score as technicalScore, btc_price as btc, sources_json FROM history ORDER BY ts ASC'
        ).all();

        if (results.length < 20) {
          return new Response(JSON.stringify({
            insufficientData: true,
            pointsAvailable: results.length,
            message: `Seulement ${results.length} points disponibles — au moins 20 recommandés, idéalement plusieurs jours, pour un résultat fiable.`,
          }), { headers: { ...corsHeaders, 'Content-Type': 'application/json' } });
        }

        const composite = buildPairs(p => p.score);
        const compositeCorr = pearson(composite.xs, composite.ys);
        // Technical score correlation — only present for points recorded since
        // technical_score started being sent (older rows have it as null, and
        // buildPairs already skips any point where the extractor returns null).
        const technical = buildPairs(p => p.technicalScore);
        const technicalCorr = pearson(technical.xs, technical.ys);
        const sourceIds = new Set();
        results.forEach(p => {
          if (p.sources_json) {
            try { Object.keys(JSON.parse(p.sources_json)).forEach(id => sourceIds.add(id)); } catch (e) {}
          }
        });
        const perSource = {};
        sourceIds.forEach(id => {
          const pairs = buildPairs(p => {
            if (!p.sources_json) return null;
            try { return JSON.parse(p.sources_json)[id] ?? null; } catch (e) { return null; }
          });
          perSource[id] = { correlation: pearson(pairs.xs, pairs.ys), samples: pairs.xs.length };
        });

        return new Response(JSON.stringify({
          lagHours,
          pointsTotal: results.length,
          compositeSamples: composite.xs.length,
          compositeCorrelation: compositeCorr,
          technicalSamples: technical.xs.length,
          technicalCorrelation: technicalCorr,
          perSourceCorrelation: perSource,
          interpretation: 'Corrélation proche de +1 = la source précède bien une hausse future du prix. Proche de -1 = précède une baisse (contrarian). Proche de 0 = pas de lien détecté. Avec peu de jours de données, ces chiffres restent peu fiables statistiquement — à revérifier après accumulation.',
        }), { headers: { ...corsHeaders, 'Content-Type': 'application/json' } });
      } catch (err) {
        return new Response(JSON.stringify({ error: err.message }), { status: 500, headers: corsHeaders });
      }
    }

    // ---- GET /macro-proxy?series=DGS10&key=XXX&limit=5 — FRED proxy (avoids CORS) ----
    if (url.pathname === '/macro-proxy' && request.method === 'GET') {
      const series = url.searchParams.get('series');
      const key = url.searchParams.get('key');
      // Optional, defaults to 5 (unchanged behavior for existing callers) — a
      // caller wanting a real multi-week trend (e.g. sector-rotation) instead
      // of just the latest-vs-previous pair can request more, capped at 90 to
      // keep this a small proxy call, not a bulk data dump.
      const limit = Math.min(90, Math.max(2, parseInt(url.searchParams.get('limit') || '5', 10) || 5));
      if (!series || !key) {
        return new Response(JSON.stringify({ error: 'series et key requis' }), { status: 400, headers: corsHeaders });
      }
      try {
        const fredUrl = `https://api.stlouisfed.org/fred/series/observations?series_id=${encodeURIComponent(series)}&api_key=${encodeURIComponent(key)}&file_type=json&sort_order=desc&limit=${limit}`;
        // cf.cacheTtl:0 + cacheEverything:false: force Cloudflare's edge to
        // never cache this specific outbound request to FRED. Without this,
        // oil (DCOILWTICO) and usd (DTWEXBGS) were observed returning the
        // exact same value on every single reading for days — confirmed via
        // real-world price data showing genuine daily moves of -0.9% to -1.8%
        // that never showed up in our numbers. Root cause: an edge cache hit
        // on this exact outbound URL (series_id+api_key never change between
        // polls), serving stale bytes instead of a fresh FRED response.
        const res = await fetch(fredUrl, { headers: FRED_HEADERS, cf: { cacheTtl: 0, cacheEverything: false } });
        if (!res.ok) throw new Error('FRED ' + res.status);
        const json = await res.json();
        const obs = (json.observations || []).filter(o => o.value !== '.'); // FRED utilise "." pour les valeurs manquantes
        return new Response(JSON.stringify({ observations: obs, series: FRED_SERIES_LABELS[series] || series }), {
          headers: { ...corsHeaders, 'Content-Type': 'application/json', 'Cache-Control': 'no-store' },
        });
      } catch (err) {
        return new Response(JSON.stringify({ error: err.message }), { status: 502, headers: corsHeaders });
      }
    }

    // ---- GET /run-technical-eval — on-demand trigger, Worker fetches CoinGecko itself.
    //      Kept as a fallback/manual-test path; can hit the shared-IP rate limit — prefer POST. ----
    if (url.pathname === '/run-technical-eval' && request.method === 'GET') {
      await runTechnicalEvaluation(env);
      try {
        const { results } = await env.DB.prepare('SELECT ts, evaluation, score FROM technical_eval ORDER BY ts DESC LIMIT 1').all();
        return new Response(JSON.stringify({ latest: results[0] || null }), { headers: { ...corsHeaders, 'Content-Type': 'application/json' } });
      } catch (err) {
        return new Response(JSON.stringify({ error: err.message }), { status: 500, headers: corsHeaders });
      }
    }

    // ---- POST /run-technical-eval — reliable path: CryptoPulse supplies its own closes[] ----
    if (url.pathname === '/run-technical-eval' && request.method === 'POST') {
      try {
        const { closes, extended } = await request.json();
        if (!Array.isArray(closes) || closes.length < 200) {
          return new Response(JSON.stringify({ error: 'closes[] (200+ points) requis' }), { status: 400, headers: corsHeaders });
        }
        await evaluateTechnicalsFromCloses(env, closes, extended);
        const { results } = await env.DB.prepare('SELECT ts, evaluation, score FROM technical_eval ORDER BY ts DESC LIMIT 1').all();
        return new Response(JSON.stringify({ latest: results[0] || null }), { headers: { ...corsHeaders, 'Content-Type': 'application/json' } });
      } catch (err) {
        return new Response(JSON.stringify({ error: err.message }), { status: 500, headers: corsHeaders });
      }
    }

    // ---- GET /technical-eval — read the latest stored evaluation (no recompute) ----
    if (url.pathname === '/technical-eval' && request.method === 'GET') {
      try {
        const { results } = await env.DB.prepare('SELECT ts, evaluation, score FROM technical_eval ORDER BY ts DESC LIMIT 1').all();
        return new Response(JSON.stringify({ latest: results[0] || null }), { headers: { ...corsHeaders, 'Content-Type': 'application/json' } });
      } catch (err) {
        return new Response(JSON.stringify({ error: err.message }), { status: 500, headers: corsHeaders });
      }
    }

    // ---- POST /trader-analysis — LLM synthesis across everything CryptoPulse already
    //      computed itself (composite, per-source correlations, technicals, probability
    //      model, buy-the-news mechanisms). This route never computes its own numbers —
    //      it only narrates the ones it's given. ----
    if (url.pathname === '/trader-analysis' && request.method === 'POST') {
      try {
        const data = await request.json();
        const dataBlock = buildTraderAnalysisDataBlock(data);
        const prompt = `You are an experienced crypto trader writing a short, clear BTC market read for someone who wants to understand it in one pass, not decode jargon. You must use the exact numbers given - every value below was already calculated; do not compute, estimate, or invent any number not explicitly provided.

CRITICAL RULES:
${TRADER_ANALYSIS_RULES}

${TRADER_ANALYSIS_OUTPUT_FORMAT}

DATA:
${dataBlock}`;

        const result = await env.AI.run('@cf/meta/llama-3.1-8b-instruct-fast', {
          messages: [{ role: 'user', content: prompt }],
          max_tokens: 650,
        });
        const text = typeof result.response === 'string' ? result.response : JSON.stringify(result.response || '');
        if (!text) throw new Error('Réponse vide du modèle');
        return new Response(JSON.stringify({ analysis: text.trim(), ts: Date.now() }), {
          headers: { ...corsHeaders, 'Content-Type': 'application/json', 'Cache-Control': 'no-store' },
        });
      } catch (err) {
        return new Response(JSON.stringify({ error: err.message }), { status: 500, headers: corsHeaders });
      }
    }


    // ---- POST /gemini-outlook — powers the "Narrative" tab (previously
    // called "Outlook"; the old deterministic-only Narrative tab, with its
    // own /narrative-analysis route, was removed). Calls Gemini directly
    // (the user's own free-tier API key, added as a Worker secret) and
    // explicitly INVITES it to draw on its own broader knowledge of current
    // crypto narratives — the whole reason to use Gemini here is that it
    // isn't limited to a 24h price snapshot the way the small fast model
    // is. No Google Search grounding for now (deliberately — grounding's
    // free-tier billing requirement is genuinely ambiguous per research;
    // base Gemini calls are unambiguously free with no billing account
    // needed at all). Portfolio composition (real weights) is the one
    // piece of ground-truth data passed in; the narrative content itself
    // is Gemini's own synthesis, not something CryptoPulse computed and is
    // just asking to be narrated. ----
    // ---- POST /trader-analysis-gemini — Gemini's OWN full, independent
    // analysis from the SAME data block /trader-analysis (fast Llama) uses,
    // not a review of Llama's prose. Replaces the earlier, narrower
    // "cross-check the narrative text" version: a short critique of prose
    // Gemini didn't generate can only catch obvious logic errors (and it
    // did — see the USD-direction and technicals-vs-label fixes this
    // caught, now folded into TRADER_ANALYSIS_RULES for both models). Two
    // full independent reads of the SAME raw numbers, using the SAME
    // rules/format for genuine side-by-side comparability, is a more
    // informative check than one model grading the other's writing.
    //
    // Deliberately NOT Google Search grounding: /gemini-outlook already
    // documented that grounding's free-tier billing requirement is
    // genuinely ambiguous, and base Gemini calls are the unambiguously-
    // free, already-proven path in this codebase — same mechanism, same
    // model, same auth as /gemini-outlook. Gemini IS explicitly invited to
    // supplement with its own broader knowledge (unlike Llama, which is
    // strictly constrained to the given numbers) — same differentiator
    // /gemini-outlook already relies on — but must clearly flag whenever
    // it does, so that's never mistaken for something CryptoPulse itself
    // computed.
    //
    // On-demand only (a button the user presses), not run automatically on
    // every load — this is a larger prompt+completion than the old
    // crosscheck, and shares the same 20/day free-tier quota bucket as
    // Foufi and Outlook, already hit multiple times this project. ----
    if (url.pathname === '/trader-analysis-gemini' && request.method === 'POST') {
      if (!env.GEMINI_API_KEY) {
        return new Response(JSON.stringify({ error: 'GEMINI_API_KEY not configured on this Worker' }), { status: 500, headers: corsHeaders });
      }
      try {
        const data = await request.json();
        const dataBlock = buildTraderAnalysisDataBlock(data);
        const prompt = `You are an experienced crypto trader writing your OWN independent BTC market read from the live snapshot data below — the exact same data another, faster model was also given to write its own separate read. Do not assume you're reviewing or agreeing with that other read; you haven't seen it. Write your own analysis from the numbers.

You must use the exact numbers given for anything below - do not invent or alter a number that was provided. Unlike a purely numeric model, you have your own broader knowledge of current and recent crypto market conditions, narratives, and context beyond this snapshot — actively draw on it. Include at least one relevant piece of outside context (a recent macro development, a narrative you're aware of, how similar setups have historically played out) rather than only restating the snapshot's own numbers in prose — restating the numbers without adding anything of your own defeats the purpose of a second, independent read. Whenever you bring in something from your own broader knowledge, say explicitly that it's from your own broader knowledge, not from the snapshot data, so it's never mistaken for something CryptoPulse itself computed. If you're not confident something in your broader knowledge is current, say so plainly rather than stating it as settled fact. If genuinely nothing relevant comes to mind beyond the snapshot, say that plainly too rather than forcing in an unrelated point — but that should be the rare exception, not the default.

CRITICAL RULES:
${TRADER_ANALYSIS_RULES}

${TRADER_ANALYSIS_OUTPUT_FORMAT}

DATA:
${dataBlock}`;

        const geminiRes = await fetch(
          `https://generativelanguage.googleapis.com/v1beta/models/gemini-3.6-flash:generateContent`,
          {
            method: 'POST',
            headers: { 'Content-Type': 'application/json', 'x-goog-api-key': env.GEMINI_API_KEY },
            body: JSON.stringify({ contents: [{ parts: [{ text: prompt }] }] }),
          }
        );
        if (!geminiRes.ok) {
          const errBody = await geminiRes.text();
          throw new Error(`Gemini API ${geminiRes.status}: ${errBody.slice(0, 300)}`);
        }
        const geminiJson = await geminiRes.json();
        const text = geminiJson?.candidates?.[0]?.content?.parts?.[0]?.text;
        if (!text) throw new Error('Empty or unexpected Gemini response shape: ' + JSON.stringify(geminiJson).slice(0, 300));
        return new Response(JSON.stringify({ analysis: text.trim(), ts: Date.now() }), {
          headers: { ...corsHeaders, 'Content-Type': 'application/json', 'Cache-Control': 'no-store' },
        });
      } catch (err) {
        return new Response(JSON.stringify({ error: err.message }), { status: 500, headers: corsHeaders });
      }
    }

    if (url.pathname === '/gemini-outlook' && request.method === 'POST') {
      if (!env.GEMINI_API_KEY) {
        return new Response(JSON.stringify({ error: 'GEMINI_API_KEY not configured on this Worker' }), { status: 500, headers: corsHeaders });
      }
      try {
        const data = await request.json();
        const portfolio = data.portfolio || [];
        const fmt = (v, d = 1) => (v == null ? 'N/A' : v.toFixed(d));
        const portfolioLines = portfolio.length
          ? portfolio.map((p) => `  ${p.sym}: ${fmt(p.weight)}% of portfolio`).join('\n')
          : '  (no portfolio data provided)';

        const prompt = `You are a crypto portfolio analyst. Using your own knowledge of current and recent crypto market narratives and trends, identify exactly the 2-3 most significant themes currently shaping the crypto market at a MEDIUM-TERM (weeks to a few months) and LONG-TERM (6+ months) horizon.

USER'S PORTFOLIO (answer specifically about these holdings, not the market in general — this is factual, not a hypothetical):
${portfolioLines}

RULES:
- Never state or imply a specific future price target or a guaranteed outcome — this is a positioning read, not a forecast.
- If your knowledge of very recent events might be incomplete or outdated, say so plainly rather than presenting something uncertain as settled fact.
- Be honest when a coin has little real connection to a narrative — say so plainly rather than forcing a link that isn't there.
- Plain text only, no markdown symbols (no #, **, |, >, since this displays as raw text).
- Follow the exact structure below, in the exact order, with a blank line between every labeled section — do not merge sections into one block of prose.

OUTPUT FORMAT — follow this structure exactly, once per narrative (2-3 narratives total):

Narrative 1: [short name for the theme]
[2-3 sentences: what this narrative is, why it's significant right now, which sectors or ecosystems it touches]
Impact on your holdings:
BTC: [one sentence on how this specific narrative affects BTC specifically, medium vs long term if they differ, or state plainly it has little connection]
ETH: [same]
SOL: [same]
LINK: [same]
HYPE: [same]

Narrative 2: [same structure]
[same structure]
Impact on your holdings:
BTC: [same]
ETH: [same]
SOL: [same]
LINK: [same]
HYPE: [same]

Narrative 3 (only if genuinely significant, otherwise omit entirely): [same structure]

Overall positioning: [1-2 sentences synthesizing what this means for the portfolio as a whole across these narratives and timeframes.]

After all of the above, on its own final line with absolutely nothing else on that line, output exactly this (valid JSON, one line, no trailing text after it, one object per narrative in the SAME order as above, using the SAME narrative names):
NARRATIVE_JSON: [{"name":"[exact same name as Narrative 1 above]","medium":{"BTC":"bullish|bearish|neutral","ETH":"...","SOL":"...","LINK":"...","HYPE":"..."},"long":{"BTC":"...","ETH":"...","SOL":"...","LINK":"...","HYPE":"..."}},{"name":"[Narrative 2 name]","medium":{...},"long":{...}}]
Only ever use the words bullish, bearish, or neutral as values. Neutral is a real, expected, and often correct answer for a specific narrative x coin pair — use it honestly whenever a coin has no genuine connection to that particular narrative, rather than forcing a bullish or bearish label onto every coin regardless of relevance.`;

        const geminiRes = await fetch(
          // gemini-2.5-flash was confirmed deprecated for new API keys (the
          // exact 404 the user's key hit). gemini-3.6-flash is the current
          // GA flagship Flash model as of testing — confirmed free on
          // Google AI Studio's tier alongside 3.5 Flash and 3.5 Flash-Lite
          // (only Pro-series models are paid-only, since April 2026).
          // Chose the full Flash model over Flash-Lite since narrative
          // synthesis needs genuine reasoning, not the simple
          // classification/extraction work Flash-Lite is tuned for.
          `https://generativelanguage.googleapis.com/v1beta/models/gemini-3.6-flash:generateContent`,
          {
            method: 'POST',
            headers: { 'Content-Type': 'application/json', 'x-goog-api-key': env.GEMINI_API_KEY },
            body: JSON.stringify({ contents: [{ parts: [{ text: prompt }] }] }),
          }
        );
        if (!geminiRes.ok) {
          const errBody = await geminiRes.text();
          throw new Error(`Gemini API ${geminiRes.status}: ${errBody.slice(0, 300)}`);
        }
        const geminiJson = await geminiRes.json();
        const text = geminiJson?.candidates?.[0]?.content?.parts?.[0]?.text;
        if (!text) throw new Error('Empty or unexpected Gemini response shape: ' + JSON.stringify(geminiJson).slice(0, 300));
        // Extract the trailing NARRATIVE_JSON line separate from the prose.
        // If it's missing or malformed, still return the narrative - never
        // let a formatting hiccup break the whole response.
        let narrative = text.trim();
        let narrativeScores = null;
        const scorecardMatch = narrative.match(/NARRATIVE_JSON:\s*(\[[\s\S]*\])\s*$/);
        if (scorecardMatch) {
          try {
            narrativeScores = JSON.parse(scorecardMatch[1]);
          } catch (e) { /* malformed - just omit the scorecard, keep the narrative */ }
          narrative = narrative.slice(0, scorecardMatch.index).trim();
        }
        // Deterministic line-break insertion before known structural labels,
        // regardless of whether Gemini included its own newlines. Relying
        // purely on the prompt's formatting instructions has failed twice in
        // real testing (came back as one unbroken block both times) - this
        // guarantees readable structure independent of the model's
        // cooperation, rather than trying a third prompt wording.
        narrative = narrative
          .replace(/\s*(Narrative\s+\d+:)/g, '\n\n$1')
          .replace(/\s*(Impact on your holdings:)/gi, '\n$1')
          .replace(/\s*\b(BTC|ETH|SOL|LINK|HYPE):/g, '\n$1:')
          .replace(/\s*(Overall positioning:)/gi, '\n\n$1')
          .replace(/^\n+/, '')
          .trim();
        return new Response(JSON.stringify({ analysis: narrative, narrativeScores, ts: Date.now() }), {
          headers: { ...corsHeaders, 'Content-Type': 'application/json', 'Cache-Control': 'no-store' },
        });
      } catch (err) {
        return new Response(JSON.stringify({ error: err.message }), { status: 502, headers: corsHeaders });
      }
    }

    // ---- GET /foufi-check?force=1 — TEST ROUTE, not yet wired to any UI.
    // Checks Foufi's YouTube channel for its latest video and hands the URL
    // directly to Gemini (file_data part, YouTube-URL-as-input — a Gemini
    // API preview feature, free) to extract only what he actually said,
    // structured around his own 5-point framework (the same one that shaped
    // this app's Sentiment Engine / Regime Scorecard). Deliberately
    // constrained to the video's own content — no outside-knowledge
    // synthesis, unlike /gemini-outlook — this reports what Foufi said, not
    // what Gemini thinks. No transcript-scraping needed: Google's own
    // servers fetch the video, sidestepping the YouTube bot-detection wall
    // three earlier attempts here hit trying to scrape it from the Worker
    // directly (watch-page scrape → 429; timedtext list → dead endpoint;
    // Innertube player → LOGIN_REQUIRED bot challenge — all three were the
    // Worker's shared/datacenter IP getting flagged, regardless of endpoint).
    // Also runs on a daily cron now (see scheduled() below) — this route stays
    // for manual testing (?force=1, ?video=ID). ----
    // ---- GET /foufi-latest — read-only, for the Trader Analysis tile. Just
    // returns the most recently stored digest row; never triggers a Gemini
    // call itself (that only happens via checkFoufiDigest, from the hourly
    // cron or the manual /foufi-check route). ----
    // ---- GET /foufi-list — diagnostic only, no Gemini cost. Lists recent
    // entries straight from the channel RSS (title/videoId/published) so we
    // can see real posting-time/title patterns without processing every
    // video through Gemini just to look at metadata. ----
    if (url.pathname === '/foufi-list' && request.method === 'GET') {
      try {
        const res = await fetch(`https://www.youtube.com/feeds/videos.xml?channel_id=${FOUFI_CHANNEL_ID}`, { headers: { 'User-Agent': BROWSER_UA } });
        if (!res.ok) throw new Error('YouTube RSS ' + res.status);
        const xml = await res.text();
        const entries = [...xml.matchAll(/<entry>[\s\S]*?<\/entry>/g)].map(m => {
          const entry = m[0];
          const videoId = entry.match(/<yt:videoId>(.*?)<\/yt:videoId>/)?.[1];
          const titleRaw = entry.match(/<title>([\s\S]*?)<\/title>/)?.[1];
          const published = entry.match(/<published>(.*?)<\/published>/)?.[1];
          return { videoId, title: titleRaw ? decodeHtmlEntities(titleRaw.trim()) : null, published };
        });
        return new Response(JSON.stringify({ entries }), { headers: { ...corsHeaders, 'Content-Type': 'application/json', 'Cache-Control': 'no-store' } });
      } catch (err) {
        return new Response(JSON.stringify({ error: err.message }), { status: 502, headers: corsHeaders });
      }
    }

    // Shared formatter for both routes below.
    function formatDigestRow(row) {
      let summary = null;
      try { summary = row.summary_json ? JSON.parse(row.summary_json) : null; } catch (e) { /* leave null */ }
      return {
        videoId: row.video_id,
        title: row.title,
        url: row.url,
        publishedTs: row.published_ts,
        status: row.transcript_status,
        overallLean: row.overall_lean,
        videoType: row.video_type,
        specialEdition: row.special_edition,
        summary,
        fetchedTs: row.fetched_ts,
      };
    }

    // ---- GET /foufi-latest — the 2 most recent digests (in normal operation,
    // today's AM+PM — or yesterday's PM + today's AM if today's PM hasn't
    // posted yet), for the side-by-side Trader Analysis tile. Read-only,
    // never triggers a Gemini call itself. ----
    if (url.pathname === '/foufi-latest' && request.method === 'GET') {
      try {
        const { results } = await env.DB.prepare('SELECT * FROM foufi_digest ORDER BY published_ts DESC LIMIT 2').all();
        return new Response(JSON.stringify({ latest: results.map(formatDigestRow) }), { headers: { ...corsHeaders, 'Content-Type': 'application/json' } });
      } catch (err) {
        return new Response(JSON.stringify({ error: err.message }), { status: 500, headers: corsHeaders });
      }
    }

    // ---- GET /hugo-recent?days=90 — read-only, never calls Gemini. ----
    if (url.pathname === '/hugo-recent' && request.method === 'GET') {
      try {
        return new Response(JSON.stringify(await recentHugo(env, url.searchParams.get('days'))), { headers: { ...corsHeaders, 'Content-Type': 'application/json' } });
      } catch (err) {
        return new Response(JSON.stringify({ error: err.message }), { status: 500, headers: corsHeaders });
      }
    }

    // ---- GET /hugo-score — shadow grading of Hugo's Bitcoin calls (cpx-hugo-score.js). Read-only. ----
    if (url.pathname === '/hugo-score' && request.method === 'GET') {
      try {
        return new Response(JSON.stringify(await hugoScore(env)), { headers: { ...corsHeaders, 'Content-Type': 'application/json' } });
      } catch (err) {
        return new Response(JSON.stringify({ error: err.message }), { status: 500, headers: corsHeaders });
      }
    }

    // ---- GET /foufi-recent?days=90 — for the collapsible recap table.
    // Joins each digest against the closest same-day CryptoPulse Sentiment
    // history row (same "closest within tolerance" pattern used everywhere
    // else in this app, e.g. computeRegimeBacktest) so each row can show
    // "what Foufi said" next to "what our own Sentiment Engine said" that
    // day — the comparison the person asked for, without registering Foufi
    // as a scored Sentiment source (deliberately not done yet). ----
    if (url.pathname === '/foufi-recent' && request.method === 'GET') {
      try {
        const days = Math.min(120, Math.max(1, parseInt(url.searchParams.get('days') || '90', 10) || 90));
        const cutoff = Date.now() - days * 86400000;
        const { results: digestRows } = await env.DB.prepare(
          'SELECT * FROM foufi_digest WHERE published_ts >= ? ORDER BY published_ts DESC'
        ).bind(cutoff).all();
        const { results: historyRows } = await env.DB.prepare(
          'SELECT ts, score FROM history WHERE ts >= ? AND score IS NOT NULL ORDER BY ts ASC'
        ).bind(cutoff).all();
        const tolerance = 4 * 3600000; // within 4h counts as "same reading"
        function nearestSentiment(ts) {
          let best = null, bestDiff = Infinity;
          for (const h of historyRows) {
            const diff = Math.abs(h.ts - ts);
            if (diff < bestDiff) { bestDiff = diff; best = h; }
          }
          return (best && bestDiff <= tolerance) ? best.score : null;
        }
        const rows = digestRows.map(row => {
          const d = formatDigestRow(row);
          d.sentimentScoreThatDay = row.published_ts ? nearestSentiment(row.published_ts) : null;
          return d;
        });
        return new Response(JSON.stringify({ days, count: rows.length, rows }), { headers: { ...corsHeaders, 'Content-Type': 'application/json' } });
      } catch (err) {
        return new Response(JSON.stringify({ error: err.message }), { status: 500, headers: corsHeaders });
      }
    }

    // ---- GET /foufi-backfill-rss?limit=3 — processes videos already
    // exposed by the channel RSS (~15 most recent, ~1 week) that aren't yet
    // in foufi_digest. Oldest-unprocessed-first, so an interrupted batch
    // still leaves a contiguous block of history rather than gaps. Small
    // default batch size — each video is a real Gemini video-understanding
    // call (real wall-clock time, not just a fetch), so this stays
    // deliberately conservative rather than risking a request timeout by
    // trying to clear the whole backlog in one call. Call repeatedly
    // (response tells you how many are left) until caught up. This is NOT
    // the 3-month backfill — RSS structurally can't see further back than
    // this; that one needs the YouTube Data API key, separately. ----
    if (url.pathname === '/foufi-backfill-rss' && request.method === 'GET') {
      try {
        const limit = Math.min(10, Math.max(1, parseInt(url.searchParams.get('limit') || '3', 10) || 3));
        const res = await fetch(`https://www.youtube.com/feeds/videos.xml?channel_id=${FOUFI_CHANNEL_ID}`, { headers: { 'User-Agent': BROWSER_UA } });
        if (!res.ok) throw new Error('YouTube RSS ' + res.status);
        const xml = await res.text();
        const entries = [...xml.matchAll(/<entry>[\s\S]*?<\/entry>/g)].map(m => {
          const entry = m[0];
          const videoId = entry.match(/<yt:videoId>(.*?)<\/yt:videoId>/)?.[1];
          const titleRaw = entry.match(/<title>([\s\S]*?)<\/title>/)?.[1];
          const published = entry.match(/<published>(.*?)<\/published>/)?.[1];
          return videoId ? { videoId, title: titleRaw ? decodeHtmlEntities(titleRaw.trim()) : videoId, published, url: `https://www.youtube.com/watch?v=${videoId}` } : null;
        }).filter(Boolean);

        const results = [];
        let remaining = 0;
        for (const entry of entries.slice().reverse()) { // oldest first
          const existing = await env.DB.prepare('SELECT transcript_status FROM foufi_digest WHERE video_id = ?').bind(entry.videoId).first();
          if (existing && existing.transcript_status !== 'error') continue; // already handled
          if (results.length >= limit) { remaining++; continue; }
          const r = await checkFoufiDigest(env, { force: true, videoObj: entry });
          results.push({ videoId: entry.videoId, title: entry.title, status: r.status || 'error', error: r.geminiError || r.error || null });
        }
        return new Response(JSON.stringify({ ok: true, processedThisCall: results.length, remaining, totalEntriesInFeed: entries.length, results }), { headers: { ...corsHeaders, 'Content-Type': 'application/json', 'Cache-Control': 'no-store' } });
      } catch (err) {
        return new Response(JSON.stringify({ error: err.message }), { status: 502, headers: corsHeaders });
      }
    }

    if (url.pathname === '/foufi-check' && request.method === 'GET') {
      const force = url.searchParams.get('force') === '1';
      const videoOverride = url.searchParams.get('video');
      const result = await checkFoufiDigest(env, { force, videoOverride });
      return new Response(JSON.stringify(result), {
        status: result.ok ? 200 : 502,
        headers: { ...corsHeaders, 'Content-Type': 'application/json', 'Cache-Control': 'no-store' },
      });
    }

    // ---- Anything else: not a route this Worker serves ----
    return new Response(JSON.stringify({ error: 'Not found. This Worker serves CryptoPulse only.' }), { status: 404, headers: corsHeaders });
  },
};
