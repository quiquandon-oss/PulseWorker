// Passkey login for the private routes of V1: the purchase list and the portfolio value (owner decision 79, 24 Dec 2026).
// The passkey stays in the owner's Google account. This Worker keeps only its public key.
// PASSKEY_LOCK "1" closes the private routes. PASSKEY_SETUP_CODE (secret, 20 characters or more) lets the owner add a passkey;
// each code works one time only, also when nobody deletes it. Without a new code no passkey can be added.
export const ORIGIN = 'https://quiquandon-oss.github.io', RP_ID = 'quiquandon-oss.github.io';
export const PRIVATE_ROUTES = ['/txs-backup', '/portfolio-log', '/portfolio-history'];
const CHALLENGE_MS = 5 * 60000, SESSION_MS = 30 * 86400000, MAX_BODY = 8192, MAX_PASSKEYS = 5;

const enc = new TextEncoder();
const b64 = (u) => btoa(String.fromCharCode(...u)).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
const bytes = (s) => {
  if (typeof s !== 'string' || !/^[A-Za-z0-9_-]+$/.test(s)) throw new Error('bad_data');
  return Uint8Array.from(atob(s.replace(/-/g, '+').replace(/_/g, '/')), (c) => c.charCodeAt(0));
};
const sha = async (u) => new Uint8Array(await crypto.subtle.digest('SHA-256', u));
const hash = async (s) => b64(await sha(enc.encode(s)));
const random = () => b64(crypto.getRandomValues(new Uint8Array(32)));
const same = (a, b) => { let d = a.length ^ b.length; for (let i = 0; i < Math.min(a.length, b.length); i++) d |= a.charCodeAt(i) ^ b.charCodeAt(i); return d === 0; };

// The signature of a passkey is DER. WebCrypto needs the two numbers as 32 + 32 bytes.
function rawSignature(der) {
  if (der[0] !== 0x30 || der[1] !== der.length - 2) throw new Error('bad_signature');
  const out = new Uint8Array(64); let p = 2;
  for (const end of [32, 64]) {
    if (der[p] !== 2) throw new Error('bad_signature');
    let n = der.slice(p + 2, p + 2 + der[p + 1]); p += 2 + der[p + 1];
    while (n.length > 32 && n[0] === 0) n = n.slice(1);
    if (!n.length || n.length > 32) throw new Error('bad_signature');
    out.set(n, end - n.length);
  }
  if (p !== der.length) throw new Error('bad_signature');
  return out;
}
// The public key inside the signed data of the device: COSE, ES256 on P-256, always 77 bytes in this order.
const COSE = [[0, [0xa5, 1, 2, 3, 0x26, 0x20, 1, 0x21, 0x58, 0x20]], [42, [0x22, 0x58, 0x20]]];
const SPKI = [0x30, 0x59, 0x30, 0x13, 6, 7, 0x2a, 0x86, 0x48, 0xce, 0x3d, 2, 1, 6, 8, 0x2a, 0x86, 0x48, 0xce, 0x3d, 3, 1, 7, 3, 0x42, 0, 4];
function deviceKey(cose) {
  if (cose.length < 77 || !COSE.every(([at, part]) => part.every((v, i) => cose[at + i] === v))) throw new Error('bad_key');
  return b64(Uint8Array.from([...SPKI, ...cose.slice(10, 42), ...cose.slice(45, 77)]));
}
const importKey = (spki) => crypto.subtle.importKey('spki', bytes(spki), { name: 'ECDSA', namedCurve: 'P-256' }, false, ['verify']);

// Checks what the browser signed: the right step, page and site, a real user check, and a challenge used one time only.
async function checkAnswer(env, now, x, type) {
  const c = JSON.parse(new TextDecoder().decode(bytes(x.clientData))), auth = bytes(x.authData);
  if (c.type !== type || c.origin !== ORIGIN || c.crossOrigin === true) throw new Error('wrong_page');
  if (auth.length < 37 || b64(auth.slice(0, 32)) !== await hash(RP_ID)) throw new Error('wrong_site');
  if ((auth[32] & 5) !== 5) throw new Error('no_user_check');
  const used = await env.DB.prepare('DELETE FROM passkey_challenges WHERE challenge = ? AND expires > ? RETURNING challenge').bind(String(c.challenge), now).first();
  if (!used) throw new Error('old_challenge');
  return auth;
}
async function newSession(env, now) {
  const token = random();
  await env.DB.batch([
    env.DB.prepare('DELETE FROM passkey_sessions WHERE expires <= ?').bind(now),
    env.DB.prepare('INSERT INTO passkey_sessions (token_hash, expires) VALUES (?,?)').bind(await hash(token), now + SESSION_MS),
  ]);
  return { token, expires: now + SESSION_MS };
}

const STEPS = {
  async options(env, now) {
    const challenge = random();
    await env.DB.batch([
      env.DB.prepare('DELETE FROM passkey_challenges WHERE expires <= ?').bind(now),
      env.DB.prepare('INSERT INTO passkey_challenges (challenge, expires) VALUES (?,?)').bind(challenge, now + CHALLENGE_MS),
    ]);
    return { challenge, rpId: RP_ID };
  },
  async register(env, now, x) {
    const code = env.PASSKEY_SETUP_CODE;
    if (typeof code !== 'string' || code.length < 20) throw new Error('setup_closed');
    if (!same(await hash(String(x.code)), await hash(code))) throw new Error('wrong_code');
    const auth = await checkAnswer(env, now, x, 'webauthn.create'), id = bytes(x.id), n = (auth[53] << 8) | auth[54];
    // The new passkey must be the one in the signed data of the device.
    if (!(auth[32] & 64) || id.length !== n || b64(auth.slice(55, 55 + n)) !== b64(id)) throw new Error('bad_data');
    const key = deviceKey(auth.slice(55 + n));
    if (x.publicKey !== key) throw new Error('bad_key');
    await importKey(key);
    const codeHash = await hash('setup:' + code);
    if (await env.DB.prepare('SELECT 1 AS used FROM passkey_codes WHERE code_hash = ?').bind(codeHash).first()) throw new Error('code_used');
    const { n: count } = await env.DB.prepare('SELECT COUNT(*) AS n FROM passkeys').first();
    if (count >= MAX_PASSKEYS) throw new Error('too_many_passkeys');
    // Both or nothing. Two tries at the same moment: the second one breaks on the primary key of the code.
    await env.DB.batch([
      env.DB.prepare('INSERT INTO passkey_codes (code_hash, used) VALUES (?,?)').bind(codeHash, now),
      env.DB.prepare('INSERT INTO passkeys (id, public_key, created) VALUES (?,?,?)').bind(b64(id), key, now),
    ]);
    return newSession(env, now);
  },
  async login(env, now, x) {
    const auth = await checkAnswer(env, now, x, 'webauthn.get');
    const row = await env.DB.prepare('SELECT public_key FROM passkeys WHERE id = ?').bind(b64(bytes(x.id))).first();
    if (!row) throw new Error('unknown_passkey');
    const client = await sha(bytes(x.clientData)), signed = new Uint8Array(auth.length + client.length);
    signed.set(auth); signed.set(client, auth.length);
    if (!await crypto.subtle.verify({ name: 'ECDSA', hash: 'SHA-256' }, await importKey(row.public_key), rawSignature(bytes(x.signature)), signed)) throw new Error('bad_signature');
    return newSession(env, now);
  },
  async logout(env, now, x, token) {
    await env.DB.prepare('DELETE FROM passkey_sessions WHERE token_hash = ?').bind(await hash(token)).run();
    return {};
  },
};
const tokenOf = (request) => /^Bearer ([A-Za-z0-9_-]{43})$/.exec(request.headers.get('Authorization') || '')?.[1] || '';
const headers = (request) => ({
  'Content-Type': 'application/json', 'Cache-Control': 'no-store', Vary: 'Origin',
  ...(request.headers.get('Origin') === ORIGIN ? { 'Access-Control-Allow-Origin': ORIGIN, 'Access-Control-Allow-Methods': 'GET, POST, OPTIONS', 'Access-Control-Allow-Headers': 'Content-Type, Authorization, X-App-Secret' } : {}),
});
const reply = (request, status, body) => new Response(JSON.stringify(body), { status, headers: headers(request) });

// Returns a response, or null when the request may go on. Any fault keeps a private route closed.
export async function passkeyGate(request, env, now = Date.now()) {
  const path = new URL(request.url).pathname, step = /^\/passkey\/(\w+)$/.exec(path)?.[1], isPrivate = PRIVATE_ROUTES.includes(path);
  if (!step && !isPrivate) return null;
  // Our own page may send its login also while the lock is still off. The old answer does not allow that header.
  if (request.method === 'OPTIONS') return step || env.PASSKEY_LOCK === '1' || request.headers.get('Origin') === ORIGIN ? new Response(null, { status: 204, headers: headers(request) }) : null;
  if (isPrivate) {
    if (env.PASSKEY_LOCK !== '1') return null;
    try {
      const token = tokenOf(request);
      if (token && await env.DB.prepare('SELECT 1 AS ok FROM passkey_sessions WHERE token_hash = ? AND expires > ?').bind(await hash(token), now).first()) return null;
      return reply(request, 401, { ok: false, error: 'login_needed' });
    } catch { return reply(request, 503, { ok: false, error: 'login_unavailable' }); }
  }
  if (!Object.hasOwn(STEPS, step) || request.method !== 'POST') return reply(request, 404, { ok: false, error: 'not_found' });
  if (request.headers.get('Origin') !== ORIGIN) return reply(request, 403, { ok: false, error: 'wrong_page' });
  try {
    if (!env.CPX_RATE_LIMITER) return reply(request, 503, { ok: false, error: 'login_unavailable' });
    if (!(await env.CPX_RATE_LIMITER.limit({ key: 'passkey' })).success) return reply(request, 429, { ok: false, error: 'try_later' });
    const text = await request.text();
    if (text.length > MAX_BODY) throw new Error('bad_data');
    return reply(request, 200, { ok: true, ...await STEPS[step](env, now, text ? JSON.parse(text) : {}, tokenOf(request)) });
  } catch (e) {
    // Only our own short words go out, never a text of the database.
    return reply(request, 400, { ok: false, error: /^[a-z_]{5,20}$/.test(e?.message) ? e.message : 'refused' });
  }
}
