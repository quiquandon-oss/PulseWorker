// Two devices that save the purchase list at the same time, with the real Worker and a real (in-memory) database.
import { beforeEach, describe, expect, it } from 'vitest';
import worker from '../worker.js';

const { DatabaseSync } = process.getBuiltinModule('node:sqlite');
let db, env;
const row = (o) => ({ date: '2026-05-08', asset: 'LINK', type: 'buy', qty: 1, price: 9, ...o });
const get = async () => (await worker.fetch(new Request('https://w.example/txs-backup'), env)).json();
const post = async (body) => { const r = await worker.fetch(new Request('https://w.example/txs-backup', { method: 'POST', body: JSON.stringify(body) }), env); return { status: r.status, ...(await r.json()) }; };
beforeEach(() => {
  db = new DatabaseSync(':memory:'); db.exec('CREATE TABLE txs_backup (id INTEGER PRIMARY KEY AUTOINCREMENT, ts INTEGER NOT NULL, n_txs INTEGER NOT NULL, txs_json TEXT NOT NULL)');
  env = { DB: { prepare: (sql) => { const s = db.prepare(sql); let a = []; const me = { bind: (...v) => { a = v; return me; }, first: async () => s.get(...a) ?? null, run: async () => ({ meta: { changes: Number(s.run(...a).changes) } }) }; return me; } } };
});

describe('the version of the purchase list', () => {
  it('refuses the second of two saves that read the same list', async () => {
    await post({ txs: [row()], version: 0 }); const A = await get(), B = await get(); expect(A.version).toBe(B.version);
    const r = await Promise.all([post({ txs: [...B.txs, row({ asset: 'ETH' })], version: B.version }), post({ txs: [row({ qty: 5 })], version: A.version })]);
    expect(r.map((x) => x.status).sort()).toEqual([200, 409]); expect(r.find((x) => x.status === 409)).toEqual({ status: 409, ok: false, error: 'changed' });
    const now = await get(); expect(now.txs).toEqual([row(), row({ asset: 'ETH' })]); expect(now.version).toBeGreaterThan(A.version);
    expect((await post({ txs: [...now.txs, row({ qty: 5 })], version: now.version })).ok).toBe(true); expect((await get()).txs).toHaveLength(3);
  });
  it('lets only one first list in', async () => {
    expect(await get()).toEqual({ ok: true, found: false, version: 0 });
    const r = await Promise.all([post({ txs: [row()], version: 0 }), post({ txs: [row({ qty: 2 })], version: 0 })]);
    expect(r.map((x) => x.status).sort()).toEqual([200, 409]); expect(db.prepare('SELECT COUNT(*) AS n FROM txs_backup').get().n).toBe(1);
  });
  it('a refused save deletes nothing, and the last ten lists stay', async () => {
    for (let i = 1; i <= 12; i++) await post({ txs: [row({ qty: i })], version: (await get()).version });
    const ids = () => db.prepare('SELECT id FROM txs_backup ORDER BY id').all().map((x) => x.id); expect(ids()).toEqual([3, 4, 5, 6, 7, 8, 9, 10, 11, 12]);
    expect((await post({ txs: [], version: 11 })).status).toBe(409); expect(ids()).toHaveLength(10); expect((await get()).version).toBe(12);
  });
  it('refuses a version that is not a number', async () => {
    for (const version of ['0', null, -1, 1.5, true]) expect((await post({ txs: [row()], version })).status).toBe(400);
    expect((await get()).found).toBe(false);
  });
  it('the newest list is the last one saved, also when its time is earlier', async () => {
    db.exec("INSERT INTO txs_backup (ts,n_txs,txs_json) VALUES (1500,0,'[]'),(1497,0,'[]')"); expect((await get()).version).toBe(2);
  });
  it('no cache may keep a private answer, with or without the lock, also after a fault', async () => {
    const cache = async (path, o) => { const r = await worker.fetch(new Request('https://w.example' + path, o), env); return [r.status, r.headers.get('Cache-Control')]; };
    const all = async () => [await cache('/txs-backup'), await cache('/portfolio-history?hours=1'), await cache('/txs-backup', { method: 'POST', body: '{' }), await cache('/portfolio-log', { method: 'POST', body: '{' })];
    for (const a of await all()) expect(a[1]).toBe('no-store');
    await post({ txs: [row()], version: 0 }); expect(await cache('/txs-backup')).toEqual([200, 'no-store']);
    env.PASSKEY_LOCK = '1'; for (const a of await all()) { expect(a[0]).toBeGreaterThanOrEqual(401); expect(a[1]).toBe('no-store'); }
    env.PASSKEY_LOCK = undefined; env.DB = null; expect((await cache('/txs-backup'))[1]).toBe('no-store');
  });
  it('still takes a page from before this rule', async () => {
    expect(await post({ txs: [row()] })).toEqual({ status: 200, ok: true }); expect((await get()).txs).toEqual([row()]);
  });
});
