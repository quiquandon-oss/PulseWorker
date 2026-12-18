# FRED macro source runbook — CryptoPulseV2

## Scope

This runbook covers the three existing server-side FRED sources:

| CryptoPulse source | FRED series | Meaning | Cadence |
|---|---|---|---|
| `yield10y` | `DGS10` | Market yield on U.S. Treasury securities at 10-year constant maturity | Daily, business days |
| `nasdaq` | `NASDAQCOM` | Nasdaq Composite index | Daily, market days |
| `sp500` | `SP500` | S&P 500 index | Daily, market days |

The collector makes one FRED observations request per series per hourly collection cycle (approximately 2,160 requests per 30-day month for all three streams). These are daily publisher observations, not hourly market snapshots. Repeated hourly reads can therefore legitimately return the same latest observation date until FRED publishes a new value.

## Credential prerequisite

1. The owner must register for a FRED account and request an API key through the official FRED API Keys page: https://fred.stlouisfed.org/docs/api/api_key.html
2. The FRED v1 observations endpoint requires a registered 32-character lowercase alphanumeric API key. The key is sent as the `api_key` query parameter.
3. The owner provisions the key as a Cloudflare Worker secret named exactly `FRED_API_KEY` on the intended Worker.
4. Never commit the key, put it in a frontend variable, include it in a screenshot, or log the full request URL. Do not copy or rotate credentials as part of this source implementation.

Production provisioning is a separate owner action. This PR does not add, read, expose, or change any Worker secret.

## Endpoint contract

`GET https://api.stlouisfed.org/fred/series/observations`

Required query parameters:
- `series_id`: one of `DGS10`, `NASDAQCOM`, `SP500`
- `api_key`: owner-provisioned `FRED_API_KEY`
- `file_type=json`
- `sort_order=desc`
- `limit=5`

FRED returns observations with `date` and `value` fields. The value `.` is FRED's missing-value marker and is skipped. Valid rows must have an ISO calendar date and a finite numeric string. The collector sorts by publisher date, de-duplicates dates, and requires at least two valid observations to calculate a change score.

## Timestamp and freshness rules

- `observed_at` is the latest valid FRED observation date at 00:00:00 UTC. It is not the time the Worker fetched the response.
- Daily series publish on business days. Weekends and market holidays can leave the latest observation date unchanged; this is expected.
- The collector allows up to five calendar days of age to cover normal weekend and holiday gaps. An older valid observation is recorded as `stale`, not `ok`.
- A publisher date more than five minutes in the future is an error.
- Missing key remains `unavailable`. Provider HTTP errors, API error payloads, malformed rows, or fewer than two valid observations remain visible as `error`. No neutral score, imputation, carry-forward or fabricated observation is allowed.

## Non-production validation checklist

1. Provision `FRED_API_KEY` only in a dedicated non-production Worker.
2. Run one collector cycle and inspect `yield10y`, `nasdaq`, and `sp500` separately.
3. Confirm each `ok` row has a score in [0, 100], a valid publisher date, a fetched timestamp, attempts and latency.
4. Confirm the latest publisher date is plausible for the U.S. business calendar; identical dates across repeated hourly polls are normal.
5. Verify missing-key, invalid-key/API error, HTTP error/429, malformed JSON, empty observations, missing-value marker, stale observation and timeout paths remain distinct.
6. Confirm no API key appears in logs, test output, error text or persisted provenance.
7. Do not read or write production D1, backfill history, alter frozen G0/G1 data, change source weights, or deploy as part of non-production validation.

## Rollback

The implementation change is isolated to FRED parsing and validation in `worker.js`. Roll back by reverting the FRED-validation commit(s) from the implementation PR. Do not remove or rotate the Worker secret as an implementation rollback step. Historical rows and source weights are not modified by this change.

## Official references

- FRED series observations endpoint: https://fred.stlouisfed.org/docs/api/fred/series_observations.html
- FRED API key registration and requirements: https://fred.stlouisfed.org/docs/api/api_key.html
