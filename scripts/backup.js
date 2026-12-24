//   npm run live:backup              save an encrypted copy in backups/
//   npm run live:restore -- FILE     load a copy into a new, empty database
const fs = require('fs');
const path = require('path');
const { openDb } = require('../lib/db');

(async () => {
  if (!process.env.DATABASE_URL) throw new Error('Use npm run live:backup');
  const db = openDb();
  const [mode, file] = process.argv.slice(2);
  if (mode === 'restore') {
    if (!file) throw new Error('Name the backup file: npm run live:restore -- backups/FILE.json');
    const { rows } = JSON.parse(fs.readFileSync(file, 'utf8'));
    await db.importRows(rows);
    console.log(`Restored ${rows.length} records.`);
  } else {
    const rows = await db.exportRows();
    const dir = path.join(__dirname, '..', 'backups');
    fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
    const out = path.join(dir, `rann-${new Date().toISOString().replace(/[:.]/g, '-')}.json`);
    fs.writeFileSync(out, JSON.stringify({ version: 1, rows }), { mode: 0o600 });
    console.log(`Saved ${rows.filter(r => r.kind === 'pass').length} bookings (${rows.length} records) in ${out}`);
  }
  await db.close();
})().catch(e => { console.error('Error: ' + e.message); process.exit(1); });
