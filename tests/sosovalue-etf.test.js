import { describe, expect, it } from 'vitest';
import {
  parseSoSoValueEtfSummary,
  scoreLegacyBtcEtfFlow,
  SoSoValueEtfPayloadError,
} from '../lib/sosovalue-etf.js';

const envelope = (data) => ({ code: 0, message: 'success', data });
const row = (date, total_net_inflow) => ({ date, total_net_inflow });

function expectCode(fn, code) {
  try {
    fn();
    throw new Error(`Expected SoSoValueEtfPayloadError ${code}`);
  } catch (error) {
    expect(error).toBeInstanceOf(SoSoValueEtfPayloadError);
    expect(error.code).toBe(code);
  }
}

describe('parseSoSoValueEtfSummary — provider contract and data integrity', () => {
  it('normalizes daily USD flows and sorts newest first regardless of provider order', () => {
    const result = parseSoSoValueEtfSummary(envelope([
      row('2026-12-15', -1250000),
      row('2026-12-17', 2500000),
      row('2026-12-16', 0),
    ]), { symbol: 'BTC', countryCode: 'US' });

    expect(result).toMatchObject({
      symbol: 'BTC',
      country_code: 'US',
      currency: 'USD',
      metric: 'daily_total_net_inflow',
      observation_date: '2026-12-17',
      latest_net_inflow_usd: 2500000,
      latest_7_trading_days_net_inflow_usd: 1250000,
    });
    expect(result.rows.map((item) => item.date)).toEqual([
      '2026-12-17', '2026-12-16', '2026-12-15',
    ]);
  });

  it('preserves a valid zero flow as zero', () => {
    const result = parseSoSoValueEtfSummary(envelope([row('2026-12-17', 0)]));
    expect(result.latest_net_inflow_usd).toBe(0);
    expect(result.latest_7_trading_days_net_inflow_usd).toBe(0);
  });

  it('preserves negative net outflows', () => {
    const result = parseSoSoValueEtfSummary(envelope([row('2026-12-17', -42.5)]));
    expect(result.latest_net_inflow_usd).toBe(-42.5);
  });

  it('sums only the newest seven returned trading dates', () => {
    const data = Array.from({ length: 9 }, (_, i) =>
      row(`2026-12-${String(17 - i).padStart(2, '0')}`, i + 1));
    const result = parseSoSoValueEtfSummary(envelope(data));
    expect(result.latest_7_trading_days_net_inflow_usd).toBe(28);
    expect(result.rows).toHaveLength(9);
  });

  it('rejects a non-object envelope', () => {
    expectCode(() => parseSoSoValueEtfSummary(null), 'INVALID_ENVELOPE');
  });

  it('rejects non-success provider response codes', () => {
    expectCode(() => parseSoSoValueEtfSummary({ code: 401, data: [] }), 'API_ERROR');
  });

  it('rejects a missing or non-array data field', () => {
    expectCode(() => parseSoSoValueEtfSummary({ code: 0 }), 'INVALID_DATA');
  });

  it('rejects an empty observation set instead of fabricating zero', () => {
    expectCode(() => parseSoSoValueEtfSummary(envelope([])), 'EMPTY_DATA');
  });

  it('rejects malformed calendar dates', () => {
    expectCode(() => parseSoSoValueEtfSummary(envelope([row('2026-02-30', 1)])), 'INVALID_DATE');
    expectCode(() => parseSoSoValueEtfSummary(envelope([row('17-12-2026', 1)])), 'INVALID_DATE');
  });

  it('rejects duplicate publisher dates', () => {
    expectCode(() => parseSoSoValueEtfSummary(envelope([
      row('2026-12-17', 1), row('2026-12-17', 2),
    ])), 'DUPLICATE_DATE');
  });

  it('rejects missing, string, NaN and infinite flow values', () => {
    for (const value of [undefined, '0', NaN, Infinity, -Infinity]) {
      expectCode(() => parseSoSoValueEtfSummary(envelope([
        { date: '2026-12-17', total_net_inflow: value },
      ])), 'INVALID_FLOW');
    }
  });

  it('rejects malformed observation rows', () => {
    expectCode(() => parseSoSoValueEtfSummary(envelope([null])), 'INVALID_ROW');
  });

  it('does not mutate the provider payload', () => {
    const data = [row('2026-12-16', 10), row('2026-12-17', 20)];
    const original = structuredClone(data);
    parseSoSoValueEtfSummary(envelope(data));
    expect(data).toEqual(original);
  });
});

describe('scoreLegacyBtcEtfFlow — historical V1 scoring parity', () => {
  const summary = (symbol, flow) => ({
    symbol,
    currency: 'USD',
    metric: 'daily_total_net_inflow',
    latest_net_inflow_usd: flow,
  });

  it('maps zero flow to neutral 50', () => {
    expect(scoreLegacyBtcEtfFlow(summary('BTC', 0))).toBe(50);
  });

  it('maps positive BTC net inflow above neutral', () => {
    expect(scoreLegacyBtcEtfFlow(summary('BTC', 100_000_000))).toBe(88);
  });

  it('maps negative BTC net outflow below neutral', () => {
    expect(scoreLegacyBtcEtfFlow(summary('BTC', -100_000_000))).toBe(12);
  });

  it('rejects non-BTC symbols so display-only ETH/SOL/LINK data cannot enter this score', () => {
    expectCode(() => scoreLegacyBtcEtfFlow(summary('ETH', 100_000_000)), 'INVALID_SCORE_INPUT');
  });

  it('rejects invalid or non-finite score inputs', () => {
    expectCode(() => scoreLegacyBtcEtfFlow(summary('BTC', NaN)), 'INVALID_SCORE_INPUT');
    expectCode(() => scoreLegacyBtcEtfFlow(null), 'INVALID_SCORE_INPUT');
  });
});
