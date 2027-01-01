import { describe, it, expect, vi, afterEach } from 'vitest';
import { readFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { checkHugoDigest, latestLongVideo, recentHugo } from '../cpx-hugo.js';

const { DatabaseSync } = createRequire(import.meta.url)('node:sqlite');
const schema = readFileSync(new URL('../db/migrations/0005_hugo_digest.sql', import.meta.url), 'utf8');
const NOW = new Date().toISOString();
const entry = (id, path) => `<entry><yt:videoId>${id}</yt:videoId><title>L&#39;avis ${id}</title><link rel="alternate" href="https://www.youtube.com/${path}${id}"/><published>${NOW}</published></entry>`;
const FEED = `<feed>${entry('short1', 'shorts/')}${entry('long1', 'watch?v=')}${entry('long0', 'watch?v=')}</feed>`;

function d1(withTable = true) {
  const db = new DatabaseSync(':memory:');
  if (withTable) db.exec(schema);
  return { prepare: (q) => { let a = []; const s = {
    bind: (...v) => { a = v; return s; },
    first: async () => db.prepare(q).get(...a) ?? null,
    all: async () => ({ results: db.prepare(q).all(...a) }),
    run: async () => db.prepare(q).run(...a),
  }; return s; } };
}
const gemini = (text) => new Response(JSON.stringify({ candidates: [{ content: { parts: [{ text }] } }] }));
const stub = (answer) => { const f = vi.fn(async (u) => (String(u).includes('feeds/videos.xml') ? new Response(FEED) : answer())); vi.stubGlobal('fetch', f); return f; };
const env = (DB = d1()) => ({ GEMINI_API_KEY: 'test', DB });
const evidence = (e) => ({ checked: e });
const good = '```json\n{"coins":{"BTC":{"score":-1,"note":"x"}},"evidence":{}}\n```';
afterEach(() => vi.unstubAllGlobals());

describe('Hugo digest', () => {
  it('takes the newest long video and skips Shorts', () => {
    expect(latestLongVideo(FEED)).toMatchObject({ videoId: 'long1', title: "L'avis long1" });
    expect(latestLongVideo(`<feed>${entry('s', 'shorts/')}</feed>`)).toBe(null);
  });
  it('stores one reading and does not ask Gemini again', async () => {
    const e = env(), f = stub(() => gemini(good));
    expect(await checkHugoDigest(e, evidence)).toMatchObject({ ok: true, status: 'ok' });
    expect(await checkHugoDigest(e, evidence)).toMatchObject({ skipped: true });
    expect(f).toHaveBeenCalledTimes(3);
    const { rows } = await recentHugo(e, '7');
    expect(rows).toHaveLength(1);
    expect(rows[0]).toMatchObject({ videoId: 'long1', overallLean: 'bearish', summary: { evidence: { checked: {} } } });
  });
  it('tries an error again, but not an unstructured answer', async () => {
    const e = env();
    stub(() => new Response('busy', { status: 503 }));
    expect(await checkHugoDigest(e, evidence)).toMatchObject({ status: 'error' });
    stub(() => gemini('not JSON'));
    expect(await checkHugoDigest(e, evidence)).toMatchObject({ status: 'unstructured' });
    expect(await checkHugoDigest(e, evidence)).toMatchObject({ skipped: true });
  });
  it('asks nothing of Gemini when the table is missing', async () => {
    const f = stub(() => gemini(good));
    expect((await checkHugoDigest(env(d1(false)), evidence)).ok).toBe(false);
    expect(f).toHaveBeenCalledTimes(1);
  });
});
