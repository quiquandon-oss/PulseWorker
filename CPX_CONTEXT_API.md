# CryptoPredict X context API

Private, read-only access for CryptoPredict X to the raw data of every V1 and V2 source.
Owner decision, 24 Dec 2026: all V1 and V2 sources can be reused raw. V1/V2 scores and forecasts cannot.

## Authentication

All routes require `Authorization: Bearer <dedicated consumer token>`.

- V1 secret name: `CPX_READ_TOKEN_V1`
- V2 secret name: `CPX_READ_TOKEN_V2`

Use a unique random token of at least 32 characters for each Worker. Do not reuse APP_SECRET, OPS_ADMIN_TOKEN, STAGE7_ADMIN_TOKEN, or any UI/session token. Never place tokens in URLs, source, Actions output, or logs.

### GitHub identity (raw sources on V1 only)

Owner decision 57, 24 Dec 2026, code in `cpx-github-identity.js`. The hourly CryptoPredict X run can also log in with a
token that GitHub signs for that run. No key is stored for it. V1 accepts it only for `/v1/context/raw*`, and only from
`collect.yml` on `main` of the CryptoPredictX repository (checked by repository id and owner id), with the audience
`pulseworker-v1-raw`. If the public keys of GitHub cannot be read, V1 answers 503. The stored token still works.

## Routes

| Method | Route | V1 | V2 |
|---|---|---:|---:|
| GET | `/v1/context/health` | yes | yes |
| GET | `/v1/context/sources` | yes | yes |
| GET | `/v1/context/raw` | yes | no (V1 serves both) |
| GET | `/v1/context/raw/{id}/history?from=<ms>&to=<ms>` | yes | no (V1 serves both) |
| GET | `/v1/context/fred/series/{series}/observations?observation_start=YYYY-MM-DD&observation_end=YYYY-MM-DD` | DGS10, NASDAQCOM, SP500 | DGS2, DGS10 |
| GET | `/v1/context/coingecko/global` | yes | no |
| GET | `/v1/context/coingecko/markets?ids=bitcoin,ethereum,solana,chainlink,hyperliquid&vs_currency=usd` | yes | no |
| GET | `/v1/context/coingecko/coins/{coin_id}/market-chart?vs_currency=usd&days=1|7|14|30` | yes | no |

## Raw sources (`/v1/context/raw`, code in `cpx-raw.js`)

- **Taken before scoring.** The hourly V1 run already calls the providers. The value is copied there before V1 makes a
  score from it, and saved in the table `cpx_raw_snapshots` (created on the first run, kept 200 days). There are no extra
  provider calls. The V1 score does not change. If V1 cannot score a value, the raw value is still saved.
- **V2 sources** (OKX, Deribit, press feeds, MicroStrategy 8-K, CoinMarketCap, 2-year yield) are read from the tables
  that V2 fills, because V1 and V2 use one database.
- **Every source has one status: `ok` or `stale`.** `stale` comes with a short reason: old data, failed reads, no data,
  or no collector.
- **FRED** (`yield10y`, `nasdaq`, `sp500`) is read at 06, 17 and 23 UTC, with hourly tries after a failure. It is
  `stale` when no read has succeeded for 14 hours.
- **Only for CryptoPredict X** (owner decision 58, 24 Dec 2026), never in the V1 score. Read at the same three hours:
  - `vix`: FRED `VIXCLS`. `credit_stress`: FRED `BAMLH0A0HYM2`.
  - `dollar_liquidity`: FRED `WALCL` minus `WDTGAL` minus `RRPONTSYD`, in billions of dollars, usable from Saturday.
  - `usdc_supply`: DeFiLlama, one value a day, usable 2 hours after the day ends.
  - `econ_calendar`: number of announcements in the next 24 hours. Inflation (FRED release 10), jobs (release 50), and
    the Fed decisions (list `FED_MEETINGS`; add the 2028 dates before it ends).
- **Foufi** and **Hugo** (`hugo`, long videos of @hugobossai) give the title, the AI summary and the up/down opinion, by
  owner decision. Hugo is `stale` after 5 days without a new video.
- **Never served:** V1/V2 scores, composites, risk regime, forecasts.

`history` rows are `{ t, observed_at, values }`. `t` is the first time the value was usable. Use only rows with `t` at or
before the forecast time. Long ranges come in windows: call again with `from = next` until `next` is null. A row can repeat at a window edge. Hourly snapshots are served every 6 hours.
Rules for `t`: a FRED value on the next weekday at 23:00 UTC; a US stock close at 22:00 UTC; an hourly candle when it
closes; Foufi, Hugo and press items when the Worker processed them.

ETF flows are not in this route. CryptoPredict X already collects them itself.

## Provider attribution and use limits

These context routes are intended for the owner's private, personal-use CryptoPredict X instance only. They are not a public data feed and must not be exposed as reusable API access, redistributed, sublicensed, resold or syndicated.

- **FRED:** preserve the provider's observation date and display the notice returned in `provenance.attribution_notice`: "This product uses the FRED® API but is not endorsed or certified by the Federal Reserve Bank of St. Louis." Link the application to the [FRED API Terms of Use](https://fred.stlouisfed.org/docs/api/terms_of_use.html). FRED series may have separate third-party rights; a series with a copyright/pre-approval notice must not be shared beyond personal use without permission.
- **CoinGecko (V1 only):** preserve `provenance.attribution_notice` and `attribution_url`. CoinGecko attribution is required when data is publicly displayed. The standard API terms do not grant redistribution or syndication rights; commercial use requires the applicable paid plan/licence. Do not make this private relay available to other users or expose reusable raw API data without the required agreement.

If the product's audience or use changes from the owner's private personal use, stop raw transfer until the relevant plan, rights, attribution placement and terms have been verified.

## Data boundary

V1/V2 scores, source weights, risk regime, GLM outputs, event classifications, forecasts and learning outputs are never served.

FRED observations preserve provider `date` and `value`, including `"."` missing markers. FRED is date-only; no intraday publication time is fabricated. CoinGecko market-chart arrays preserve provider millisecond timestamps. All envelopes include retrieval time separately from provider time semantics.

## Bounds and operational gates

- FRED series are allowlisted per Worker; date window is at most 400 days.
- CoinGecko IDs and periods are allowlisted.
- Upstream timeout: 15 seconds. Maximum response: 2 MiB.
- Responses are `no-store`; upstream error bodies are never returned.
- Upstream 429 is returned as 429 with Retry-After when supplied.
- Current 60/minute limit is per Worker isolate and is only a safety ceiling. A platform-level rate-limit control must be configured and verified before production deployment.
- Merging to `main` deploys the Worker. No secret changes.
