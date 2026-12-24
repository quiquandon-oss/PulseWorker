// Login with a GitHub identity: only the hourly CryptoPredict X run on main, only the raw sources, never without a signature.
import { describe, it, expect, vi, beforeAll, beforeEach, afterEach } from 'vitest';
import { AUDIENCE, ISSUER, checkGithubIdentity, forgetKeys } from '../cpx-github-identity.js';
import { handleCryptoPredictContextApi } from '../cpx-context-api.js';

const NOW = Date.UTC(2026, 11, 24, 14), S = NOW / 1000, MIN = 60000;
const RSA = { name: 'RSASSA-PKCS1-v1_5', hash: 'SHA-256', modulusLength: 2048, publicExponent: new Uint8Array([1, 0, 1]) };
const b64 = (x) => Buffer.from(typeof x === 'string' ? x : JSON.stringify(x)).toString('base64url');
const claims = { iss: ISSUER, aud: AUDIENCE, repository_id: '1502888283', repository_owner_id: '295302522', ref: 'refs/heads/main', ref_type: 'branch',
  workflow_ref: 'quiquandon-oss/CryptoPredictX/.github/workflows/collect.yml@refs/heads/main', event_name: 'schedule', iat: S, nbf: S - 300, exp: S + 300 };
let good, other, jwk;
beforeAll(async () => {
  good = await crypto.subtle.generateKey(RSA, true, ['sign', 'verify']); other = await crypto.subtle.generateKey(RSA, true, ['sign', 'verify']);
  jwk = { ...(await crypto.subtle.exportKey('jwk', good.publicKey)), kid: 'k1', use: 'sig' };
});
beforeEach(forgetKeys);
afterEach(() => vi.unstubAllGlobals());
const sign = async (over = {}, head = {}, pair = good) => {
  const text = b64({ alg: 'RS256', typ: 'JWT', kid: 'k1', ...head }) + '.' + b64({ ...claims, ...over });
  return text + '.' + Buffer.from(await crypto.subtle.sign(RSA.name, pair.privateKey, Buffer.from(text))).toString('base64url');
};
const github = (list = [jwk], status = 200) => vi.fn(async () => new Response(JSON.stringify({ keys: list }), { status }));
const check = async (token, fetchImpl = github(), now = NOW) => checkGithubIdentity(token, { now, fetchImpl });

describe('GitHub identity', () => {
  it('accepts the hourly run, also when it is started by hand', async () => {
    expect(await check(await sign())).toBe('ok');
    expect(await check(await sign({ event_name: 'workflow_dispatch' }))).toBe('ok');
  });
  it.each([
    ['issuer', { iss: 'https://evil.example' }], ['audience', { aud: 'https://github.com/quiquandon-oss' }], ['audience list', { aud: [AUDIENCE] }],
    ['repository', { repository_id: '1' }], ['repository as a number', { repository_id: 1502888283 }], ['owner', { repository_owner_id: '1' }],
    ['branch', { ref: 'refs/heads/claude/x' }], ['tag', { ref_type: 'tag' }], ['pull request', { event_name: 'pull_request' }],
    ['workflow', { workflow_ref: claims.workflow_ref.replace('collect', 'ci') }], ['workflow branch', { workflow_ref: claims.workflow_ref.replace('heads/main', 'heads/x') }],
    ['expired', { exp: S }], ['from the future', { iat: S + 120 }], ['not valid yet', { nbf: S + 120 }], ['too long', { exp: S + 7200 }],
    ['no end', { exp: undefined }], ['end as text', { exp: String(S + 300) }],
  ])('refuses a signed token with a wrong %s, before it reads any key', async (_n, over) => {
    const f = github(); expect(await check(await sign(over), f)).toBe('refused'); expect(f).not.toHaveBeenCalled();
  });
  it('refuses a wrong signature, a changed text and another method', async () => {
    expect(await check(await sign({}, {}, other))).toBe('refused');
    const [h, , s] = (await sign({ event_name: 'workflow_dispatch' })).split('.');
    expect(await check([h, b64(claims), s].join('.'))).toBe('refused');
    for (const alg of ['none', 'HS256', 'RS384', undefined]) expect(await check(await sign({}, { alg }))).toBe('refused');
    expect(await check(b64({ alg: 'RS256', kid: 'k1' }) + '.' + b64(claims) + '.')).toBe('refused');
    expect(await check(await sign({}, { kid: 'unknown' }))).toBe('refused');
    // The key inside the token itself is never used.
    const own = await crypto.subtle.exportKey('jwk', other.publicKey);
    expect(await check(await sign({}, { jwk: own, jku: 'https://evil.example/keys' }, other))).toBe('refused');
  });
  it('refuses text that is not a token', async () => {
    for (const t of ['', 'a', 'a.b', 'a.b.c', 'a.b.c.d', '..', `${b64('null')}.${b64('null')}.x`, 'x'.repeat(9000) + '.b.c']) expect(await check(t)).toBe('refused');
  });
  it('says unavailable, never ok, when the keys cannot be read', async () => {
    for (const f of [github([jwk], 500), github([]), vi.fn(async () => { throw new Error('down'); }), vi.fn(async () => new Response('no json'))]) {
      forgetKeys(); expect(await check(await sign(), f)).toBe('unavailable');
    }
  });
  it('reads the keys once an hour, and at most once a minute for an unknown key', async () => {
    const f = github(); for (let i = 0; i < 5; i++) expect(await check(await sign(), f)).toBe('ok');
    for (let i = 0; i < 5; i++) await check(await sign({}, { kid: 'x' }), f, NOW + 1000);
    expect(f).toHaveBeenCalledTimes(1);
    await check(await sign({}, { kid: 'x' }), f, NOW + 2 * MIN); expect(f).toHaveBeenCalledTimes(2);
    expect(f.mock.calls[0][0]).toBe('https://token.actions.githubusercontent.com/.well-known/jwks');
    const later = NOW + 70 * MIN, t = await sign({ iat: later / 1000, nbf: later / 1000, exp: later / 1000 + 300 });
    expect(await check(t, github([jwk], 500), later)).toBe('unavailable');         // old keys are not used for ever
  });
  it('finds a new key of GitHub', async () => {
    await check(await sign(), github([{ ...jwk, kid: 'old' }]));
    expect(await check(await sign(), github(), NOW + 2 * MIN)).toBe('ok');
  });
});

describe('routes', () => {
  const stored = 'test-token-with-at-least-thirty-two-characters';
  const env = (over = {}) => ({ CPX_READ_TOKEN_V1: stored, CPX_READ_TOKEN_V2: stored, CPX_RATE_LIMITER: { limit: async () => ({ success: true }) },
    DB: { prepare: () => { const o = { bind: () => o, all: async () => ({ results: [] }) }; return o; } }, ...over });
  const ask = (path, token, worker = 'pulseworker-v1', e = env(), method = 'GET') =>
    handleCryptoPredictContextApi(new Request('https://w.test' + path, { method, headers: { Authorization: 'Bearer ' + token } }), e, worker, NOW).then((r) => r.status);
  it('opens the raw sources, and nothing else', async () => {
    const f = github(); vi.stubGlobal('fetch', f); const t = await sign();
    expect(await ask('/v1/context/raw', t)).toBe(200);
    expect(await ask(`/v1/context/raw/foufi/history?from=${NOW - 1000}`, t)).toBe(200);
    for (const p of ['/v1/context/health', '/v1/context/sources', '/v1/context/rawx', '/v1/context/coingecko/global', '/v1/context/fred/series/DGS10/observations?observation_start=2026-12-01'])
      expect([p, await ask(p, t)]).toEqual([p, 401]);
    expect(await ask('/v1/context/raw', t, 'pulseworker-v2')).toBe(401);
    expect(await ask('/v1/context/raw', t, 'pulseworker-v1', env(), 'POST')).toBe(405);
    expect(f).toHaveBeenCalledTimes(1);
  });
  it('keeps the stored token working, and works without it later', async () => {
    vi.stubGlobal('fetch', github());
    expect(await ask('/v1/context/raw', stored)).toBe(200);
    expect(await ask('/v1/context/raw', 'wrong')).toBe(401);
    expect(await ask('/v1/context/raw', await sign(), 'pulseworker-v1', env({ CPX_READ_TOKEN_V1: undefined }))).toBe(200);
    expect(await ask('/v1/context/raw', 'wrong', 'pulseworker-v1', env({ CPX_READ_TOKEN_V1: undefined }))).toBe(503);
  });
  it('still needs the rate limit, and refuses a false identity', async () => {
    vi.stubGlobal('fetch', github());
    expect(await ask('/v1/context/raw', await sign(), 'pulseworker-v1', env({ CPX_RATE_LIMITER: undefined }))).toBe(503);
    expect(await ask('/v1/context/raw', await sign(), 'pulseworker-v1', env({ CPX_RATE_LIMITER: { limit: async () => ({ success: false }) } }))).toBe(429);
    expect(await ask('/v1/context/raw', await sign({}, {}, other))).toBe(401);
    forgetKeys(); vi.stubGlobal('fetch', github([jwk], 500));
    expect(await ask('/v1/context/raw', await sign())).toBe(503);
  });
});
