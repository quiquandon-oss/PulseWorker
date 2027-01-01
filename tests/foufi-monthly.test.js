import { describe, it, expect } from 'vitest';
import { readFileSync } from 'node:fs';

const src = readFileSync(new URL('../worker.js', import.meta.url), 'utf8');
const code = src.slice(src.indexOf('const FOUFI_MONTH_TITLE'), src.indexOf('// Shared by the /foufi-check route'));
const classify = new Function(`${code}; return classifyFoufiVideo;`)();

describe('classifyFoufiVideo: monthly recap', () => {
  it.each([
    ['2026-08-01T19:19:52Z', '⚠️ BITCOIN FINI JUILLET A +8% : Août'],
    ['2026-08-29T17:24:43Z', '🚀CLÔTURE MENSUELLE HISTORIQUE'],
    ['2026-11-30T17:08:04Z', '⚠️CLÔTURE NOVEMBRE : Bitcoin finit à -23,67%'],
    ['2026-12-31T17:45:59Z', '⚠️CLÔTURE MONTHLY EXPLOSIVE'],
  ])('tags %s', (ts, title) => {
    expect(classify(ts, title).specialEdition).toBe('monthly_close');
  });

  it('does not tag an ordinary video of day 1 or 2', () => {
    expect(classify('2026-12-01T17:17:07Z', '⚠️Bitcoin à 60k$ (+1,8%)').specialEdition).toBe(null);
  });

  it('does not tag a mention in the middle of the month or a morning video', () => {
    expect(classify('2026-12-15T17:00:00Z', 'Avant la CLÔTURE MENSUELLE').specialEdition).toBe(null);
    expect(classify('2026-12-31T07:00:00Z', 'CLÔTURE MONTHLY').specialEdition).toBe(null);
  });

  it('keeps the weekly tag on an ordinary Sunday evening', () => {
    expect(classify('2026-11-01T22:45:19Z', 'Analyse de la semaine en LIVE').specialEdition).toBe('weekly_close');
  });
});
