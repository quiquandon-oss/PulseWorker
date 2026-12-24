// Passkey login with a real key pair and a real (in-memory) database.
import { beforeEach, describe, expect, it } from 'vitest';
import { readFileSync } from 'node:fs';
import { ORIGIN, PRIVATE_ROUTES, RP_ID, passkeyGate } from '../cpx-passkey.js';
import worker from '../worker.js';

const { DatabaseSync } = process.getBuiltinModule('node:sqlite');
const CODE = 'a-long-invented-setup-code', NOW = Date.parse('2026-12-24T18:00:00Z');
const b64 = (u) => Buffer.from(u).toString('base64url'), sha = async (u) => Buffer.from(await crypto.subtle.digest('SHA-256', u));
let db, env, pair, spki;
const d1 = (raw) => ({
  prepare: (sql) => { const s = raw.prepare(sql); let a = []; const me = { bind: (...v) => { a = v; return me; }, first: async () => s.get(...a) ?? null, all: async () => ({ results: s.all(...a) }), run: async () => s.run(...a) }; return me; },
  batch: async (list) => { for (const s of list) await s.run(); },
});
const call = (path, { body, token, origin = ORIGIN, method = 'POST', now = NOW } = {}) => passkeyGate(new Request('https://w.example' + path, { method, body: method === 'POST' ? JSON.stringify(body ?? {}) : undefined, headers: { ...(origin ? { Origin: origin } : {}), ...(token ? { Authorization: 'Bearer ' + token } : {}) } }), env, now);
const answer = async (r) => ({ status: r.status, ...(await r.json()) });
const der = (raw) => { const int = (n) => { let b = [...n]; while (b.length > 1 && b[0] === 0) b.shift(); if (b[0] & 128) b.unshift(0); return [2, b.length, ...b]; }; const x = [...int(raw.slice(0, 32)), ...int(raw.slice(32))]; return Uint8Array.from([48, x.length, ...x]); };
const ID = Buffer.from('invented-passkey-id');
const cose = async (k) => { const p = Buffer.from(await crypto.subtle.exportKey('raw', k.publicKey)); return Buffer.concat([Buffer.from([0xa5, 1, 2, 3, 0x26, 0x20, 1, 0x21, 0x58, 0x20]), p.subarray(1, 33), Buffer.from([0x22, 0x58, 0x20]), p.subarray(33)]); };
// What a phone sends. `o` changes one part, to test each check.
async function device(type, o = {}) {
  const challenge = o.challenge ?? (await answer(await call('/passkey/options', { now: o.asked ?? NOW }))).challenge;
  const clientData = Buffer.from(JSON.stringify({ type, challenge, origin: o.origin ?? ORIGIN, crossOrigin: o.cross ?? false }));
  const create = type === 'webauthn.create', extra = create ? Buffer.concat([Buffer.alloc(16), Buffer.from([0, ID.length]), ID, o.cose ?? await cose(o.inside ?? pair)]) : Buffer.alloc(0);
  const authData = Buffer.concat([await sha(Buffer.from(o.site ?? RP_ID)), Buffer.from([o.flags ?? (create ? 69 : 5), 0, 0, 0, 0]), extra]);
  const raw = new Uint8Array(await crypto.subtle.sign({ name: 'ECDSA', hash: 'SHA-256' }, (o.pair ?? pair).privateKey, Buffer.concat([authData, await sha(clientData)])));
  return { id: b64(o.id ?? ID), clientData: b64(clientData), authData: b64(authData), signature: b64(der(raw)), ...(create ? { publicKey: spki, code: o.code ?? CODE } : {}) };
}
const register = async (o) => answer(await call('/passkey/register', { body: await device('webauthn.create', o) }));
const login = async (o) => answer(await call('/passkey/login', { body: await device('webauthn.get', o) }));
const newPair = () => crypto.subtle.generateKey({ name: 'ECDSA', namedCurve: 'P-256' }, true, ['sign', 'verify']);

beforeEach(async () => {
  db = new DatabaseSync(':memory:'); db.exec(readFileSync(new URL('../db/migrations/0003_passkey.sql', import.meta.url), 'utf8'));
  pair = await newPair(); spki = b64(await crypto.subtle.exportKey('spki', pair.publicKey));
  env = { DB: d1(db), PASSKEY_LOCK: '1', PASSKEY_SETUP_CODE: CODE, CPX_RATE_LIMITER: { limit: async () => ({ success: true }) } };
});

describe('the lock', () => {
  it('closes each private route without a login, and opens it with one', async () => {
    const { token } = await register();
    for (const path of PRIVATE_ROUTES) for (const method of ['GET', 'POST']) {
      expect((await call(path, { method })).status).toBe(401);
      expect((await call(path, { method, token: 'x'.repeat(43) })).status).toBe(401);
      expect(await call(path, { method, token })).toBeNull();
    }
    expect((await call('/txs-backup', { method: 'GET', token, now: NOW + 31 * 86400000 })).status).toBe(401);
  });
  it('is off until the switch is on, and never touches another route', async () => {
    expect(await call('/fear-greed', { method: 'GET' })).toBeNull();
    env.PASSKEY_LOCK = '0'; expect(await call('/txs-backup', { method: 'GET' })).toBeNull();
  });
  it('stays closed when the database fails', async () => {
    env.DB = { prepare: () => { throw new Error('SECRET database text'); } };
    const r = await call('/txs-backup', { method: 'GET', token: 'x'.repeat(43) });
    expect(r.status).toBe(503); expect(await r.text()).not.toContain('SECRET');
    expect(await (await call('/passkey/options')).text()).not.toContain('SECRET');
  });
  it('works in the real Worker, for each writing of the address', async () => {
    db.exec("CREATE TABLE txs_backup (id INTEGER PRIMARY KEY, ts INTEGER, n_txs INTEGER, txs_json TEXT); INSERT INTO txs_backup VALUES (1,1,1,'[]')");
    const get = (p, h = {}) => worker.fetch(new Request('https://w.example' + p, { headers: h }), env);
    expect((await get('/txs-backup')).status).toBe(401); expect((await get('/x/../txs-backup?a=1')).status).toBe(401);
    for (const p of ['/txs-backup/', '/TXS-BACKUP', '//txs-backup', '/%74xs-backup']) expect(await (await get(p)).text()).not.toContain('"txs"');
    const now = Date.now(), t = 'y'.repeat(43); db.prepare('INSERT INTO passkey_sessions VALUES (?,?)').run(b64(await sha(Buffer.from(t))), now + 1e6);
    expect((await (await get('/txs-backup', { Authorization: 'Bearer ' + t })).json()).found).toBe(true);
  });
});

describe('adding a passkey', () => {
  it('needs the setup code of the owner', async () => {
    expect((await register({ code: 'wrong' })).error).toBe('wrong_code');
    env.PASSKEY_SETUP_CODE = undefined; expect((await register()).error).toBe('setup_closed');
    env.PASSKEY_SETUP_CODE = 'short'; expect((await register({ code: 'short' })).error).toBe('setup_closed');
    expect(db.prepare('SELECT COUNT(*) n FROM passkeys').get().n).toBe(0);
  });
  it('accepts only the key inside the signed data of the device', async () => {
    const good = await cose(pair), p384 = Buffer.from(good); p384[6] = 2;
    for (const o of [{ inside: await newPair() }, { cose: Buffer.alloc(0) }, { cose: good.subarray(0, 76) }, { cose: p384 }]) expect((await register(o)).error).toBe('bad_key');
    expect(db.prepare('SELECT COUNT(*) n FROM passkeys').get().n).toBe(0); expect((await register()).ok).toBe(true);
  });
  it('uses a setup code one time only, also for two tries at the same moment', async () => {
    const body = [await device('webauthn.create'), await device('webauthn.create', { id: ID })];
    const r = await Promise.all(body.map(async (b) => answer(await call('/passkey/register', { body: b }))));
    expect(r.filter((x) => x.ok)).toHaveLength(1); expect((await register()).error).toBe('code_used');
    expect(db.prepare('SELECT COUNT(*) n FROM passkeys').get().n).toBe(1); expect(JSON.stringify(db.prepare('SELECT * FROM passkey_codes').all())).not.toContain(CODE);
    env.PASSKEY_SETUP_CODE = 'another-invented-setup-code'; expect((await register({ code: CODE })).error).toBe('wrong_code');
    expect(db.prepare('SELECT COUNT(*) n FROM passkeys').get().n).toBe(1);
  });
  it('is closed without a rate limit', async () => {
    env.CPX_RATE_LIMITER = undefined; expect((await call('/passkey/options')).status).toBe(503); expect((await call('/passkey/login')).status).toBe(503);
    env.CPX_RATE_LIMITER = { limit: async () => ({ success: false }) }; expect((await call('/passkey/register')).status).toBe(429);
  });
  it('keeps no token and no private data in the database', async () => {
    const { token } = await register();
    expect(token).toHaveLength(43); expect(JSON.stringify(db.prepare('SELECT * FROM passkey_sessions').all())).not.toContain(token);
  });
});

describe('the login', () => {
  beforeEach(async () => { expect((await register()).ok).toBe(true); });
  it('works many times, with each form of the signature', async () => { for (let i = 0; i < 40; i++) expect((await login()).ok).toBe(true); });
  it('refuses each wrong part', async () => {
    const other = await newPair();
    for (const [o, error] of [[{ origin: 'https://evil.example' }, 'wrong_page'], [{ cross: true }, 'wrong_page'], [{ site: 'evil.example' }, 'wrong_site'], [{ flags: 1 }, 'no_user_check'],
      [{ challenge: 'invented' }, 'old_challenge'], [{ asked: NOW - 6 * 60000 }, 'old_challenge'], [{ id: Buffer.from('other') }, 'unknown_passkey'], [{ pair: other }, 'bad_signature']]) {
      const r = await login(o); expect([r.status, r.error, r.token]).toEqual([400, error, undefined]);
    }
  });
  it('accepts an answer one time only, and not for another step', async () => {
    const body = await device('webauthn.get');
    expect((await answer(await call('/passkey/register', { body: { ...body, code: CODE, publicKey: spki } }))).error).toBe('wrong_page');
    expect((await answer(await call('/passkey/login', { body }))).ok).toBe(true);
    expect((await answer(await call('/passkey/login', { body }))).error).toBe('old_challenge');
  });
  it('refuses other sites, and ends at logout', async () => {
    const { token } = await login();
    for (const origin of [null, 'https://evil.example']) { const r = await call('/passkey/options', { origin }); expect(r.status).toBe(403); expect(r.headers.get('Access-Control-Allow-Origin')).toBeNull(); }
    await call('/passkey/logout', { token }); expect((await call('/txs-backup', { method: 'GET', token })).status).toBe(401);
  });
});

describe('the question a browser asks first', () => {
  it('lets our page send its login, with the lock on or off, and no other page', async () => {
    for (const lock of ['1', undefined]) for (const path of [...PRIVATE_ROUTES, '/passkey/login']) {
      env.PASSKEY_LOCK = lock; const r = await call(path, { method: 'OPTIONS' });
      expect(r.status).toBe(204); expect(r.headers.get('Access-Control-Allow-Origin')).toBe(ORIGIN); expect(r.headers.get('Access-Control-Allow-Headers')).toMatch(/Authorization/);
      const other = await call(path, { method: 'OPTIONS', origin: 'https://other.example' }); expect(other?.headers.get('Access-Control-Allow-Origin') ?? null).toBeNull();
    }
  });
});
