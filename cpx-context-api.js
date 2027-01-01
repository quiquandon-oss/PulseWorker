// CryptoPredict X context API: authenticated and read-only.
// Owner decision, 24 Dec 2026: every V1 and V2 source is available raw through /v1/context/raw (see cpx-raw.js).
// V1/V2 scores, composites, risk regime and forecasts are never served.
import { FRED_HEADERS, RAW_SOURCES, RAW_VERSION, latestRaw, rawHistory } from "./cpx-raw.js";
import { checkGithubIdentity } from "./cpx-github-identity.js";
const MAX_FRED_DAYS = 400;
const MAX_BODY_BYTES = 2 * 1024 * 1024;
const RATE_WINDOW_MS = 60_000;
const RATE_LIMIT = 60;
const rateWindows = new Map();
const COINS = new Set(["bitcoin", "ethereum", "solana", "chainlink", "hyperliquid"]);
const FRED_SERIES_BY_WORKER = {
  "pulseworker-v1": new Set(["DGS10", "NASDAQCOM", "SP500"]),
  "pulseworker-v2": new Set(["DGS2", "DGS10"])
};

const V1_CATALOG = [
  ["fng","Alternative.me","market_sentiment","raw","raw_api_allowed","daily","provider timestamp"],
  ["funding","Hyperliquid","derivatives","raw","raw_api_allowed","hourly","provider observation time"],
  ["longshort","Hyperliquid","derivatives","raw","raw_api_allowed","hourly","provider observation time"],
  ["global","CoinGecko","market","raw","raw_api_allowed","provider update","last_updated"],
  ["coingecko_markets","CoinGecko","market_prices","raw","raw_api_allowed","provider update","last_updated"],
  ["coingecko_market_chart","CoinGecko","market_history","raw","raw_api_allowed","provider millisecond timestamps","provider timestamp"],
  ["cryptonews","CoinTelegraph","news","raw","raw_api_allowed","feed cadence","published_at"],
  ["macrogeo","Investing.com","macro_news","raw","raw_api_allowed","feed cadence","published_at"],
  ["geopolitics","BBC","geopolitical_news","raw","raw_api_allowed","feed cadence","published_at"],
  ["regulatory","CoinDesk + The Block","regulatory_news","raw","raw_api_allowed","feed cadence","published_at"],
  ["sosovalue","SoSoValue","market_context","raw","excluded","unknown","unknown","removed by project decision"],
  ["onchain","mempool.space","onchain","raw","raw_api_allowed","provider cadence","provider timestamp"],
  ["oil","Hyperliquid","macro_market","raw","raw_api_allowed","hourly","provider observation time"],
  ["yield10y","FRED","macro","raw","raw_api_allowed","daily","date-only"],
  ["usd","Hyperliquid","macro_market","raw","raw_api_allowed","hourly","provider observation time"],
  ["nasdaq","FRED","macro_market","raw","raw_api_allowed","daily","date-only"],
  ["sp500","FRED","macro_market","raw","raw_api_allowed","daily","date-only"],
  ["ninemag","Yahoo Finance","equities","raw","raw_api_allowed","provider cadence","provider timestamp"],
  ["foufi","YouTube","video_information","raw","raw_api_allowed","per publication","published_at"],
  ["hugo","YouTube","video_information","raw","raw_api_allowed","per publication","published_at"],
  ["etfflows","CryptoETF.today","etf","raw","private_only","T+1","provider date"],
  ["hypefunding","Hyperliquid","derivatives","raw","raw_api_allowed","hourly","provider observation time"],
  ["gold","Hyperliquid","macro_market","raw","raw_api_allowed","hourly","provider observation time"],
  ["strc","Yahoo Finance","equities","raw","raw_api_allowed","provider cadence","provider timestamp"],
  ["hloi","PulseWorker V1","derived_market_metric","derived","derived_excluded","hourly","snapshot time"],
  ["riskregime","PulseWorker V1","risk_regime","derived","derived_excluded","hourly","calculation time"],
  ["v1_composite","PulseWorker V1","sentiment_composite","derived","derived_excluded","hourly","calculation time","sentiment excluded by project policy"],
  ["foufi_digest","PulseWorker V1","video_summary","derived","derived_excluded","per publication","processing time"],
  ["source_weights","PulseWorker V1","source_quality","derived","derived_excluded","periodic","calculation time"]
].map(([id,provider,family,kind,policy,cadence,timestamp_semantics,note]) => ({
  source_id:id,provider,family,kind,policy,cadence,freshness_window:"not_verified",timestamp_semantics,
  configuration_state:"not_verified", availability: policy === "excluded" ? "removed" : policy === "private_only" ? "segregated" : policy === "raw_api_allowed" ? "api_route" : "catalogue_only",
  licence_class: policy === "private_only" ? "private_research_only" : policy === "excluded" ? "excluded" : policy === "raw_api_allowed" ? "personal_use_only_attribution_required" : "review_required",
  schema_version:"catalog-v1", ...(note ? {note} : {})
}));

const V2_CATALOG = [
  ["decrypt","Decrypt","news","raw","metadata_only","feed cadence","published_at"],
  ["bitcoinmagazine","Bitcoin Magazine","news","raw","disabled","feed cadence","published_at","feed redirects to HTTP"],
  ["cryptoslate","CryptoSlate","news","raw","metadata_only","feed cadence","published_at"],
  ["sec_press","SEC","regulatory_news","raw","metadata_only","publisher cadence","published_at"],
  ["cftc_press","CFTC","regulatory_news","raw","metadata_only","publisher cadence","published_at"],
  ["fed_press","Federal Reserve","macro_news","raw","metadata_only","publisher cadence","published_at"],
  ["ecb_press","ECB","macro_news","raw","metadata_only","publisher cadence","published_at"],
  ["sec_edgar","SEC EDGAR","filings","raw","metadata_only","filing cadence","filing acceptance time"],
  ["fred_dgs2","FRED","macro","raw","raw_api_allowed","daily","date-only"],
  ["fred_dgs10","FRED","macro","raw","raw_api_allowed","daily","date-only"],
  ["fred_release_calendar","FRED","macro_calendar","raw","metadata_only","release schedule","date-only"],
  ["deribit_dvol","Deribit","derivatives","raw","metadata_only","provider cadence","provider timestamp"],
  ["deribit_options_oi","Deribit","derivatives","raw","metadata_only","provider cadence","provider timestamp"],
  ["okx_liquidations","OKX","derivatives","raw","metadata_only","event stream","event timestamp"],
  ["binance_force_orders","Binance","derivatives","raw","disabled","sampled/optional","event timestamp","disabled unless explicit sampling config is enabled"],
  ["hyperliquid_market","Hyperliquid","market","raw","metadata_only","provider cadence","provider timestamp"],
  ["defillama_usdt_supply","DeFiLlama","stablecoins","raw","metadata_only","provider cadence","provider timestamp","full connector tracked separately in QUI-56"],
  ["coinmarketcap","CoinMarketCap","market_context","raw","excluded","provider cadence","provider timestamp","licence restricts redistribution"],
  ["cryptoetf","CryptoETF.today","etf","raw","private_only","T+1","provider date"],
  ["v2_sentiment_evidence","PulseWorker V2","sentiment_evidence","derived","derived_excluded","collector cadence","retrieval/publication times"],
  ["v2_event_classifications","PulseWorker V2","event_classification","derived","derived_excluded","detector cadence","calculation time"],
  ["v2_glm_outputs","PulseWorker V2","model_output","derived","derived_excluded","model cadence","calculation time"],
  ["v2_forecasts_and_learning","PulseWorker V2","forecast_learning","derived","derived_excluded","model cadence","calculation time"]
].map(([id,provider,family,kind,policy,cadence,timestamp_semantics,note]) => ({
  source_id:id,provider,family,kind,policy,cadence,freshness_window:"not_verified",timestamp_semantics,
  configuration_state:"not_verified", availability: policy === "disabled" ? "disabled" : policy === "excluded" ? "restricted" : policy === "private_only" ? "segregated" : policy === "raw_api_allowed" ? "api_route" : "catalogue_only",
  licence_class: policy === "private_only" ? "private_research_only" : policy === "excluded" ? "restricted" : "review_required",
  schema_version:"catalog-v1", ...(note ? {note} : {})
}));

function json(body, status = 200) {
  return new Response(JSON.stringify(body), {status,headers:{"Content-Type":"application/json","Cache-Control":"no-store","X-Content-Type-Options":"nosniff"}});
}
function safeEqual(a,b) {
  if (typeof a !== "string" || typeof b !== "string" || !a || !b) return false;
  let diff = a.length ^ b.length;
  for (let i=0;i<Math.max(a.length,b.length);i++) diff |= (a.charCodeAt(i)||0) ^ (b.charCodeAt(i)||0);
  return diff === 0;
}
function validDate(s) {
  if (!/^\d{4}-\d{2}-\d{2}$/.test(s)) return false;
  const d = new Date(s + "T00:00:00Z");
  return Number.isFinite(d.getTime()) && d.toISOString().slice(0,10) === s;
}
function daysBetween(a,b) { return Math.floor((Date.parse(b+"T00:00:00Z")-Date.parse(a+"T00:00:00Z"))/86400000); }
function rateAllowed(token, now) {
  // Per-isolate safety ceiling, in addition to the required CPX_RATE_LIMITER platform binding.
  let key = "cpx-consumer";
  let w = rateWindows.get(key);
  if (!w || now-w.start >= RATE_WINDOW_MS) { w={start:now,count:0}; rateWindows.set(key,w); }
  w.count++;
  if (rateWindows.size > 256) for (const [k,v] of rateWindows) if (now-v.start >= RATE_WINDOW_MS) rateWindows.delete(k);
  return w.count <= RATE_LIMIT;
}
function requestId() { return crypto.randomUUID(); }
async function readBoundedBody(response) {
  const reader = response.body?.getReader();
  if (!reader) {
    const bytes = new Uint8Array(await response.arrayBuffer());
    if (bytes.byteLength > MAX_BODY_BYTES) throw new Error("too_large");
    return new TextDecoder("utf-8", {fatal:true}).decode(bytes);
  }
  const chunks = [];
  let total = 0;
  while (true) {
    const {done,value} = await reader.read();
    if (done) break;
    total += value.byteLength;
    if (total > MAX_BODY_BYTES) {
      await reader.cancel().catch(() => {});
      throw new Error("too_large");
    }
    chunks.push(value);
  }
  const bytes = new Uint8Array(total);
  let offset = 0;
  for (const chunk of chunks) { bytes.set(chunk,offset); offset += chunk.byteLength; }
  return new TextDecoder("utf-8", {fatal:true}).decode(bytes);
}
async function fetchJson(url, headers = {}) {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), 15_000);
  try {
    // Cloudflare Workers runtime limits (compatibility_date 2024-11-01): the `cache` init field is not
    // implemented and redirect:"error" is unsupported; both throw. Use "manual" and reject any 3xx here.
    const res = await fetch(url,{headers,signal:controller.signal,redirect:"manual"});
    if (res.status >= 300 && res.status < 400) { await res.body?.cancel(); throw new Error("redirect"); }
    if (!res.ok) {
      const e = new Error(res.status === 429 ? "rate_limited" : "upstream");
      e.status = res.status; e.retryAfter = res.headers.get("retry-after"); throw e;
    }
    const len = Number(res.headers.get("content-length") || 0);
    if (len > MAX_BODY_BYTES) {
      await res.body?.cancel();
      throw new Error("too_large");
    }
    const text = await readBoundedBody(res);
    try { return JSON.parse(text); } catch { throw new Error("invalid_json"); }
  } finally { clearTimeout(timer); }
}
function isoNow(now) { return new Date(now).toISOString(); }

export async function handleCryptoPredictContextApi(request, env, worker, now = Date.now()) {
  const url = new URL(request.url);
  if (!url.pathname.startsWith("/v1/context")) return null;
  if (request.method !== "GET") return json({ok:false,error:"method_not_allowed"},405);
  const expected = worker === "pulseworker-v1" ? env.CPX_READ_TOKEN_V1 : env.CPX_READ_TOKEN_V2;
  const auth = request.headers.get("Authorization") || "";
  const token = auth.startsWith("Bearer ") ? auth.slice(7) : "";
  // Two ways in: the stored token (all routes), or a signed GitHub identity (raw sources on V1 only, owner decision 57).
  const raw = worker === "pulseworker-v1" && /^\/v1\/context\/raw(\/|$)/.test(url.pathname);
  if (raw && token.split(".").length === 3 && !safeEqual(token, expected)) {
    const identity = await checkGithubIdentity(token,{now});
    if (identity !== "ok") return identity === "unavailable" ? json({ok:false,error:"service_unavailable"},503) : json({ok:false,error:"unauthorized"},401);
  } else {
    if (!expected || expected.length < 32) return json({ok:false,error:"service_unavailable"},503);
    if (!safeEqual(token, expected)) return json({ok:false,error:"unauthorized"},401);
  }
  // Platform-level limit (Cloudflare Workers Rate Limiting binding), required:
  // without it the API fails closed. The per-isolate counter stays as a second ceiling.
  const limiter = env.CPX_RATE_LIMITER;
  if (!limiter || typeof limiter.limit !== "function") return json({ok:false,error:"service_unavailable"},503);
  let platform;
  try { platform = await limiter.limit({key:"cpx-consumer"}); } catch { return json({ok:false,error:"service_unavailable"},503); }
  if (!platform || platform.success !== true || !rateAllowed(token,now)) return json({ok:false,error:"rate_limited"},429);

  const rid = requestId();
  if (url.pathname === "/v1/context/health") {
    return json({ok:true,schema_version:"context-api-v1",worker,generated_at:isoNow(now),datasets:worker === "pulseworker-v1" ? ["source_catalog","fred_observations","coingecko_global","coingecko_markets","coingecko_market_chart","raw_sources"] : ["source_catalog","fred_observations"]});
  }
  if (url.pathname === "/v1/context/sources") {
    return json({ok:true,schema_version:"context-api-v1",worker,generated_at:isoNow(now),sources:worker === "pulseworker-v1" ? V1_CATALOG : V2_CATALOG});
  }

  // All sources, raw. V1 and V2 share one database, so this Worker serves both.
  if (url.pathname === "/v1/context/raw" || url.pathname.startsWith("/v1/context/raw/")) {
    if (worker !== "pulseworker-v1") return json({ok:false,error:"forbidden"},403);
    const head = {ok:true,schema_version:"context-api-v1",raw_version:RAW_VERSION,worker,request_id:rid,generated_at:isoNow(now)};
    if (url.pathname === "/v1/context/raw") {
      try { return json({...head,sources:await latestRaw(env,now)}); }
      catch { return json({ok:false,error:"store_unavailable"},503); }
    }
    const m = url.pathname.match(/^\/v1\/context\/raw\/([a-z0-9_]+)\/history$/);
    if (!m || !Object.hasOwn(RAW_SOURCES,m[1])) return json({ok:false,error:"not_found"},404);
    const from = Number(url.searchParams.get("from")), to = Number(url.searchParams.get("to") || now);
    if (!Number.isInteger(from) || !Number.isInteger(to) || from <= 0 || to < from || to-from > MAX_FRED_DAYS*86400000) return json({ok:false,error:"invalid_request"},400);
    try {
      const got = await rawHistory(env,m[1],from,to,{now});
      return json({...head,source:m[1],provider:RAW_SOURCES[m[1]].provider,rows:got.rows,next:got.next});
    } catch (e) {
      const code = e.name === "AbortError" ? "provider_timeout" : ["rate_limited","provider_unavailable"].includes(e.message) ? e.message : "provider_error";
      return json({ok:false,error:code},code === "rate_limited" ? 429 : code === "provider_timeout" ? 504 : code === "provider_unavailable" ? 503 : 502);
    }
  }

  const fred = url.pathname.match(/^\/v1\/context\/fred\/series\/([A-Z0-9]+)\/observations$/);
  if (fred) {
    const series = fred[1];
    const start = url.searchParams.get("observation_start") || "";
    const end = url.searchParams.get("observation_end") || new Date(now).toISOString().slice(0,10);
    if (!FRED_SERIES_BY_WORKER[worker]?.has(series) || !validDate(start) || !validDate(end) || daysBetween(start,end) < 0 || daysBetween(start,end) > MAX_FRED_DAYS) {
      return json({ok:false,error:"invalid_request",detail:"series/date range not allowed"},400);
    }
    if (!env.FRED_API_KEY) return json({ok:false,error:"provider_unavailable"},503);
    const upstream = new URL("https://api.stlouisfed.org/fred/series/observations");
    upstream.searchParams.set("series_id",series);
    upstream.searchParams.set("api_key",env.FRED_API_KEY);
    upstream.searchParams.set("file_type","json");
    upstream.searchParams.set("observation_start",start);
    upstream.searchParams.set("observation_end",end);
    try {
      const payload = await fetchJson(upstream.toString(), FRED_HEADERS);
      if (!Array.isArray(payload.observations)) return json({ok:false,error:"provider_error"},502);
      return json({ok:true,schema_version:"context-api-v1",worker,provider:"FRED",dataset:series,request_id:rid,
        retrieved_at:isoNow(now),provider_time_semantics:"date_only",observations:payload.observations,
        provenance:{provider_url:"https://api.stlouisfed.org/fred/series/observations",series_id:series,units:series==="DGS2"||series==="DGS10"?"percent":"index",raw:true,attribution_notice:"This product uses the FRED® API but is not endorsed or certified by the Federal Reserve Bank of St. Louis.",terms_url:"https://fred.stlouisfed.org/docs/api/terms_of_use.html"}});
    } catch (e) {
      if (e.name === "AbortError") return json({ok:false,error:"provider_timeout"},504);
      if (e.message === "rate_limited") return new Response(JSON.stringify({ok:false,error:"rate_limited"}),{status:429,headers:{"Content-Type":"application/json","Cache-Control":"no-store",...(e.retryAfter?{"Retry-After":e.retryAfter}:{})}});
      return json({ok:false,error:e.message==="too_large"?"response_too_large":"provider_error"},502);
    }
  }

  if (url.pathname === "/v1/context/coingecko/global") {
    if (worker !== "pulseworker-v1") return json({ok:false,error:"forbidden"},403);
    const headers = {"Accept":"application/json"};
    if (env.COINGECKO_DEMO_API_KEY) headers["x-cg-demo-api-key"] = env.COINGECKO_DEMO_API_KEY;
    try {
      const payload = await fetchJson("https://api.coingecko.com/api/v3/global",headers);
      if (!payload || typeof payload.data !== "object" || payload.data === null) return json({ok:false,error:"provider_error"},502);
      return json({ok:true,schema_version:"context-api-v1",worker,provider:"CoinGecko",dataset:"global",request_id:rid,
        retrieved_at:isoNow(now),provider_time_semantics:"last_updated",observations:payload.data,
        provenance:{provider_url:"https://api.coingecko.com/api/v3/global",raw:true,attribution_notice:"Data provided by CoinGecko",attribution_url:"https://www.coingecko.com/en/api"}});
    } catch (e) {
      if (e.name === "AbortError") return json({ok:false,error:"provider_timeout"},504);
      if (e.message === "rate_limited") return new Response(JSON.stringify({ok:false,error:"rate_limited"}),{status:429,headers:{"Content-Type":"application/json","Cache-Control":"no-store",...(e.retryAfter?{"Retry-After":e.retryAfter}:{})}});
      return json({ok:false,error:e.message==="too_large"?"response_too_large":"provider_error"},502);
    }
  }

  if (url.pathname === "/v1/context/coingecko/markets") {
    if (worker !== "pulseworker-v1") return json({ok:false,error:"forbidden"},403);
    const idsRaw = url.searchParams.get("ids") || Array.from(COINS).join(",");
    const ids = idsRaw.split(",").map(x=>x.trim()).filter(Boolean);
    const vs = url.searchParams.get("vs_currency") || "usd";
    if (vs !== "usd" || !ids.length || ids.length > 5 || new Set(ids).size !== ids.length || ids.some(x=>!COINS.has(x))) return json({ok:false,error:"invalid_request"},400);
    const upstream = new URL("https://api.coingecko.com/api/v3/coins/markets");
    upstream.searchParams.set("vs_currency","usd");
    upstream.searchParams.set("ids",ids.join(","));
    upstream.searchParams.set("order","market_cap_desc");
    upstream.searchParams.set("per_page",String(ids.length));
    upstream.searchParams.set("page","1");
    upstream.searchParams.set("sparkline","false");
    const headers = {"Accept":"application/json"};
    if (env.COINGECKO_DEMO_API_KEY) headers["x-cg-demo-api-key"] = env.COINGECKO_DEMO_API_KEY;
    try {
      const payload = await fetchJson(upstream.toString(),headers);
      if (!Array.isArray(payload)) return json({ok:false,error:"provider_error"},502);
      return json({ok:true,schema_version:"context-api-v1",worker,provider:"CoinGecko",dataset:"markets",request_id:rid,
        retrieved_at:isoNow(now),provider_time_semantics:"last_updated",observations:payload,
        provenance:{provider_url:"https://api.coingecko.com/api/v3/coins/markets",asset_ids:ids,vs_currency:"usd",raw:true,attribution_notice:"Data provided by CoinGecko",attribution_url:"https://www.coingecko.com/en/api"}});
    } catch (e) {
      if (e.name === "AbortError") return json({ok:false,error:"provider_timeout"},504);
      if (e.message === "rate_limited") return new Response(JSON.stringify({ok:false,error:"rate_limited"}),{status:429,headers:{"Content-Type":"application/json","Cache-Control":"no-store",...(e.retryAfter?{"Retry-After":e.retryAfter}:{})}});
      return json({ok:false,error:e.message==="too_large"?"response_too_large":"provider_error"},502);
    }
  }

  const chart = url.pathname.match(/^\/v1\/context\/coingecko\/coins\/([a-z]+)\/market-chart$/);
  if (chart) {
    if (worker !== "pulseworker-v1") return json({ok:false,error:"forbidden"},403);
    const coin = chart[1], days = url.searchParams.get("days") || "1";
    if (!COINS.has(coin) || !["1","7","14","30"].includes(days) || (url.searchParams.get("vs_currency") || "usd") !== "usd") return json({ok:false,error:"invalid_request"},400);
    const upstream = new URL("https://api.coingecko.com/api/v3/coins/"+coin+"/market_chart");
    upstream.searchParams.set("vs_currency","usd"); upstream.searchParams.set("days",days);
    const headers = {"Accept":"application/json"};
    if (env.COINGECKO_DEMO_API_KEY) headers["x-cg-demo-api-key"] = env.COINGECKO_DEMO_API_KEY;
    try {
      const payload = await fetchJson(upstream.toString(),headers);
      if (!Array.isArray(payload.prices) || !Array.isArray(payload.market_caps) || !Array.isArray(payload.total_volumes)) return json({ok:false,error:"provider_error"},502);
      return json({ok:true,schema_version:"context-api-v1",worker,provider:"CoinGecko",dataset:"market_chart",request_id:rid,
        retrieved_at:isoNow(now),provider_time_semantics:"provider_millisecond_timestamps",observations:payload,
        provenance:{provider_url:"https://api.coingecko.com/api/v3/coins/"+coin+"/market_chart",coin_id:coin,days:Number(days),vs_currency:"usd",raw:true,attribution_notice:"Data provided by CoinGecko",attribution_url:"https://www.coingecko.com/en/api"}});
    } catch (e) {
      if (e.name === "AbortError") return json({ok:false,error:"provider_timeout"},504);
      if (e.message === "rate_limited") return new Response(JSON.stringify({ok:false,error:"rate_limited"}),{status:429,headers:{"Content-Type":"application/json","Cache-Control":"no-store",...(e.retryAfter?{"Retry-After":e.retryAfter}:{})}});
      return json({ok:false,error:e.message==="too_large"?"response_too_large":"provider_error"},502);
    }
  }
  return json({ok:false,error:"not_found"},404);
}

export const __test = {safeEqual,validDate,daysBetween,rateAllowed,V1_CATALOG,V2_CATALOG};
