// Login of the CryptoPredict X hourly run without a stored key (owner decision 57, 24 Dec 2026).
// GitHub signs a token for each run, valid for some minutes. Only the hourly workflow on `main` of one repository passes.
export const ISSUER = 'https://token.actions.githubusercontent.com';
export const AUDIENCE = 'pulseworker-v1-raw';
const KEYS_URL = ISSUER + '/.well-known/jwks';
// Ids, because a repository or owner name can be taken by another person later.
const MUST_BE = {
  iss: ISSUER, aud: AUDIENCE, repository_id: '1502888283', repository_owner_id: '295302522', ref: 'refs/heads/main', ref_type: 'branch',
  workflow_ref: 'quiquandon-oss/CryptoPredictX/.github/workflows/collect.yml@refs/heads/main',
};
const EVENTS = ['schedule', 'workflow_dispatch'];
const SKEW_S = 60, MAX_LIFE_S = 3600, MAX_TOKEN = 8192, KEYS_AGE = 3600000, KEYS_RETRY = 60000;

const bytes = (s) => {
  if (!/^[A-Za-z0-9_-]+$/.test(s)) throw new Error('not base64url');
  return Uint8Array.from(atob(s.replace(/-/g, '+').replace(/_/g, '/')), (c) => c.charCodeAt(0));
};
const part = (s) => JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(bytes(s)));

let keys = { list: null, read: -Infinity, tried: -Infinity };
export const forgetKeys = () => { keys = { list: null, read: -Infinity, tried: -Infinity }; };
async function publicKey(kid, now, fetchImpl) {
  const known = () => keys.list?.find((k) => k.kid === kid && k.kty === 'RSA');
  // Read again when old or when the key is new, but at most once a minute: a false token must not cause many reads.
  if ((now - keys.read > KEYS_AGE || !known()) && now - keys.tried > KEYS_RETRY) {
    keys.tried = now;
    const ctl = new AbortController(), timer = setTimeout(() => ctl.abort(), 5000);
    try {
      const r = await fetchImpl(KEYS_URL, { signal: ctl.signal, redirect: 'manual' });
      const list = r.status === 200 ? (await r.json())?.keys : null;
      if (Array.isArray(list) && list.length) keys = { list, read: now, tried: now };
    } catch { /* the check below decides */ } finally { clearTimeout(timer); }
  }
  if (now - keys.read > KEYS_AGE) throw new Error('keys_unavailable');
  return known();
}

// 'ok', 'refused', or 'unavailable' when the public keys of GitHub cannot be read. Never 'ok' without a checked signature.
export async function checkGithubIdentity(token, { now = Date.now(), fetchImpl = fetch } = {}) {
  try {
    const p = token.length <= MAX_TOKEN ? token.split('.') : [];
    if (p.length !== 3) return 'refused';
    const head = part(p[0]), c = part(p[1]), s = now / 1000;
    if (head.alg !== 'RS256' || typeof head.kid !== 'string' || head.crit !== undefined) return 'refused';
    if (Object.entries(MUST_BE).some(([k, v]) => c[k] !== v) || !EVENTS.includes(c.event_name)) return 'refused';
    if (![c.iat, c.nbf, c.exp].every(Number.isFinite)) return 'refused';
    if (c.exp <= s || c.iat > s + SKEW_S || c.nbf > s + SKEW_S || c.exp - c.iat > MAX_LIFE_S) return 'refused';
    const jwk = await publicKey(head.kid, now, fetchImpl);
    if (!jwk) return 'refused';
    const algorithm = { name: 'RSASSA-PKCS1-v1_5', hash: 'SHA-256' };
    const key = await crypto.subtle.importKey('jwk', { kty: 'RSA', n: jwk.n, e: jwk.e }, algorithm, false, ['verify']);
    return (await crypto.subtle.verify(algorithm, key, bytes(p[2]), new TextEncoder().encode(p[0] + '.' + p[1]))) === true ? 'ok' : 'refused';
  } catch (e) { return e?.message === 'keys_unavailable' ? 'unavailable' : 'refused'; }
}
