// Encryption (AES-256-GCM) and JSON file helpers.
const crypto = require('crypto');
const fs = require('fs');

function parseKey(k) {
  if (!k) return null;
  if (/^[0-9a-f]{64}$/i.test(k)) return Buffer.from(k, 'hex');
  if (/^[A-Za-z0-9+/]{43}=$/.test(k)) return Buffer.from(k, 'base64');
  throw new Error('DATA_KEY must be 32 random bytes, as 64 hex characters or base64');
}

function createStore(keyText) {
  const key = parseKey(keyText);

  // `label` ties a value to its place, so encrypted rows cannot be swapped around.
  function seal(data, label = '') {
    const iv = crypto.randomBytes(12);
    const c = crypto.createCipheriv('aes-256-gcm', key, iv);
    c.setAAD(Buffer.from(label));
    const body = Buffer.concat([c.update(JSON.stringify(data), 'utf8'), c.final()]);
    return { enc: 'aes-256-gcm', iv: iv.toString('base64'), tag: c.getAuthTag().toString('base64'), data: body.toString('base64') };
  }
  function open(data, label = '') {
    if (!data || data.enc !== 'aes-256-gcm') return data;
    if (!key) throw new Error('Data is encrypted but DATA_KEY is not set');
    const d = crypto.createDecipheriv('aes-256-gcm', key, Buffer.from(data.iv, 'base64'), { authTagLength: 16 });
    d.setAAD(Buffer.from(label));
    d.setAuthTag(Buffer.from(data.tag, 'base64'));
    try {
      return JSON.parse(Buffer.concat([d.update(Buffer.from(data.data, 'base64')), d.final()]).toString('utf8'));
    } catch { throw new Error('Could not decrypt the data. DATA_KEY is wrong, or the data was changed.'); }
  }

  // Only a missing file yields the fallback. A damaged file or wrong key must
  // throw: treating it as empty would let the next save wipe the real data.
  function read(file, fallback) {
    let text;
    try { text = fs.readFileSync(file, 'utf8'); } catch (e) {
      if (e.code === 'ENOENT') return fallback;
      throw e;
    }
    return open(JSON.parse(text));
  }
  function write(file, data, { encrypt = false } = {}) {
    const out = encrypt && key ? seal(data) : data;
    const tmp = file + '.tmp';
    const fd = fs.openSync(tmp, 'w', 0o600);
    try { fs.writeFileSync(fd, JSON.stringify(out, null, 2)); fs.fsyncSync(fd); } finally { fs.closeSync(fd); }
    fs.chmodSync(tmp, 0o600);
    fs.renameSync(tmp, file);
  }

  return { read, write, seal, open, encrypted: Boolean(key) };
}

module.exports = { createStore };
