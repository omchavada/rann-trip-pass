// Create an admin, or reset the password of an existing account.
//   npm run create-admin   on this computer's local data
//   npm run live:admin     on the live site
const { openDb } = require('../lib/db');
const { hashPassword, MIN_PASSWORD } = require('../lib/passwords');
const { ask } = require('../lib/prompt');

(async () => {
  console.log(process.env.DATABASE_URL ? 'Working on the LIVE site.' : 'Working on local data on this computer.');
  const db = openDb();
  const username = (await ask('Username: ')).trim();
  if (!/^[a-zA-Z0-9_.-]{3,30}$/.test(username)) throw new Error('Username must be 3-30 letters, numbers, or _ . -');
  const pw = await ask(`Password (min ${MIN_PASSWORD}, hidden): `, true);
  if (pw.length < MIN_PASSWORD) throw new Error(`Password must be at least ${MIN_PASSWORD} characters`);
  if (pw !== await ask('Repeat password: ', true)) throw new Error('Passwords do not match');
  const user = (await db.users()).find(u => u.username.toLowerCase() === username.toLowerCase());
  if (user) await db.saveUser({ ...user, ...hashPassword(pw), enabled: true });
  else await db.addUser({ username, name: username, role: 'admin', enabled: true, ...hashPassword(pw) });
  console.log(user ? `Password reset for ${user.username} (${user.role}).` : `Admin ${username} created.`);
  await db.close();
})().catch(e => { console.error('Error: ' + e.message); process.exit(1); });
