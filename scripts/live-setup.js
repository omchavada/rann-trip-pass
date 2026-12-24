// Saves the live site's two secrets in .env.live on this computer (never sent to GitHub).
const crypto = require('crypto');
const fs = require('fs');
const path = require('path');
const { ask } = require('../lib/prompt');
const FILE = path.join(__dirname, '..', '.env.live');

(async () => {
  if (fs.existsSync(FILE)) throw new Error('.env.live already exists. Its DATA_KEY opens your bookings, so it will not be replaced.');
  const url = (await ask('Paste the Neon connection string (hidden): ', true)).trim().replace(/^['"]|['"]$/g, '');
  if (!/^postgres(ql)?:\/\/[^:@/]+:[^@]+@[^/]+\/.+/.test(url) || /\s/.test(url)) throw new Error('That does not look like a full connection string. It starts with postgresql:// and includes the password.');
  const env = { DATABASE_URL: url, DATA_KEY: crypto.randomBytes(32).toString('hex') };
  const { openDb } = require('../lib/db');
  const db = openDb(env);
  await db.users(); // connects and creates the tables
  await db.close();
  fs.writeFileSync(FILE, `DATABASE_URL="${env.DATABASE_URL}"\nDATA_KEY="${env.DATA_KEY}"\n`, { mode: 0o600, flag: 'wx' });
  console.log('Connected. Saved DATABASE_URL and DATA_KEY in .env.live.\nNow save both in your password manager. Never paste them into a chat.');
})().catch(e => { console.error('Error: ' + e.message); process.exit(1); });
