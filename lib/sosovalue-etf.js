/**
 * Pure SoSoValue ETF aggregate-history parser.
 *
 * This module performs no network requests, credential access, persistence,
 * clock reads, or redistribution. It validates fixture/provider payloads only.
 * Do not connect it to scheduled collection or a Worker proxy unless the
 * permitted data-use scope has been confirmed in writing.
 */

export class SoSoValueEtfPayloadError extends Error {
  constructor(code, message) {
    super(message);
    this.name = 'SoSoValueEtfPayloadError';
    this.code = code;
  }
}

function isCalendarDate(value) {
  if (typeof value !== 'string' || !/^\d{4}-\d{2}-\d{2}$/.test(value)) return false;
  const parsed = new Date(`${value}T00:00:00.000Z`);
  return Number.isFinite(parsed.getTime()) && parsed.toISOString().slice(0, 10) === value;
}

/**
 * Validate and normalize GET /openapi/v1/etfs/summary-history.
 * Returns newest-first daily rows and the sum of the newest seven returned
 * trading dates. Zero and negative inflows are preserved as real values.
 *
 * @param {unknown} payload SoSoValue v1 response envelope
 * @param {{ symbol?: string, countryCode?: string }} options
 */
export function parseSoSoValueEtfSummary(payload, options = {}) {
  const symbol = options.symbol ?? 'BTC';
  const countryCode = options.countryCode ?? 'US';

  if (!payload || typeof payload !== 'object' || Array.isArray(payload)) {
    throw new SoSoValueEtfPayloadError('INVALID_ENVELOPE', 'Response must be an object');
  }
  if (payload.code !== 0) {
    throw new SoSoValueEtfPayloadError('API_ERROR', 'SoSoValue response code is not success');
  }
  if (!Array.isArray(payload.data)) {
    throw new SoSoValueEtfPayloadError('INVALID_DATA', 'Response data must be an array');
  }
  if (payload.data.length === 0) {
    throw new SoSoValueEtfPayloadError('EMPTY_DATA', 'No ETF aggregate observations returned');
  }

  const seenDates = new Set();
  const rows = payload.data.map((row, index) => {
    if (!row || typeof row !== 'object' || Array.isArray(row)) {
      throw new SoSoValueEtfPayloadError('INVALID_ROW', `Observation ${index} must be an object`);
    }
    if (!isCalendarDate(row.date)) {
      throw new SoSoValueEtfPayloadError('INVALID_DATE', `Observation ${index} has an invalid trading date`);
    }
    if (seenDates.has(row.date)) {
      throw new SoSoValueEtfPayloadError('DUPLICATE_DATE', `Duplicate trading date: ${row.date}`);
    }
    seenDates.add(row.date);

    if (typeof row.total_net_inflow !== 'number' || !Number.isFinite(row.total_net_inflow)) {
      throw new SoSoValueEtfPayloadError('INVALID_FLOW', `Observation ${index} has no finite numeric total_net_inflow`);
    }

    return Object.freeze({
      date: row.date,
      total_net_inflow_usd: row.total_net_inflow,
      symbol,
      country_code: countryCode,
    });
  });

  rows.sort((a, b) => b.date.localeCompare(a.date));
  const latest = rows[0];

  return Object.freeze({
    symbol,
    country_code: countryCode,
    currency: 'USD',
    metric: 'daily_total_net_inflow',
    observation_date: latest.date,
    latest_net_inflow_usd: latest.total_net_inflow_usd,
    latest_7_trading_days_net_inflow_usd: rows
      .slice(0, 7)
      .reduce((sum, row) => sum + row.total_net_inflow_usd, 0),
    rows: Object.freeze(rows),
  });
}

/**
 * Preserve the historical V1 BTC ETF-flow source score.
 *
 * Historical formula from CryptoPulse V1:
 *   to0_100(satur(latest_daily_usd / 1e6, 100))
 * where satur(x, scale) = tanh(x / scale) and
 *       to0_100(x) = round((x + 1) * 50).
 *
 * This is a pure transformation only. It does not imply permission to fetch,
 * persist, proxy, or redistribute provider data.
 */
export function scoreLegacyBtcEtfFlow(summary) {
  if (!summary || summary.symbol !== 'BTC' || summary.currency !== 'USD' ||
      summary.metric !== 'daily_total_net_inflow' ||
      typeof summary.latest_net_inflow_usd !== 'number' ||
      !Number.isFinite(summary.latest_net_inflow_usd)) {
    throw new SoSoValueEtfPayloadError(
      'INVALID_SCORE_INPUT',
      'A validated BTC daily USD net-flow summary is required',
    );
  }

  const millions = summary.latest_net_inflow_usd / 1e6;
  const saturated = Math.tanh(millions / 100);
  return Math.round((saturated + 1) * 50);
}
