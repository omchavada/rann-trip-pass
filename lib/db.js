// All app data goes through here. With DATABASE_URL it uses Postgres (the live
// site); without it, JSON files in data/ (your own computer).
const { createStore } = require('./store');
const AUDIT_KEEP = { LOGIN_FAIL: 500, VERIFY_SCAN: 500, other: 2000 };
const auditGroup = type => (AUDIT_KEEP[type] ? type : 'other'); // outsiders can trigger the first two; keep them from pushing out real history

function openDb(env = process.env) {
  const store = createStore(env.DATA_KEY);
  if (!env.DATABASE_URL) return fileDb(store, env);
  if (!store.encrypted) throw new Error('DATA_KEY is required with DATABASE_URL');
  return pgDb(store, env.DATABASE_URL);
}

// ---------- Postgres ----------
const SCHEMA = `
  CREATE TABLE IF NOT EXISTS records (
    kind text NOT NULL, id text NOT NULL, ref text, seq bigserial, data jsonb NOT NULL,
    PRIMARY KEY (kind, id));
  CREATE INDEX IF NOT EXISTS records_kind_seq ON records (kind, seq);
  CREATE INDEX IF NOT EXISTS records_kind_ref ON records (kind, ref);
  CREATE TABLE IF NOT EXISTS temp (
    key text PRIMARY KEY, value jsonb, hits int NOT NULL DEFAULT 0, expires timestamptz NOT NULL);`;

function pgDb(store, url) {
  const { Pool } = require('pg');
  const u = new URL(url);
  const local = ['localhost', '127.0.0.1'].includes(u.hostname);
  u.searchParams.delete('sslmode'); // set below: always encrypted, certificate always checked
  u.searchParams.delete('channel_binding');
  let pool = null, lastUsed = 0, ready = null;

  function getPool() {
    // A paused serverless function wakes up with dead connections, so start fresh after a gap.
    if (pool && Date.now() - lastUsed > 10000) { pool.end().catch(() => {}); pool = null; }
    lastUsed = Date.now();
    if (!pool) {
      pool = new Pool({ connectionString: u.toString(), ssl: local ? false : { rejectUnauthorized: true }, max: 3, idleTimeoutMillis: 5000, connectionTimeoutMillis: 15000, allowExitOnIdle: true });
      pool.on('error', e => console.error('Database connection dropped:', e.message));
    }
    return pool;
  }
  async function q(sql, params) {
    ready ||= getPool().query(`SELECT pg_advisory_xact_lock(724001); ${SCHEMA}`).catch(e => { ready = null; throw e; });
    await ready;
    return (await getPool().query(sql, params)).rows;
  }

  const label = (kind, id) => `${kind}:${id}`;
  const all = async kind => (await q('SELECT id, data FROM records WHERE kind = $1 ORDER BY seq', [kind])).map(r => store.open(r.data, label(kind, r.id)));
  const put = (kind, id, data, ref = null) => q(
    `INSERT INTO records (kind, id, ref, data) VALUES ($1, $2, $3, $4)
     ON CONFLICT (kind, id) DO UPDATE SET data = EXCLUDED.data, ref = EXCLUDED.ref`,
    [kind, id, ref, JSON.stringify(store.seal(data, label(kind, id)))]);
  const one = async (kind, col, v) => {
    const [r] = await q(`SELECT id, data FROM records WHERE kind = $1 AND ${col} = $2 LIMIT 1`, [kind, v]);
    return r ? store.open(r.data, label(kind, r.id)) : null;
  };

  return {
    passes: () => all('pass'),
    pass: id => one('pass', 'id', id),
    passByNo: no => one('pass', 'ref', no),
    savePass: p => put('pass', p.id, p, p.bookingNo),
    deletePass: id => q("DELETE FROM records WHERE kind = 'pass' AND id = $1", [id]),
    users: () => all('user'),
    saveUser: usr => put('user', usr.username.toLowerCase(), usr),
    async addUser(usr) { // false if the name is taken
      const id = usr.username.toLowerCase();
      const r = await q("INSERT INTO records (kind, id, data) VALUES ('user', $1, $2) ON CONFLICT DO NOTHING RETURNING id", [id, JSON.stringify(store.seal(usr, label('user', id)))]);
      return r.length > 0;
    },
    audit: async () => (await all('audit')).reverse(),
    async addAudit(e) {
      const g = auditGroup(e.type);
      await put('audit', e.id, e, g);
      if (Math.random() < 0.02) {
        await q("DELETE FROM records WHERE kind = 'audit' AND ref = $1 AND seq < (SELECT min(seq) FROM (SELECT seq FROM records WHERE kind = 'audit' AND ref = $1 ORDER BY seq DESC LIMIT $2) k)", [g, AUDIT_KEEP[g]]);
      }
    },
    getValue: async (name, fallback) => (await one('value', 'id', name)) ?? fallback,
    setValue: (name, data) => put('value', name, data),

    // short-lived data: sessions, captchas, attempt counters
    async setTemp(key, value, ms) {
      await q("INSERT INTO temp (key, value, expires) VALUES ($1, $2, now() + $3 * interval '1 ms') ON CONFLICT (key) DO UPDATE SET value = EXCLUDED.value, expires = EXCLUDED.expires", [key, JSON.stringify(value), ms]);
      if (Math.random() < 0.05) await q('DELETE FROM temp WHERE expires < now()');
    },
    getTemp: async key => (await q('SELECT value FROM temp WHERE key = $1 AND expires > now()', [key]))[0]?.value ?? null,
    takeTemp: async key => (await q('DELETE FROM temp WHERE key = $1 RETURNING value, expires > now() AS live', [key])).map(r => (r.live ? r.value : null))[0] ?? null,
    deleteTemp: key => q('DELETE FROM temp WHERE key = $1', [key]),
    async hit(key, ms) { // counts atomically, so parallel requests cannot slip past a limit
      const [r] = await q(`INSERT INTO temp AS t (key, hits, expires) VALUES ($1, 1, now() + $2 * interval '1 ms')
        ON CONFLICT (key) DO UPDATE SET hits = CASE WHEN t.expires < now() THEN 1 ELSE t.hits + 1 END,
          expires = CASE WHEN t.expires < now() THEN EXCLUDED.expires ELSE t.expires END RETURNING hits`, [key, ms]);
      return r.hits;
    },
    unhit: key => q('UPDATE temp SET hits = greatest(hits - 1, 0) WHERE key = $1', [key]),

    // backup and restore: rows stay encrypted
    async exportRows() {
      const rows = await q('SELECT kind, id, ref, data FROM records ORDER BY seq');
      for (const r of rows) store.open(r.data, label(r.kind, r.id)); // proves the key really opens this backup
      return rows;
    },
    async importRows(rows) {
      if ((await q('SELECT count(*)::int AS n FROM records'))[0].n) throw new Error('The database is not empty. Restore only into a new, empty database.');
      for (const r of rows) store.open(r.data, label(r.kind, r.id));
      const c = await getPool().connect();
      try {
        await c.query('BEGIN');
        for (const r of rows) await c.query('INSERT INTO records (kind, id, ref, data) VALUES ($1, $2, $3, $4)', [r.kind, r.id, r.ref, JSON.stringify(r.data)]);
        await c.query('COMMIT');
      } catch (e) { await c.query('ROLLBACK').catch(() => {}); throw e; } finally { c.release(); }
    },
    close: async () => { if (pool) await pool.end(); pool = null; },
  };
}

// ---------- JSON files (one process only) ----------
function fileDb(store, env) {
  const fs = require('fs');
  const path = require('path');
  const DIR = env.DATA_DIR || path.join(__dirname, '..', 'data');
  const file = n => path.join(DIR, n + '.json');
  fs.mkdirSync(DIR, { recursive: true, mode: 0o700 });
  const ENC = { encrypt: true };
  if (store.encrypted) { // encrypt files saved before DATA_KEY was set
    for (const n of ['passes', 'audit']) if (fs.existsSync(file(n))) store.write(file(n), store.read(file(n), []), ENC);
  }
  const passes = () => store.read(file('passes'), []);
  const users = () => {
    const a = store.read(file('auth'), null);
    if (!a) return [];
    if (Array.isArray(a.users)) return a.users;
    if (a.hash && a.salt) return [{ username: a.username || 'admin', name: 'Admin 1', role: 'admin', enabled: true, salt: a.salt, hash: a.hash }];
    return [];
  };
  const saveUsers = list => store.write(file('auth'), { users: list });
  const upsert = (list, item, same) => { const i = list.findIndex(same); if (i < 0) list.push(item); else list[i] = item; return list; };
  const sameUser = a => b => b.username.toLowerCase() === a.username.toLowerCase();

  const temp = new Map(); // key -> { value, hits, expires }
  setInterval(() => { for (const [k, v] of temp) if (v.expires < Date.now()) temp.delete(k); }, 60000).unref();
  const live = k => { const t = temp.get(k); return t && t.expires > Date.now() ? t : null; };

  return {
    passes: async () => passes(),
    pass: async id => passes().find(p => p.id === id) || null,
    passByNo: async no => passes().find(p => p.bookingNo === no) || null,
    savePass: async p => store.write(file('passes'), upsert(passes(), p, x => x.id === p.id), ENC),
    deletePass: async id => store.write(file('passes'), passes().filter(p => p.id !== id), ENC),
    users: async () => users(),
    saveUser: async u => saveUsers(upsert(users(), u, sameUser(u))),
    addUser: async u => { const list = users(); if (list.some(sameUser(u))) return false; saveUsers([...list, u]); return true; },
    audit: async () => store.read(file('audit'), []),
    async addAudit(e) {
      const seen = {};
      const list = [e, ...store.read(file('audit'), [])].filter(x => { const g = auditGroup(x.type); seen[g] = (seen[g] || 0) + 1; return seen[g] <= AUDIT_KEEP[g]; });
      store.write(file('audit'), list, ENC);
    },
    getValue: async (name, fallback) => store.read(file(name), fallback),
    setValue: async (name, data) => store.write(file(name), data),
    setTemp: async (k, value, ms) => { if (temp.size > 20000) temp.delete(temp.keys().next().value); temp.set(k, { value, hits: 0, expires: Date.now() + ms }); },
    getTemp: async k => live(k)?.value ?? null,
    takeTemp: async k => { const t = live(k); temp.delete(k); return t?.value ?? null; },
    deleteTemp: async k => { temp.delete(k); },
    async hit(k, ms) { const t = live(k); if (t) return ++t.hits; temp.set(k, { hits: 1, expires: Date.now() + ms }); return 1; },
    unhit: async k => { const t = live(k); if (t && t.hits) t.hits--; },
    close: async () => {},
  };
}

module.exports = { openDb };
