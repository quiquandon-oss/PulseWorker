// Digest of Hugo's YouTube channel (@hugobossai), same principle as the Foufi first reading in worker.js.
// Writes only to its own table hugo_digest. Nothing here is used in a score or a forecast.
export const HUGO_CHANNEL_ID = 'UCUHeAxo_ON8sYsOTV3F-6Zw';
const MODEL = 'gemini-3.6-flash';

const decode = (s) => s.replace(/&#39;/g, "'").replace(/&quot;/g, '"').replace(/&lt;/g, '<').replace(/&gt;/g, '>')
  .replace(/&#(\d+);/g, (_, n) => String.fromCodePoint(Number(n))).replace(/&amp;/g, '&');

// The long videos in the channel feed, newest first. Shorts are skipped: the feed links them as /shorts/.
export function longVideos(xml) {
  return [...xml.matchAll(/<entry>[\s\S]*?<\/entry>/g)].flatMap(([entry]) => {
    const videoId = entry.match(/<yt:videoId>(.*?)<\/yt:videoId>/)?.[1];
    const title = entry.match(/<title>([\s\S]*?)<\/title>/)?.[1];
    if (!videoId || !title || /href="https:\/\/www\.youtube\.com\/shorts\//.test(entry)) return [];
    const published = Date.parse(entry.match(/<published>(.*?)<\/published>/)?.[1] ?? '');
    return [{ videoId, title: decode(title.trim()), publishedTs: Number.isNaN(published) ? null : published, url: `https://www.youtube.com/watch?v=${videoId}` }];
  });
}

// One video per run, so that none is lost when two come close together: first the oldest one never read, then the oldest
// failed one. Only videos of the last 3 days (and always the newest), so old videos are not read afterwards.
export const READ_WINDOW = 3 * 86400000;
async function nextVideo(db, videos, now) {
  const failed = [];
  for (const [i, video] of [...videos.entries()].reverse()) {
    if (i > 0 && !(video.publishedTs >= now - READ_WINDOW)) continue;
    const row = await db.prepare('SELECT transcript_status FROM hugo_digest WHERE video_id = ?').bind(video.videoId).first();
    if (!row) return video;
    if (row.transcript_status === 'error') failed.push(video);
  }
  return failed[0] ?? null;
}

export const HUGO_PROMPT = `You are extracting a structured summary from this French-language crypto YouTube video by "Hugo". Base everything ONLY on what he actually says and shows in the video: no outside knowledge, no speculation. Leave out sponsor messages, product promotions and requests to subscribe.

Answer in English (except the quotes) with one JSON object and nothing else:
{"market_summary":"2-3 sentences","macro":{"lean":"bullish|bearish|neutral","text":"..."},"micro":{"lean":"bullish|bearish|neutral","text":"..."},"tradfi":{"lean":"bullish|bearish|neutral","text":"..."},"coins":{"BTC":{"score":null,"note":"..."},"ETH":{"score":null,"note":"..."},"SOL":{"score":null,"note":"..."},"LINK":{"score":null,"note":"..."},"HYPE":{"score":null,"note":"..."}},"major_catalyst":{"name":null,"status":null},"evidence":{"quotes":[{"t":"12:34","fr":"exact French words","supports":"BTC"}],"horizon":"hours|days|weeks|months|unstated","horizon_quote":null,"price_levels":[{"coin":"BTC","level":0,"kind":"support|resistance|target|invalidation","t":"12:34"}]}}

- macro: central banks, rates, inflation, currencies, geopolitics. micro: single companies. tradfi: how he links crypto to stock indices. If he does not talk about one, use "neutral" and the text "not addressed in this video".
- coins: score -2 very bearish, -1 bearish, 0 neutral, 1 bullish, 2 very bullish, from his stated view of THAT coin. Use null and the note "not addressed in this video" for a coin he does not discuss.
- major_catalyst: only a still-pending law or regulatory decision that he names, with his stated status; else both null.
- quotes: 1 to 3 short quotes (at most 300 characters) in his exact French words that show his Bitcoin view, each with the time it starts (mm:ss or h:mm:ss). Do not translate or rebuild a quote. Empty list if you cannot give an exact one.
- horizon: the time frame of his Bitcoin view as he states it. horizon_quote: his exact French words, or null.
- price_levels: up to 6 prices he names, in US dollars, each with its time. Never compute or guess one.`;

// Never throws. An "error" row is tried again on the next run; "ok" and "unstructured" are final.
export async function checkHugoDigest(env, normalizeEvidence) {
  if (!env.GEMINI_API_KEY) return { ok: false, error: 'GEMINI_API_KEY not configured on this Worker' };
  try {
    const feed = await fetch(`https://www.youtube.com/feeds/videos.xml?channel_id=${HUGO_CHANNEL_ID}`);
    if (!feed.ok) throw new Error('YouTube RSS ' + feed.status);
    const videos = longVideos(await feed.text());
    if (!videos.length) return { ok: true, skipped: true, reason: 'no long video in the feed' };
    // Reads the table before calling Gemini: if it is missing, this throws and no Gemini call is made.
    const video = await nextVideo(env.DB, videos, Date.now());
    if (!video) return { ok: true, skipped: true, reason: 'already processed' };

    let summary = null, status = 'error', error = null;
    try {
      const res = await fetch(`https://generativelanguage.googleapis.com/v1beta/models/${MODEL}:generateContent`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', 'x-goog-api-key': env.GEMINI_API_KEY },
        body: JSON.stringify({ contents: [{ parts: [{ text: HUGO_PROMPT }, { file_data: { file_uri: video.url } }] }] }),
      });
      if (!res.ok) throw new Error(`Gemini API ${res.status}: ${(await res.text()).slice(0, 400)}`);
      const text = (await res.json())?.candidates?.[0]?.content?.parts?.[0]?.text;
      if (!text) throw new Error('Empty or unexpected Gemini response');
      try {
        const parsed = JSON.parse(text.trim().replace(/^```(?:json)?\s*|\s*```$/g, ''));
        if (!parsed?.coins) throw new Error('no coins field');
        summary = { ...parsed, evidence: normalizeEvidence(parsed.evidence) };
        status = 'ok';
      } catch {
        summary = { raw: text.slice(0, 20000) };
        status = 'unstructured';
      }
    } catch (err) {
      error = err.message;
    }

    const btc = summary?.coins?.BTC?.score;
    const lean = typeof btc === 'number' ? (btc > 0 ? 'bullish' : btc < 0 ? 'bearish' : 'neutral') : null;
    await env.DB.prepare(
      'INSERT OR REPLACE INTO hugo_digest (video_id, published_ts, title, url, transcript_status, summary_json, overall_lean, fetched_ts, error_message) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)'
    ).bind(video.videoId, video.publishedTs, video.title, video.url, status, summary ? JSON.stringify(summary) : null, lean, Date.now(), error).run();
    return { ok: true, video, status, error };
  } catch (err) {
    return { ok: false, error: err.message };
  }
}

// Rows for GET /hugo-recent?days=90 (1 to 120), newest first.
export async function recentHugo(env, daysParam) {
  const days = Math.min(120, Math.max(1, parseInt(daysParam || '90', 10) || 90));
  const { results } = await env.DB.prepare('SELECT * FROM hugo_digest WHERE published_ts >= ? ORDER BY published_ts DESC')
    .bind(Date.now() - days * 86400000).all();
  const rows = results.map((r) => {
    let summary = null;
    try { summary = r.summary_json ? JSON.parse(r.summary_json) : null; } catch { summary = null; }
    return { videoId: r.video_id, publishedTs: r.published_ts, title: r.title, url: r.url, status: r.transcript_status,
      overallLean: r.overall_lean, summary };
  });
  return { days, count: rows.length, rows };
}
