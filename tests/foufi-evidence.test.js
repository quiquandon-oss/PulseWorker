import { describe, it, expect } from 'vitest';
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { dirname, join } from 'node:path';
import { extractFunctions, evalInScope } from './helpers/extract.js';

// QUI-16 WP1: Foufi evidence (verbatim quotes with timestamps, stated horizon, price levels).
const SRC = readFileSync(join(dirname(fileURLToPath(import.meta.url)), '..', 'worker.js'), 'utf8');
const CONSTS = SRC.match(/^const FOUFI_[A-Z_]+ = [\s\S]*?;$/gm).join('\n');
const { normalizeFoufiEvidence } = evalInScope(CONSTS + '\n' + extractFunctions('normalizeFoufiEvidence'));
// checkFoufiDigest has a destructured parameter, so the brace-matching extractor stops early: slice to the next section.
const digestSrc = SRC.slice(SRC.indexOf('async function checkFoufiDigest('), SRC.indexOf('// ---------- Telegram'));

describe('normalizeFoufiEvidence', () => {
  it('keeps well-formed quotes, horizon and price levels', () => {
    const e = normalizeFoufiEvidence({
      quotes: [{ t: '03:12', fr: "  Je reste baissier sur le bitcoin à court terme  ", supports: 'BTC' }],
      horizon: 'days', horizon_quote: 'sur les prochains jours',
      price_levels: [{ coin: 'btc', level: 88000, kind: 'support', t: '05:40' }],
    });
    expect(e.version).toBe('foufi-evidence-1');
    expect(e.status).toBe('ok');
    expect(e.quotes).toEqual([{ t: '03:12', fr: 'Je reste baissier sur le bitcoin à court terme', supports: 'BTC' }]);
    expect(e.horizon).toBe('days');
    expect(e.horizon_quote).toBe('sur les prochains jours');
    expect(e.price_levels).toEqual([{ coin: 'BTC', level: 88000, kind: 'support', t: '05:40' }]);
    expect(e.dropped).toEqual({ quotes: 0, price_levels: 0 });
  });

  it('accepts h:mm:ss timestamps for long videos', () => {
    expect(normalizeFoufiEvidence({ quotes: [{ t: '1:02:09', fr: 'x' }] }).quotes[0].t).toBe('1:02:09');
  });

  it('reports missing when Gemini returns no evidence object', () => {
    for (const raw of [undefined, null, 'text', [1, 2]]) {
      const e = normalizeFoufiEvidence(raw);
      expect(e.status).toBe('missing');
      expect(e.quotes).toEqual([]);
      expect(e.horizon).toBe('unstated');
    }
  });

  it('drops quotes without a valid timestamp or text, never inventing one', () => {
    const e = normalizeFoufiEvidence({ quotes: [{ t: '3m12', fr: 'a' }, { t: '03:75', fr: 'b' }, { t: '03:12', fr: '   ' }, { fr: 'c' }] });
    expect(e.status).toBe('no_valid_quote');
    expect(e.quotes).toEqual([]);
    expect(e.dropped.quotes).toBe(4);
  });

  it('keeps at most 3 quotes and 6 price levels, and truncates long text', () => {
    const e = normalizeFoufiEvidence({
      quotes: Array.from({ length: 5 }, (_, i) => ({ t: `0${i}:00`, fr: 'q'.repeat(400) })),
      price_levels: Array.from({ length: 8 }, (_, i) => ({ coin: 'BTC', level: 90000 + i, kind: 'target' })),
    });
    expect(e.quotes).toHaveLength(3);
    expect(e.quotes[0].fr).toHaveLength(300);
    expect(e.price_levels).toHaveLength(6);
    expect(e.price_levels[0].t).toBeNull();
    expect(e.dropped).toEqual({ quotes: 2, price_levels: 2 });
  });

  it('rejects invalid price levels and unknown horizons', () => {
    const e = normalizeFoufiEvidence({
      quotes: [{ t: '00:30', fr: 'ok' }], horizon: 'soon',
      price_levels: [{ coin: 'DOGE', level: 1, kind: 'target' }, { coin: 'BTC', level: -5, kind: 'target' },
        { coin: 'BTC', level: 'abc', kind: 'target' }, { coin: 'BTC', level: 90000, kind: 'pivot' }, { coin: 'ETH', level: '3200', kind: 'resistance' }],
    });
    expect(e.horizon).toBe('unstated');
    expect(e.price_levels).toEqual([{ coin: 'ETH', level: 3200, kind: 'resistance', t: null }]);
    expect(e.dropped.price_levels).toBe(4);
  });
});

describe('checkFoufiDigest wiring', () => {
  it('asks Gemini for verbatim French quotes with timestamps, horizon and price levels', () => {
    expect(digestSrc).toMatch(/Copy his exact French words/);
    expect(digestSrc).toMatch(/Never invent or reconstruct a quote/);
    expect(digestSrc).toMatch(/"evidence":\{"quotes":\[\{"t":"mm:ss","fr":/);
    expect(digestSrc).toMatch(/"price_levels":\[/);
  });

  it('stores normalised evidence inside summary_json without changing the status rule or the table columns', () => {
    expect(digestSrc).toMatch(/summaryJson\.evidence = normalizeFoufiEvidence\(summaryJson\.evidence\)/);
    expect(digestSrc).toMatch(/const status = summaryJson && !geminiError && !summaryJson\.raw \? 'ok'/);
    expect(digestSrc).toMatch(/INSERT OR REPLACE INTO foufi_digest \(video_id, published_ts, title, url, transcript_status, summary_json, overall_lean, fetched_ts, video_type, special_edition, error_message\)/);
  });

  it('the FOUFI_JSON example in the prompt is valid JSON once placeholders are filled', () => {
    const line = digestSrc.match(/FOUFI_JSON: (\{.*\})`;/)[1];
    expect(() => JSON.parse(line)).not.toThrow();
    expect(JSON.parse(line).evidence.quotes[0].t).toBe('mm:ss');
  });
});
