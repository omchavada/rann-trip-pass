// Rann Explorer Tours – Trip Booking & Admin
process.env.TZ = 'Asia/Kolkata'; // "today" must mean India time, even on a UTC server
const express = require('express');
const QRCode = require('qrcode');
const crypto = require('crypto');
const path = require('path');
const { openDb } = require('./lib/db');
const { hashPassword, MIN_PASSWORD } = require('./lib/passwords');
const { clientIp, securityHeaders, sameOriginOnly, createCaptcha, renderCaptchaSvg } = require('./lib/security');
const settings = require('./settings.json');

const ON_NETLIFY = process.env.APP_HOST === 'netlify';
const ON_RENDER = Boolean(process.env.RENDER);
const PROD = ON_NETLIFY || process.env.NODE_ENV === 'production';
if (PROD && !process.env.DATA_KEY) throw new Error('DATA_KEY is required on a live server. See DEPLOY.md.');
if (ON_NETLIFY && !process.env.DATABASE_URL) throw new Error('DATABASE_URL is required on Netlify. See DEPLOY.md.');
if (ON_RENDER && !process.env.DATABASE_URL && !process.env.DATA_DIR) throw new Error('DATA_DIR must point to the persistent disk on Render.');

// ---------- storage ----------
const db = openDb();
const getPrefix = async () => (await db.getValue('extra_settings', {})).bookingPrefix || settings.bookingPrefix || 'RET';
const logAudit = (type, actor, target, details) => db.addAudit({
  id: crypto.randomUUID(), at: new Date().toISOString(), type,
  actor: actor || 'system', target: String(target || '').slice(0, 80), details: String(details || '').slice(0, 200),
});

// Send errors from async handlers to the error handler at the bottom.
function wrap(fn) { return (req, res, next) => Promise.resolve(fn(req, res, next)).catch(next); }

// ---------- auth ----------
const DUMMY = hashPassword(crypto.randomBytes(16).toString('hex'));
async function checkCredentials(username, pw) {
  const users = await db.users();
  const u = String(username || '').trim().toLowerCase();
  const user = users.find(x => String(x.username || '').toLowerCase() === u);
  const cred = user || DUMMY; // hash anyway, so response time does not reveal which usernames exist
  const h = crypto.scryptSync(String(pw || ''), cred.salt, 64);
  const match = crypto.timingSafeEqual(h, Buffer.from(cred.hash, 'hex'));
  if (!user || !match || user.enabled === false) return null;
  return { username: user.username, salt: user.salt, name: user.name || user.username, role: user.role === 'admin' ? 'admin' : 'user' };
}
const SESSION_MS = 8 * 60 * 60 * 1000;
const sessionKey = token => 'session:' + crypto.createHash('sha256').update(token).digest('hex'); // a leaked database cannot be used to sign in
function getCookie(req, name) {
  const m = (req.headers.cookie || '').split(';').map(s => s.trim()).find(s => s.startsWith(name + '='));
  try { return m ? decodeURIComponent(m.slice(name.length + 1)) : null; } catch { return null; }
}
async function getSession(req) {
  const t = getCookie(req, 'sid');
  const s = t && await db.getTemp(sessionKey(t));
  if (!s) return null;
  const live = (await db.users()).find(u => u.username === s.username && u.enabled !== false && u.salt === s.salt); // a new password changes the salt, ending old sessions
  if (!live) { await db.deleteTemp(sessionKey(t)); return null; }
  return { username: live.username, name: live.name || live.username, role: live.role === 'admin' ? 'admin' : 'user' };
}
const requireAuth = wrap(async (req, res, next) => {
  const u = await getSession(req);
  if (u) { req.user = u; return next(); }
  if (req.path.startsWith('/api/')) return res.status(401).json({ error: 'Login required' });
  res.redirect('/login');
});
function requireAdmin(req, res, next) {
  if (req.user && req.user.role === 'admin') return next();
  if (req.path.startsWith('/api/')) return res.status(403).json({ error: 'Admin access required' });
  const active = SIDEBAR_ITEMS.find(i => i.href === req.path)?.key || 'unauthorized';
  const body = `<div class="unauth-panel">
    <h2>Unauthorized</h2>
    <p class="unauth-msg">Oops !! You are not authorized to do this action.</p>
  </div>
  <div class="portlet plain" style="min-height:240px"></div>`;
  res.status(403).send(appLayout(req, active, 'Unauthorized', 'Unauthorized', body));
}
const LOGIN_WINDOW = 15 * 60 * 1000;
const CAPTCHA_MS = 10 * 60 * 1000;
const limitByIp = (name, max, ms) => wrap(async (req, res, next) => {
  if (await db.hit(`${name}:${clientIp(req)}`, ms) > max) return res.status(429).set('Retry-After', String(Math.ceil(ms / 1000))).send('Too many requests. Please try again later.');
  next();
});

// ---------- helpers ----------
const esc = s => String(s ?? '').replace(/[&<>"']/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
const money = n => settings.currency + Number(n).toFixed(2);
const chargeLabel = settings.chargeLabels?.entry || 'Agency charge';
const serviceLabel = settings.chargeLabels?.service || 'Service charge';
const hasPhone = Boolean(settings.phone) && !/0{5}\s*0{5}/.test(settings.phone);
const jsonForScript = v => JSON.stringify(v).replace(/</g, '\\u003c');
const ALPHA = 'ABCDEFGHJKLMNPQRSTUVWXYZ23456789';

function newBookingNo(existing, prefix) {
  let no;
  do {
    let r = '';
        for (let i = 0; i < 8; i++) r += ALPHA[crypto.randomInt(ALPHA.length)];
    no = `${prefix}-${r}`;
  } while (existing.some(p => p.bookingNo === no));
  return no;
}
function dayCount(from, to) {
  const ms = new Date(to + 'T00:00:00') - new Date(from + 'T00:00:00');
  return Math.round(ms / 86400000) + 1;
}
function computeFees(counts, days) {
  const lines = Object.entries(settings.fees).map(([key, f]) => {
    const qty = counts[key] || 0;
    const perDay = qty * (f.entry + f.service);
    return { key, label: f.label, qty, entry: f.entry, service: f.service, perDay };
  });
  const perDay = lines.reduce((s, l) => s + l.perDay, 0);
  return { lines, perDay, days, total: perDay * days };
}
const fmtDate = iso => new Date(iso + (iso.length === 10 ? 'T00:00:00' : '')).toLocaleDateString('en-IN', { day: '2-digit', month: 'short', year: 'numeric' });
const localDay = iso => { const d = new Date(iso); return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`; };
const maskId = id => { const s = String(id || '').replace(/\s/g, ''); return s.length <= 4 ? s : '•••• ' + s.slice(-4); };

// ---------- app ----------
const app = express();
app.disable('x-powered-by');
app.set('trust proxy', ON_NETLIFY || (ON_RENDER ? 1 : 'loopback')); // believe X-Forwarded-* only from the proxy in front of the app (the Netlify function cleans them first)
app.get('/healthz', (req, res) => res.send('ok'));
app.use(securityHeaders);
app.use(sameOriginOnly);
app.use(express.urlencoded({ extended: false, limit: '20kb' }));
app.use(express.json({ limit: '20kb' }));
if (!ON_NETLIFY) app.use('/static', express.static(path.join(__dirname, 'public')));

const page = (title, body, extraHead = '') => `<!DOCTYPE html><html lang="en"><head><meta charset="utf-8">
<meta name="viewport" content="width=device-width,initial-scale=1"><title>${esc(title)} · ${esc(settings.agencyName)}</title>
<link rel="icon" href="/static/logo.svg"><link rel="stylesheet" href="/static/style.css">${extraHead}</head><body>${body}</body></html>`;

const loginPage = (title, cardInner, extraScript = '') => `<!DOCTYPE html><html lang="en"><head><meta charset="utf-8">
<meta name="viewport" content="width=device-width,initial-scale=1"><title>${esc(title)} · ${esc(settings.agencyName)}</title>
<link rel="icon" href="/static/logo.svg"><link rel="stylesheet" href="/static/style.css"></head>
<body class="login-body"><h1 class="login-brand">${esc(settings.agencyName)}</h1><main class="login-card">${cardInner}</main><footer class="login-footer">${new Date().getFullYear()} &copy; ${esc(settings.agencyName)}</footer>${extraScript}</body></html>`;

const REFRESH_ICON = `<svg width="20" height="20" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M21 12a9 9 0 0 0-15.5-6.36L3 8"/><path d="M3 3v5h5"/><path d="M3 12a9 9 0 0 0 15.5 6.36L21 16"/><path d="M16 16h5v5"/></svg>`;

const SIDEBAR_ITEMS = [
  { key: 'issue', label: 'New Booking', href: '/issue', icon: 'form' },
  { key: 'collection', label: 'My Collection', href: '/admin', icon: 'grid' },
  { key: 'collection-report', label: 'Collection Report', href: '/collection-report', icon: 'doc', adminOnly: true },
  { key: 'visitor-summary', label: 'Visitor Summary', href: '/visitor-summary', icon: 'users', adminOnly: true },
  { key: 'visitor-list', label: 'Visitor List', href: '/visitor-list', icon: 'users', adminOnly: true },
  { key: 'summary', label: 'Summary', href: '/summary', icon: 'users', title: 'Admin access required', adminOnly: true },
  { key: 'pending-payment', label: 'Pending Payment', href: '/pending-payment', icon: 'doc', adminOnly: true },
  { key: 'define-holidays', label: 'Define Holidays', href: '/define-holidays', icon: 'calendar', adminOnly: true },
  { key: 'user-manage', label: 'User Manage', href: '/users', icon: 'users', adminOnly: true },
  { key: 'booking-settings', label: 'Booking Number Settings', href: '/booking-settings', icon: 'hash', adminOnly: true },
  { key: 'allow-ip', label: 'Allow IP Address', href: '/allow-ip', icon: 'globe', adminOnly: true },
  { key: 'scanned-bookings', label: 'Scanned Bookings', href: '/scanned-bookings', icon: 'scan', adminOnly: true },
  { key: 'remove-booking', label: 'Remove Booking', href: '/remove-booking', icon: 'scan', adminOnly: true },
  { key: 'deleted-bookings', label: 'Deleted Bookings', href: '/deleted-bookings', icon: 'scan', adminOnly: true },
  { key: 'login-history', label: 'Login History', href: '/login-history', icon: 'grid', adminOnly: true },
  { key: 'action-history', label: 'Action History', href: '/action-history', icon: 'grid', adminOnly: true },
];

function sidebarIcon(name) {
  const icons = {
    form: '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8"><rect x="3" y="4" width="18" height="16" rx="1"/><path d="M7 8h10M7 12h10M7 16h6"/></svg>',
    grid: '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8"><rect x="3" y="3" width="7" height="7"/><rect x="14" y="3" width="7" height="7"/><rect x="3" y="14" width="7" height="7"/><rect x="14" y="14" width="7" height="7"/></svg>',
    doc: '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8"><path d="M14 2H6a2 2 0 0 0-2 2v16a2 2 0 0 0 2 2h12a2 2 0 0 0 2-2V8z"/><polyline points="14 2 14 8 20 8"/></svg>',
    users: '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8"><circle cx="12" cy="8" r="4"/><path d="M4 20c0-4 3.6-6 8-6s8 2 8 6"/></svg>',
    calendar: '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8"><rect x="3" y="4" width="18" height="17" rx="1"/><path d="M8 2v4M16 2v4M3 10h18"/></svg>',
    hash: '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2"><line x1="4" y1="9" x2="20" y2="9"/><line x1="4" y1="15" x2="20" y2="15"/><line x1="10" y1="3" x2="8" y2="21"/><line x1="16" y1="3" x2="14" y2="21"/></svg>',
    globe: '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8"><circle cx="12" cy="12" r="9"/><path d="M3.6 9h16.8M3.6 15h16.8M12 3a14 14 0 0 1 0 18M12 3a14 14 0 0 0 0 18"/></svg>',
    scan: '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8"><rect x="4" y="4" width="16" height="16" rx="1"/><path d="M9 9h6v6H9z"/></svg>',
  };
  return icons[name] || icons.grid;
}

const appLayout = (req, activeKey, breadcrumbLabel, title, bodyHtml, extraScript = '') => {
  const user = req.user || { username: '', role: 'user' };
  const roleLabel = user.role === 'admin' ? 'Admin' : 'User';
  return `<!DOCTYPE html><html lang="en"><head><meta charset="utf-8">
<meta name="viewport" content="width=device-width,initial-scale=1"><title>${esc(title)} · ${esc(settings.agencyName)}</title>
<link rel="icon" href="/static/logo.svg"><link rel="stylesheet" href="/static/style.css"></head>
<body class="app-body">
  <header class="app-topbar">
    <div class="app-topbar-left">
      <a class="app-brand" href="/issue">${esc(settings.agencyName)}</a>
      <button type="button" id="sidebarToggle" class="sidebar-toggle" aria-label="Toggle sidebar">
        <svg width="18" height="18" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2"><line x1="3" y1="6" x2="21" y2="6"/><line x1="3" y1="12" x2="21" y2="12"/><line x1="3" y1="18" x2="21" y2="18"/></svg>
      </button>
    </div>
    <div class="app-topbar-right">
      <span class="app-user-badge">${esc(user.username)} (${esc(roleLabel)})</span>
      <form method="post" action="/logout" class="inline"><button class="app-logout" type="submit">Log out</button></form>
    </div>
  </header>
  <div id="appShell" class="app-shell">
    <aside class="app-sidebar">
      <ul class="sidebar-menu">
        ${SIDEBAR_ITEMS.map(item => `<li class="${item.key === activeKey ? 'active' : ''}"><a href="${item.href}"${item.title && user.role !== 'admin' ? ` title="${esc(item.title)}"` : ''}>${sidebarIcon(item.icon)}<span>${esc(item.label)}</span></a></li>`).join('')}
      </ul>
    </aside>
    <main class="app-content">
      <div class="breadcrumb-bar"><a href="/issue">Home</a><span class="breadcrumb-dot">&bull;</span><span>${esc(breadcrumbLabel)}</span></div>
      ${bodyHtml}
    </main>
  </div>
  <script src="/static/app.js"></script>${extraScript}
</body></html>`;
};

app.get('/', wrap(async (req, res) => res.redirect(await getSession(req) ? '/issue' : '/login')));

const captchaLimit = limitByIp('captcha-ip', 120, 5 * 60 * 1000);
app.get('/api/captcha', captchaLimit, wrap(async (req, res) => {
  const { id, code } = createCaptcha();
  await db.setTemp('captcha:' + id, code, CAPTCHA_MS);
  res.json({ id, url: '/captcha/' + id });
}));

app.get('/captcha/:id', wrap(async (req, res) => {
  const code = await db.getTemp('captcha:' + req.params.id);
  if (!code) return res.status(404).end();
  res.setHeader('Content-Type', 'image/svg+xml; charset=utf-8');
  res.send(renderCaptchaSvg(code));
}));

// There is no web setup page: the first admin is made on the server with `npm run create-admin`.
app.get('/login', captchaLimit, wrap(async (req, res) => {
  if (!(await db.users()).length) return res.status(503).send(loginPage('Sign In', '<h2 class="login-title">Not ready</h2><p>No accounts exist yet. Run <code>npm run create-admin</code> on the server.</p>'));
  const { id, code } = createCaptcha();
  await db.setTemp('captcha:' + id, code, CAPTCHA_MS);
  const errMap = {
    lock: 'Too many attempts. Try again in 15 minutes.',
    captcha: 'Invalid verification code.',
    '1': 'Invalid username or password.',
  };
  const err = req.query.e ? `<div class="login-alert">${esc(errMap[String(req.query.e)] || 'Invalid login.')}</div>` : '';
  res.send(loginPage('Sign In', `<h2 class="login-title">Sign In</h2>${err}
  <form method="post" action="/login" autocomplete="off">
    <input type="hidden" name="captchaId" id="captchaId" value="${esc(id)}">
    <div class="login-field"><input class="login-input" type="text" name="username" placeholder="Username" required autofocus></div>
    <div class="login-field"><input class="login-input" type="password" name="pw" placeholder="Password" required></div>
    <div class="login-field"><input class="login-input" type="text" name="captcha" placeholder="Verification Code" required></div>
    <p class="captcha-label">Enter the code given below</p>
    <div class="captcha-row">
      <img id="captchaImg" class="captcha-img" src="/captcha/${esc(id)}" alt="Verification code" title="Click to refresh">
      <button type="button" id="refreshCaptcha" class="captcha-refresh" title="Refresh verification code" aria-label="Refresh verification code">${REFRESH_ICON}</button>
    </div>
    <div class="login-actions"><button class="login-btn" type="submit">LOGIN</button></div>
  </form>`, '<script src="/static/login.js"></script>'));
}));
app.post('/login', wrap(async (req, res) => {
  const ip = clientIp(req);
  const name = String(req.body.username || '').trim().toLowerCase().slice(0, 60);
  // Count first, then check: parallel guesses cannot slip past the limits.
  const kIp = 'login-ip:' + ip, kIpUser = `login-ipuser:${ip}|${name}`, kUser = 'login-user:' + name;
  if (await db.hit(kIp, LOGIN_WINDOW) > 20) return res.redirect('/login?e=lock');
  const code = await db.takeTemp('captcha:' + String(req.body.captchaId || '')); // single use
  if (!code || String(req.body.captcha || '').trim().toUpperCase() !== code) {
    await logAudit('LOGIN_FAIL', name || 'unknown', ip, 'Invalid captcha');
    return res.redirect('/login?e=captcha');
  }
  if (await db.hit(kIpUser, LOGIN_WINDOW) > 5) return res.redirect('/login?e=lock');
  if (await db.hit(kUser, 60 * 60 * 1000) > 100) return res.redirect('/login?e=lock'); // guessing spread across many IPs
  const user = await checkCredentials(req.body.username, req.body.pw);
  if (!user) {
    await logAudit('LOGIN_FAIL', name || 'unknown', ip, 'Invalid credentials or disabled');
    return res.redirect('/login?e=1');
  }
  await db.deleteTemp(kIpUser);
  await db.unhit(kIp);
  await db.unhit(kUser);
  const token = crypto.randomBytes(32).toString('hex');
  await db.setTemp(sessionKey(token), { username: user.username, salt: user.salt }, SESSION_MS);
  await logAudit('LOGIN_OK', user.username, ip, `Logged in as ${user.role}`);
  res.setHeader('Set-Cookie', `sid=${token}; HttpOnly; SameSite=Strict; Path=/; Max-Age=${SESSION_MS / 1000}${PROD || req.secure ? '; Secure' : ''}`);
  res.redirect('/issue');
}));
app.post('/logout', wrap(async (req, res) => {
  const t = getCookie(req, 'sid');
  const s = t && await db.takeTemp(sessionKey(t));
  if (s) await logAudit('LOGOUT', s.username, clientIp(req), 'Logged out');
  res.setHeader('Set-Cookie', 'sid=; HttpOnly; SameSite=Strict; Path=/; Max-Age=0');
  res.redirect('/login');
}));

// new booking form
app.get('/issue', requireAuth, wrap(async (req, res) => {
  const today = localDay(new Date().toISOString());
  const ratesJson = jsonForScript(settings.fees);
  const body = `<div class="portlet">
    <div class="portlet-head">
      <svg width="15" height="15" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2"><rect x="3" y="4" width="18" height="16" rx="1"/><path d="M7 8h10M7 12h10M7 16h6"/></svg>
      <span>New Booking</span>
    </div>
    <div class="portlet-body">
      <form id="issueForm" autocomplete="off">
        <h3 class="form-section">Travelling Detail</h3>
        <div class="form-group-h">
          <div class="form-label-h">Type of Tourist</div>
          <div class="form-control-col m-radio-row">
            <label class="m-radio"><input type="radio" name="touristType" value="Indian" checked> Indian</label>
            <label class="m-radio"><input type="radio" name="touristType" value="Foreigner"> Foreigner</label>
          </div>
        </div>
        <div class="form-group-h">
          <label class="form-label-h" for="fromDate">From Date <span class="req">*</span></label>
          <div class="form-control-col"><input id="fromDate" class="m-input" type="date" name="from" value="${today}" required></div>
        </div>
        <div class="form-group-h">
          <label class="form-label-h" for="toDate">To Date <span class="req">*</span></label>
          <div class="form-control-col"><input id="toDate" class="m-input" type="date" name="to" value="${today}" required></div>
        </div>
        <div class="form-group-h">
          <label class="form-label-h" for="duration">Duration of stay</label>
          <div class="form-control-col">
            <input id="duration" class="m-input" type="text" name="duration" value="1" readonly>
            <small class="helper-note">(In Days)</small>
          </div>
        </div>

        <h3 class="form-section">Main Traveller Detail</h3>
        <div class="form-group-h">
          <label class="form-label-h" for="travellerName">Name of Main Traveller <span class="req">*</span></label>
          <div class="form-control-col"><input id="travellerName" class="m-input" name="name" required maxlength="80"></div>
        </div>
        <div class="form-group-h">
          <div class="form-label-h">Gender <span class="req">*</span></div>
          <div class="form-control-col m-radio-row">
            <label class="m-radio"><input type="radio" name="gender" value="Male" checked> Male</label>
            <label class="m-radio"><input type="radio" name="gender" value="Female"> Female</label>
            <label class="m-radio"><input type="radio" name="gender" value="Other"> Other</label>
          </div>
        </div>
        <div class="form-group-h">
          <label class="form-label-h" for="travellerAge">Age <span class="req">*</span></label>
          <div class="form-control-col">
            <input id="travellerAge" class="m-input" type="number" name="age" min="0" max="120" required>
            <small class="helper-note">(In Yrs.)</small>
          </div>
        </div>
        <div class="form-group-h">
          <label class="form-label-h" for="travellerMobile">Mobile <span class="req">*</span></label>
          <div class="form-control-col"><input id="travellerMobile" class="m-input" name="mobile" required maxlength="15"></div>
        </div>
        <div class="form-group-h">
          <label class="form-label-h" for="travellerEmail">Email</label>
          <div class="form-control-col"><input id="travellerEmail" class="m-input" type="email" name="email" maxlength="100"></div>
        </div>

        <h3 class="form-section">Travellers Detail</h3>
        <div class="form-group-h">
          <label class="form-label-h" for="totalAdults">Total Adults <span class="req">*</span></label>
          <div class="form-control-col">
            <input id="totalAdults" class="m-input" type="number" name="adult" min="0" max="500" value="1" required>
            <small class="helper-note">(Age above 12 Yrs.)</small>
          </div>
        </div>
        <div class="form-group-h">
          <label class="form-label-h" for="totalChild">Total Child <span class="req">*</span></label>
          <div class="form-control-col">
            <input id="totalChild" class="m-input" type="number" name="child" min="0" max="500" value="0" required>
            <small class="helper-note">(Age 6 to 12 Yrs.)</small>
          </div>
        </div>
        <div class="form-group-h">
          <label class="form-label-h" for="totalTravellers">Total Travellers</label>
          <div class="form-control-col"><input id="totalTravellers" class="m-input" type="text" name="totalTravellers" value="1" readonly></div>
        </div>

        <h3 class="form-section">ID Proof Detail</h3>
        <div class="form-group-h">
          <label class="form-label-h" for="idType">Type of ID Proof <span class="req">*</span></label>
          <div class="form-control-col">
            <select id="idType" class="m-select" name="idType" required>
              <option value="">Select ID Proof</option>
              <option value="Aadhaar">Aadhaar Card</option>
              <option value="Passport">Passport</option>
              <option value="Driving licence">Driving Licence</option>
              <option value="Voter ID">Voter ID</option>
              <option value="PAN Card">PAN Card</option>
              <option value="Other">Other</option>
            </select>
          </div>
        </div>
        <div class="form-group-h">
          <label class="form-label-h" for="idNumber">ID Number <span class="req">*</span></label>
          <div class="form-control-col"><input id="idNumber" class="m-input" name="idNumber" required maxlength="30"></div>
        </div>
        <div class="form-group-h">
          <label class="form-label-h" for="idProofFile">Upload</label>
          <div class="form-control-col">
            <input id="idProofFile" type="file" name="idProofFile" accept=".pdf,.gif,.jpeg,.png,.jpg">
            <small class="helper-note">(Upload only pdf, gif, jpeg, png, jpg. Maximum file size 2 MB)</small>
          </div>
        </div>

        <h3 class="form-section">Vehicle Detail</h3>
        <div class="form-group-h">
          <label class="form-label-h" for="vehicleType">Type of Vehicle <span class="req">*</span></label>
          <div class="form-control-col">
            <select id="vehicleType" class="m-select" name="vehicleType" required>
              <option value="">Select Vehicle Type</option>
              <option value="None">None / On Foot</option>
              <option value="Two Wheeler">Two Wheeler</option>
              <option value="Four Wheeler">Four Wheeler</option>
              <option value="Bus / Tempo Traveller">Bus / Tempo Traveller</option>
              <option value="Other">Other</option>
            </select>
          </div>
        </div>
        <div class="form-group-h">
          <label class="form-label-h" for="vehicleNo">Vehicle No</label>
          <div class="form-control-col">
            <input id="vehicleNo" class="m-input" name="vehicle" placeholder="Enter vehicle number" maxlength="15">
            <div id="extraVehicles" class="extra-vehicles"></div>
          </div>
        </div>

        <h3 class="form-section">Payment Detail</h3>
        <div class="add-vehicle-bar">
          <button type="button" id="addVehicleBtn" class="add-vehicle-link">+ Add Another Vehicle</button>
        </div>
        <div class="payment-split">
          <div class="payment-left">
            <div class="form-group-h">
              <label class="form-label-h" for="totalAmount">Total Amount</label>
              <div class="form-control-col"><input id="totalAmount" class="m-input" name="totalAmount" value="140.00" readonly></div>
            </div>
            <div class="form-group-h">
              <label class="form-label-h" for="paymentMode">Payment Mode <span class="req">*</span></label>
              <div class="form-control-col">
                <select id="paymentMode" class="m-select" name="paymentMode" required>
                  <option value="Cash">Cash</option>
                  <option value="Card">Card</option>
                  <option value="UPI">UPI</option>
                  <option value="Online">Online</option>
                </select>
              </div>
            </div>
            <div class="form-group-h">
              <label class="form-label-h" for="cardLast4">Card No.</label>
              <div class="form-control-col">
                <input id="cardLast4" class="m-input" name="cardLast4" placeholder="Not required" maxlength="4" disabled>
                <small class="helper-note">(Last 4 Digit)</small>
              </div>
            </div>
            <div class="form-group-h">
              <label class="form-label-h" for="amountCollected">Amount Collected</label>
              <div class="form-control-col"><input id="amountCollected" class="m-input" type="number" step="0.01" min="0" name="amountCollected" placeholder="Enter amount received"></div>
            </div>
            <div class="form-group-h">
              <label class="form-label-h" for="returnAmount">Return Amount</label>
              <div class="form-control-col"><input id="returnAmount" class="m-input" name="returnAmount" value="0.00" readonly></div>
            </div>
          </div>

          <div class="payment-right">
            <table class="fee-summary-table">
              <thead><tr><th></th><th>Count</th><th>${esc(chargeLabel)}</th><th>${esc(serviceLabel)}</th><th>Total</th></tr></thead>
              <tbody>
                <tr><td>Adults</td><td id="sum-count-adult">1</td><td>${settings.fees.adult.entry.toFixed(2)}</td><td>${settings.fees.adult.service.toFixed(2)}</td><td id="sum-total-adult">${(settings.fees.adult.entry + settings.fees.adult.service).toFixed(2)}</td></tr>
                <tr><td>Child</td><td id="sum-count-child">0</td><td>${settings.fees.child.entry.toFixed(2)}</td><td>${settings.fees.child.service.toFixed(2)}</td><td id="sum-total-child">0.00</td></tr>
                <tr><td>Two Wheeler</td><td id="sum-count-twoWheeler">0</td><td>${settings.fees.twoWheeler.entry.toFixed(2)}</td><td>${settings.fees.twoWheeler.service.toFixed(2)}</td><td id="sum-total-twoWheeler">0.00</td></tr>
                <tr><td>Four Wheeler</td><td id="sum-count-fourWheeler">0</td><td>${settings.fees.fourWheeler.entry.toFixed(2)}</td><td>${settings.fees.fourWheeler.service.toFixed(2)}</td><td id="sum-total-fourWheeler">0.00</td></tr>
                <tr class="fee-total-row"><td>Total</td><td id="sum-count-all">1</td><td></td><td></td><td id="sum-total-all">${(settings.fees.adult.entry + settings.fees.adult.service).toFixed(2)}</td></tr>
              </tbody>
            </table>
            <div class="grand-total-box">
              <div id="grandTotalText">Grand Total : ${(settings.fees.adult.entry + settings.fees.adult.service).toFixed(2)} /-</div>
              <div id="grandTotalSub">(${(settings.fees.adult.entry + settings.fees.adult.service).toFixed(2)} X 1 Days)</div>
            </div>
          </div>
        </div>

        <p class="error" id="formErr" hidden></p>
        <div class="form-actions-center">
          <button class="btn-teal" type="submit">Submit</button>
          <a class="btn-gray" href="/admin">Cancel</a>
        </div>
      </form>
    </div>
  </div>`;
  res.send(appLayout(req, 'issue', 'New Booking', 'New Booking', body, `<script nonce="${res.locals.nonce}">window.RATES=${ratesJson};</script><script src="/static/issue.js"></script>`));
}));

app.post('/api/passes', requireAuth, wrap(async (req, res) => {
  const b = req.body || {};
  const name = String(b.name || '').trim();
  if (!name) return res.status(400).json({ error: 'Name of Main Traveller is required' });
  if (!/^\d{4}-\d{2}-\d{2}$/.test(b.from || '') || !/^\d{4}-\d{2}-\d{2}$/.test(b.to || '')) return res.status(400).json({ error: 'Dates are required' });
  const days = dayCount(b.from, b.to);
  if (!(days >= 1 && days <= 30)) return res.status(400).json({ error: '"To" date must be on or after "From" (max 30 days)' });
  if (!String(b.idType || '').trim() || !String(b.idNumber || '').trim()) return res.status(400).json({ error: 'ID proof type and ID number are required' });
  const counts = {};
  for (const k of Object.keys(settings.fees)) {
    const n = parseInt(b[k], 10) || 0;
    if (n < 0 || n > 500) return res.status(400).json({ error: 'Invalid count' });
    counts[k] = n;
  }
  if ((counts.adult || 0) + (counts.child || 0) < 1) return res.status(400).json({ error: 'At least one traveller is required' });
  const list = await db.passes();
  const pass = {
    id: crypto.randomUUID(),
    bookingNo: newBookingNo(list, await getPrefix()),
    createdAt: new Date().toISOString(),
    createdBy: req.user.username,
    createdByRole: req.user.role,
    status: 'active',
    touristType: b.touristType === 'Foreigner' ? 'Foreigner' : 'Indian',
    name: name.slice(0, 80), age: parseInt(b.age, 10) || null, gender: String(b.gender || '').slice(0, 10),
    idType: String(b.idType || '').slice(0, 30), idNumber: String(b.idNumber || '').slice(0, 30),
    idProofFileName: String(b.idProofFileName || '').slice(0, 120),
    mobile: String(b.mobile || '').slice(0, 15), email: String(b.email || '').slice(0, 100),
    vehicleType: String(b.vehicleType || '').slice(0, 40),
    vehicle: String(b.vehicle || '').slice(0, 15).toUpperCase(),
    vehicles: Array.isArray(b.vehicles) ? b.vehicles.slice(0, 10).map(v => ({ type: String(v.type || '').slice(0, 40), number: String(v.number || '').slice(0, 15).toUpperCase() })) : [],
    paymentMode: String(b.paymentMode || 'Cash').slice(0, 20),
    cardLast4: String(b.cardLast4 || '').slice(0, 4),
    amountCollected: b.amountCollected !== '' && b.amountCollected != null ? Number(b.amountCollected) || 0 : null,
    returnAmount: b.returnAmount !== '' && b.returnAmount != null ? Number(b.returnAmount) || 0 : 0,
    officialPermitNo: String(b.officialPermitNo || '').slice(0, 40),
    destination: settings.destinations.includes(b.destination) ? b.destination : settings.destinations[0],
    from: b.from, to: b.to, counts,
    fees: computeFees(counts, days),
  };
  await db.savePass(pass);
  await logAudit('CREATE_PASS', req.user.username, pass.bookingNo, `${pass.name} · ${money(pass.fees.total)}`);
  res.json({ id: pass.id, bookingNo: pass.bookingNo });
}));

app.post('/api/passes/:id/status', requireAuth, wrap(async (req, res) => {
  const p = await db.pass(req.params.id);
  if (!p) return res.status(404).json({ error: 'Not found' });
  const owner = p.createdBy || 'admin';
  if (req.user.role !== 'admin' && owner !== req.user.username) return res.status(403).json({ error: 'Admin access required' });
  p.status = req.body.status === 'cancelled' ? 'cancelled' : 'active';
  await db.savePass(p);
  await logAudit(p.status === 'cancelled' ? 'CANCEL_PASS' : 'RESTORE_PASS', req.user.username, p.bookingNo, `Owner: ${owner}`);
  res.json({ ok: true });
}));

app.delete('/api/passes/:id', requireAuth, requireAdmin, wrap(async (req, res) => {
  const removed = await db.pass(req.params.id);
  if (!removed) return res.status(404).json({ error: 'Not found' });
  await db.deletePass(removed.id);
  await logAudit('DELETE_PASS', req.user.username, removed.bookingNo, `Removed pass for ${removed.name}`);
  res.json({ ok: true });
}));

// printable agency booking confirmation
app.get('/pass/:id', requireAuth, wrap(async (req, res) => {
  const p = await db.pass(req.params.id);
  if (!p) return res.status(404).send(appLayout(req, 'collection', 'Not Found', 'Not found', '<div class="unauth-panel"><h2>Pass not found</h2></div>'));
  const owner = p.createdBy || 'admin';
  if (req.user.role !== 'admin' && owner !== req.user.username) {
    return res.status(403).send(appLayout(req, 'collection', 'Unauthorized', 'Unauthorized', '<div class="unauth-panel"><h2>Unauthorized</h2><p class="unauth-msg">Oops !! You are not authorized to do this action.</p></div>'));
  }
  const fmtDash = iso => fmtDate(iso).replace(/ /g, '-');
  const qrPayload = JSON.stringify({
    bookingNo: p.bookingNo,
    travellerName: String(p.name || '').trim().toUpperCase(),
    fromDate: fmtDash(p.from),
    toDate: fmtDash(p.to),
    adults: p.counts.adult || 0,
    children: p.counts.child || 0,
    twoWheeler: p.counts.twoWheeler || 0,
    fourWheeler: p.counts.fourWheeler || 0,
    total: settings.currency + Number(p.fees.total).toFixed(2),
    reference: p.id,
  });
  const qr = await QRCode.toDataURL(qrPayload, { errorCorrectionLevel: 'M', margin: 0, width: 300, color: { dark: '#000000', light: '#ffffff' } });
  const travellers = (p.counts.adult || 0) + (p.counts.child || 0);
  const now = new Date();
  const printedAt = `${fmtDash(localDay(now.toISOString()))} ${now.toLocaleTimeString('en-US', { hour: '2-digit', minute: '2-digit', hour12: true })}`;
  const labelMap = { adult: 'ADULTS', child: 'CHILD', twoWheeler: 'TWO WHEELER', fourWheeler: 'FOUR WHEELER' };
  const feeRows = p.fees.lines.map(l => `<tr><td>${esc(labelMap[l.key] || l.label.toUpperCase())}</td><td>${l.qty}</td><td>${l.entry.toFixed(2)}</td><td>${l.service.toFixed(2)}</td><td>${l.perDay.toFixed(2)}</td></tr>`).join('');
  const tableHtml = `<table class="permit-table">
    <thead><tr><th>TRAVELLERS DETAILS</th><th>TRAVELLERS</th><th>${esc(chargeLabel)}</th><th>${esc(serviceLabel)}</th><th>TOTAL</th></tr></thead>
    <tbody>${feeRows}</tbody>
    <tfoot>
      <tr class="sum-row"><td>TOTAL</td><td></td><td></td><td></td><td>${p.fees.perDay.toFixed(2)}</td></tr>
      <tr class="grand-row"><td>GRAND TOTAL</td><td></td><td></td><td>${p.fees.perDay.toFixed(2)} x ${p.fees.days} DAYS</td><td>${p.fees.total.toFixed(2)}</td></tr>
    </tfoot>
  </table>`;

  res.send(`<!DOCTYPE html><html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1">
  <title>Booking Confirmation ${esc(p.bookingNo)} · ${esc(settings.agencyName)}</title>
  <link rel="icon" href="/static/logo.svg"><link rel="stylesheet" href="/static/style.css"></head>
  <body class="sheet-body">
    <div class="noprint sheet-toolbar">
      <div class="brand"><img class="logo" src="/static/logo.svg" alt=""><span>${esc(settings.agencyName)}</span></div>
      <div class="sheet-toolbar-actions">
        <button class="btn-teal" type="button" id="printBtn">Print / Save PDF</button>
        <a class="btn-gray" href="/issue">New Booking</a>
        <a class="btn-gray" href="/admin">My Collection</a>
      </div>
    </div>
    <div class="sheet-wrap">
      <article class="permit-sheet ${p.status === 'cancelled' ? 'cancelled' : ''}">
        <div class="permit-top-grid">
          <div class="permit-top-left">
            <div class="permit-title-center">
              <h1>Travel Booking</h1>
              <div class="sub">${esc(settings.agencyName)}</div>
              <div class="sub">${esc(settings.tagline)}</div>
              <div class="sub">${esc(settings.address)}${hasPhone ? ` &middot; ${esc(settings.phone)}` : ''}</div>
            </div>
            <div class="permit-dest-line">TOURIST BOOKING CONFIRMATION FOR <b>${esc(String(p.destination).toUpperCase())}</b></div>
            <div class="permit-meta-labels"><span>BOOKING NO</span><span>TRAVELLERS</span><span>FROM DATE</span><span>TO DATE</span></div>
            <div class="permit-meta-vals"><span>${esc(p.bookingNo)}</span><span>${travellers} PERSON</span><span>${esc(fmtDash(p.from))}</span><span>${esc(fmtDash(p.to))}</span></div>
          </div>
          <div class="permit-qr"><img src="${qr}" alt="QR code for booking verification"></div>
        </div>

        <p class="permit-intro">This booking confirmation records the travel reservation details for the following guest and co-travellers.</p>

        <div class="permit-guest-band">
          <div class="permit-guest-name">${esc(p.name)}</div>
          <div class="permit-guest-labels"><span>AGE</span><span>GENDER</span><span>ID TYPE</span><span>ID NUMBER</span><span>VEHICLE NO.</span></div>
          <div class="permit-guest-vals"><span>${esc(p.age ?? '—')}</span><span>${esc(p.gender || '—')}</span><span>${esc(p.idType || '—')}</span><span>${esc(p.idNumber || '—')}</span><span>${esc(p.vehicle || '')}</span></div>
        </div>

        ${tableHtml}

        <div class="permit-instructions">
          <h4>INSTRUCTIONS</h4>
          <ol>
            <li>This booking confirmation is valid for tourism and agency trip coordination only.</li>
            <li>It is issued by ${esc(settings.agencyName)} and is <b>not</b> a government or police permit.</li>
            <li>Carry a valid government photo ID and any required official border permit separately.</li>
            <li>Payment Mode: ${esc(p.paymentMode || 'Cash')}${p.mobile ? ` &middot; Mobile: ${esc(p.mobile)}` : ''}${p.officialPermitNo ? ` &middot; Official Permit Ref: ${esc(p.officialPermitNo)}` : ''}.</li>
            <li>Destinations covered in agency itinerary: ${esc(settings.tagline)}.</li>
          </ol>
        </div>

        <div class="permit-sign-row">
          <div>Printed on : ${esc(printedAt)}</div>
          <div class="permit-sign-right">Authorized Agency Representative<br>For ${esc(settings.agencyName)}</div>
        </div>

        <div class="tear-line">
          <svg class="tear-line-svg" viewBox="0 0 800 2" preserveAspectRatio="none" aria-hidden="true"><line x1="0" y1="1" x2="800" y2="1" stroke="#4f5460" stroke-width="1" stroke-dasharray="6 4"/></svg>
          <div class="tear-scissors">
            <span><svg width="21" height="18" viewBox="0 0 22 18" fill="none" aria-hidden="true"><circle cx="4.6" cy="4.8" r="2.4" stroke="currentColor" stroke-width="1.75"/><circle cx="4.6" cy="13.2" r="2.4" stroke="currentColor" stroke-width="1.75"/><path d="M6.6 6.2 18.6 13.8M6.6 11.8 18.6 4.2" stroke="currentColor" stroke-width="2.15" stroke-linecap="round"/></svg></span>
            <span><svg width="21" height="18" viewBox="0 0 22 18" fill="none" aria-hidden="true"><circle cx="4.6" cy="4.8" r="2.4" stroke="currentColor" stroke-width="1.75"/><circle cx="4.6" cy="13.2" r="2.4" stroke="currentColor" stroke-width="1.75"/><path d="M6.6 6.2 18.6 13.8M6.6 11.8 18.6 4.2" stroke="currentColor" stroke-width="2.15" stroke-linecap="round"/></svg></span>
            <span><svg width="21" height="18" viewBox="0 0 22 18" fill="none" aria-hidden="true"><circle cx="4.6" cy="4.8" r="2.4" stroke="currentColor" stroke-width="1.75"/><circle cx="4.6" cy="13.2" r="2.4" stroke="currentColor" stroke-width="1.75"/><path d="M6.6 6.2 18.6 13.8M6.6 11.8 18.6 4.2" stroke="currentColor" stroke-width="2.15" stroke-linecap="round"/></svg></span>
          </div>
        </div>

        <div class="counterfoil-head">
          <div class="counterfoil-left">
            <div class="permit-guest-name" style="margin-bottom:4px">${esc(p.name)}</div>
            <div class="permit-dest-line" style="margin-bottom:5px">TOURIST BOOKING CONFIRMATION FOR <b>${esc(String(p.destination).toUpperCase())}</b></div>
            <div class="counterfoil-meta-labels"><span>BOOKING NO</span><span>TRAVELLERS</span><span>FROM DATE</span><span>TO DATE</span></div>
            <div class="counterfoil-meta-vals"><span>${esc(p.bookingNo)}</span><span>${travellers} PERSON</span><span>${esc(fmtDash(p.from))}</span><span>${esc(fmtDash(p.to))}</span></div>
            <div class="counterfoil-guest-labels"><span>AGE</span><span>GENDER</span><span>ID TYPE</span><span>ID NUMBER</span><span>VEHICLE NO.</span></div>
            <div class="counterfoil-guest-vals"><span>${esc(p.age ?? '—')}</span><span>${esc(p.gender || '—')}</span><span>${esc(p.idType || '—')}</span><span>${esc(p.idNumber || '—')}</span><span>${esc(p.vehicle || '')}</span></div>
          </div>
          <div class="counterfoil-qr"><img src="${qr}" alt="QR code"></div>
        </div>

        ${tableHtml}

        <div class="counterfoil-foot">Printed on : ${esc(printedAt)} &middot; Agency Booking Copy (Not a Government Permit)</div>
      </article>
    </div>
    <script src="/static/print.js"></script>
  </body></html>`);
}));

// public lookup (QR target) – shows minimal info only
app.get('/verify/:no', limitByIp('verify-ip', 30, 5 * 60 * 1000), wrap(async (req, res) => {
  const p = await db.passByNo(req.params.no);
  await logAudit('VERIFY_SCAN', 'public', req.params.no, p ? `${p.status} · ${p.name}` : 'Not found');
  const body = p
    ? `<h1>${p.status === 'active' ? '✓ Booking found' : '✕ Booking cancelled'}</h1>
       <dl><dt>Booking no.</dt><dd>${esc(p.bookingNo)}</dd><dt>Guest</dt><dd>${esc(p.name.split(' ')[0])} ${esc((p.name.split(' ')[1] || '').charAt(0))}.</dd>
       <dt>Destination</dt><dd>${esc(p.destination)}</dd><dt>Dates</dt><dd>${fmtDate(p.from)} → ${fmtDate(p.to)}</dd></dl>`
    : '<h1>Booking not found</h1>';
  res.send(page('Booking lookup', `<main class="auth"><div class="card ${p && p.status === 'active' ? 'ok' : 'bad'}"><div class="brand"><img class="logo" src="/static/logo.svg" alt="">${esc(settings.agencyName)}</div>${body}
  <p class="muted small">Agency booking lookup. Not a government permit check.</p></div></main>`));
}));

// dashboard (My Collection)
app.get('/admin', requireAuth, wrap(async (req, res) => {
  const isAdmin = req.user.role === 'admin';
  const users = isAdmin ? (await db.users()) : [];
  const selectedMember = isAdmin ? String(req.query.member || '') : '';
  const memberFilter = isAdmin
    ? `<label>Member<select name="member"><option value="">All Members (5)</option>${users.map(u => `<option value="${esc(u.username)}" ${selectedMember === u.username ? 'selected' : ''}>${esc(u.username)} (${esc(u.role)})</option>`).join('')}</select></label>`
    : '';
  const memberSection = isAdmin
    ? `<section class="card admin-section" style="margin-bottom:14px"><h2>Member-wise Collection (All 5 Members)</h2><div class="table-scroll"><table id="memberStats" class="data"></table></div></section>`
    : '';
  const body = `<div class="portlet">
    <div class="portlet-head">
      <svg width="15" height="15" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8"><rect x="3" y="3" width="7" height="7"/><rect x="14" y="3" width="7" height="7"/><rect x="3" y="14" width="7" height="7"/><rect x="14" y="14" width="7" height="7"/></svg>
      <span>${isAdmin ? 'All Members Collection & Passes' : 'My Collection'}</span>
    </div>
    <div class="portlet-body">
      <form id="filter" class="filters" style="margin-bottom:16px">
        ${memberFilter}
        <label>From<input type="date" name="from"></label><label>To<input type="date" name="to"></label>
        <label>Search<input name="q" placeholder="Name, booking no., mobile"></label>
        <label class="check"><input type="checkbox" name="showCancelled"> Show cancelled</label>
        <button class="btn-teal">Apply</button><a class="btn-gray" id="csv" href="/api/export.csv">Export CSV</a>
      </form>
      <section class="stats" id="stats"></section>
      ${memberSection}
      <div class="two-col">
        <section class="card"><h2>Date-wise collection</h2><table id="daily" class="data"></table></section>
        <section class="card"><h2>Passes</h2><div class="table-scroll"><table id="passes" class="data"></table></div></section>
      </div>
    </div>
  </div>`;
  res.send(appLayout(req, 'collection', 'My Collection', 'My Collection', body, `<script nonce="${res.locals.nonce}">window.CURRENCY=${jsonForScript(settings.currency)};window.CHARGE_LABELS=${jsonForScript([chargeLabel, serviceLabel])};window.IS_ADMIN=${JSON.stringify(isAdmin)};</script><script src="/static/admin.js"></script>`));
}));

// Admin: Collection Report
app.get('/collection-report', requireAuth, requireAdmin, wrap(async (req, res) => {
  const list = (await db.passes()).filter(p => p.status === 'active');
  const users = await db.users();
  const byUser = {};
  for (const u of users) byUser[u.username] = { username: u.username, name: u.name, role: u.role, passes: 0, travellers: 0, entry: 0, service: 0, total: 0 };
  for (const p of list) {
    const owner = p.createdBy || 'admin';
    byUser[owner] ??= { username: owner, name: owner, role: 'user', passes: 0, travellers: 0, entry: 0, service: 0, total: 0 };
    const r = byUser[owner];
    r.passes++;
    r.travellers += (p.counts.adult || 0) + (p.counts.child || 0);
    for (const l of p.fees.lines) { r.entry += l.qty * l.entry * p.fees.days; r.service += l.qty * l.service * p.fees.days; }
    r.total += p.fees.total;
  }
  const rows = Object.values(byUser).map(r => `<tr><td><b>${esc(r.username)}</b> <small class="muted">${esc(r.name)}</small></td><td><span class="role-badge ${esc(r.role)}">${esc(r.role)}</span></td><td>${r.passes}</td><td>${r.travellers}</td><td>${money(r.entry)}</td><td>${money(r.service)}</td><td><b>${money(r.total)}</b></td><td><a class="btn-xs teal" href="/admin?member=${encodeURIComponent(r.username)}">Filter Passes</a></td></tr>`).join('');
  const body = `<div class="portlet">
    <div class="portlet-head"><span>Collection Report (All Members)</span></div>
    <div class="portlet-body">
      <div style="margin-bottom:12px"><a class="btn-teal" href="/api/export.csv">Download Full CSV</a></div>
      <div class="table-scroll"><table class="data"><thead><tr><th>Member</th><th>Role</th><th>Active Passes</th><th>Travellers</th><th>${esc(chargeLabel)}</th><th>${esc(serviceLabel)}</th><th>Total Collected</th><th></th></tr></thead><tbody>${rows}</tbody></table></div>
    </div>
  </div>`;
  res.send(appLayout(req, 'collection-report', 'Collection Report', 'Collection Report', body));
}));

// Admin: Visitor Summary
app.get('/visitor-summary', requireAuth, requireAdmin, wrap(async (req, res) => {
  const list = (await db.passes()).filter(p => p.status === 'active');
  const sum = { indian: 0, foreigner: 0, male: 0, female: 0, other: 0, adults: 0, child: 0, twoW: 0, fourW: 0, cash: 0, card: 0, upi: 0, online: 0 };
  for (const p of list) {
    if (p.touristType === 'Foreigner') sum.foreigner++; else sum.indian++;
    if (p.gender === 'Female') sum.female++; else if (p.gender === 'Other') sum.other++; else sum.male++;
    sum.adults += p.counts.adult || 0; sum.child += p.counts.child || 0;
    sum.twoW += p.counts.twoWheeler || 0; sum.fourW += p.counts.fourWheeler || 0;
    const mode = String(p.paymentMode || 'Cash').toLowerCase();
    if (mode === 'card') sum.card += p.fees.total; else if (mode === 'upi') sum.upi += p.fees.total; else if (mode === 'online') sum.online += p.fees.total; else sum.cash += p.fees.total;
  }
  const cards = [
    ['Active Passes', list.length], ['Total Adults', sum.adults], ['Total Children', sum.child],
    ['Two Wheelers', sum.twoW], ['Four Wheelers', sum.fourW], ['Indian / Foreigner', `${sum.indian} / ${sum.foreigner}`],
    ['Cash Total', money(sum.cash)], ['Card / UPI / Online', money(sum.card + sum.upi + sum.online)],
  ].map(([k, v]) => `<div class="stat"><small>${k}</small><b>${v}</b></div>`).join('');
  res.send(appLayout(req, 'visitor-summary', 'Visitor Summary', 'Visitor Summary', `<div class="portlet"><div class="portlet-head"><span>Visitor Summary (All 5 Members)</span></div><div class="portlet-body"><section class="stats">${cards}</section></div></div>`));
}));

// Admin: Visitor List (Full details of all 5 members' passes)
app.get('/visitor-list', requireAuth, requireAdmin, wrap(async (req, res) => {
  const list = (await db.passes()).sort((a, b) => b.createdAt.localeCompare(a.createdAt));
  const rows = list.length ? list.map(p => `<tr class="${p.status}">
    <td><a href="/pass/${p.id}">${esc(p.bookingNo)}</a></td>
    <td><span class="role-badge ${esc(p.createdByRole || 'user')}">${esc(p.createdBy || 'admin')}</span></td>
    <td><b>${esc(p.name)}</b><br><small class="muted">${esc(p.touristType || 'Indian')} · ${esc(p.age ?? '—')}y · ${esc(p.gender || '—')}</small></td>
    <td>${esc(p.idType || '—')}<br><small class="muted">${esc(p.idNumber || '—')}</small></td>
    <td>${esc(p.mobile || '—')}<br><small class="muted">${esc(p.email || '')}</small></td>
    <td>${esc(p.vehicleType || '—')}<br><small class="muted">${esc(p.vehicle || '—')}</small></td>
    <td>${esc(p.destination)}<br><small class="muted">${fmtDate(p.from)} → ${fmtDate(p.to)}</small></td>
    <td>${(p.counts.adult || 0)}A / ${(p.counts.child || 0)}C</td>
    <td>${esc(p.paymentMode || 'Cash')}<br><small class="muted">${money(p.fees.total)}</small></td>
    <td><span class="status-badge ${p.status === 'active' ? 'active' : 'cancelled'}">${esc(p.status)}</span></td>
    <td><a class="btn-xs teal" href="/pass/${p.id}">Print</a></td>
  </tr>`).join('') : '<tr><td colspan="11" class="muted">No visitors recorded</td></tr>';
  const body = `<div class="portlet"><div class="portlet-head"><span>Visitor List — Full Details (All 5 Members)</span></div>
    <div class="portlet-body"><div class="table-scroll"><table class="data">
      <thead><tr><th>Booking No</th><th>Member</th><th>Guest</th><th>ID Proof</th><th>Contact</th><th>Vehicle</th><th>Trip</th><th>Pax</th><th>Payment</th><th>Status</th><th></th></tr></thead>
      <tbody>${rows}</tbody>
    </table></div></div></div>`;
  res.send(appLayout(req, 'visitor-list', 'Visitor List', 'Visitor List', body));
}));

// Admin: Summary
app.get('/summary', requireAuth, requireAdmin, wrap(async (req, res) => {
  const list = await db.passes();
  const active = list.filter(p => p.status === 'active');
  const cancelled = list.filter(p => p.status !== 'active');
  const totalRev = active.reduce((s, p) => s + p.fees.total, 0);
  const byDest = {};
  for (const p of active) {
    byDest[p.destination] ??= { passes: 0, travellers: 0, total: 0 };
    byDest[p.destination].passes++;
    byDest[p.destination].travellers += (p.counts.adult || 0) + (p.counts.child || 0);
    byDest[p.destination].total += p.fees.total;
  }
  const destRows = Object.entries(byDest).map(([d, v]) => `<tr><td>${esc(d)}</td><td>${v.passes}</td><td>${v.travellers}</td><td><b>${money(v.total)}</b></td></tr>`).join('') || '<tr><td colspan="4" class="muted">No active passes</td></tr>';
  const body = `<div class="portlet"><div class="portlet-head"><span>Executive Summary</span></div><div class="portlet-body">
    <section class="stats">
      <div class="stat"><small>Total Members</small><b>${(await db.users()).length}</b></div>
      <div class="stat"><small>Active Passes</small><b>${active.length}</b></div>
      <div class="stat"><small>Cancelled Passes</small><b>${cancelled.length}</b></div>
      <div class="stat"><small>Total Revenue</small><b>${money(totalRev)}</b></div>
    </section>
    <section class="card"><h2>Destination Breakdown</h2><table class="data"><thead><tr><th>Destination</th><th>Passes</th><th>Travellers</th><th>Total</th></tr></thead><tbody>${destRows}</tbody></table></section>
  </div></div>`;
  res.send(appLayout(req, 'summary', 'Summary', 'Summary', body));
}));

// Admin: Pending Payment
app.get('/pending-payment', requireAuth, requireAdmin, wrap(async (req, res) => {
  const pending = (await db.passes()).filter(p => p.status === 'active' && (p.amountCollected == null || p.amountCollected < p.fees.total));
  const rows = pending.length ? pending.map(p => `<tr><td><a href="/pass/${p.id}">${esc(p.bookingNo)}</a></td><td>${esc(p.createdBy || 'admin')}</td><td>${esc(p.name)}</td><td>${esc(p.paymentMode || 'Cash')}</td><td>${money(p.fees.total)}</td><td>${p.amountCollected == null ? 'Not entered' : money(p.amountCollected)}</td></tr>`).join('') : '<tr><td colspan="6" class="muted">No pending payments</td></tr>';
  res.send(appLayout(req, 'pending-payment', 'Pending Payment', 'Pending Payment', `<div class="portlet"><div class="portlet-head"><span>Pending Payment</span></div><div class="portlet-body"><table class="data"><thead><tr><th>Booking No</th><th>Member</th><th>Guest</th><th>Mode</th><th>Total</th><th>Collected</th></tr></thead><tbody>${rows}</tbody></table></div></div>`));
}));

// Admin: Define Holidays
app.get('/define-holidays', requireAuth, requireAdmin, wrap(async (req, res) => {
  const holidays = (await db.getValue('holidays', []));
  const rows = holidays.length ? holidays.map(h => `<tr><td>${esc(h.date)}</td><td>${esc(h.title)}</td><td><form method="post" action="/define-holidays/delete" class="inline"><input type="hidden" name="date" value="${esc(h.date)}"><button class="btn-xs red" type="submit">Remove</button></form></td></tr>`).join('') : '<tr><td colspan="3" class="muted">No holidays defined</td></tr>';
  const body = `<div class="portlet"><div class="portlet-head"><span>Define Holidays</span></div><div class="portlet-body">
    <form method="post" action="/define-holidays" class="filters" style="margin-bottom:16px">
      <label>Date<input type="date" name="date" required></label>
      <label>Holiday Name<input name="title" placeholder="e.g. Republic Day" required maxlength="60"></label>
      <button class="btn-teal" type="submit">Add Holiday</button>
    </form>
    <table class="data"><thead><tr><th>Date</th><th>Holiday</th><th></th></tr></thead><tbody>${rows}</tbody></table>
  </div></div>`;
  res.send(appLayout(req, 'define-holidays', 'Define Holidays', 'Define Holidays', body));
}));
app.post('/define-holidays', requireAuth, requireAdmin, wrap(async (req, res) => {
  const date = String(req.body.date || '').trim();
  const title = String(req.body.title || '').trim();
  if (date && title) {
    const list = (await db.getValue('holidays', [])).filter(h => h.date !== date);
    list.push({ date, title });
    list.sort((a, b) => a.date.localeCompare(b.date));
    await db.setValue('holidays', list);
    await logAudit('ADD_HOLIDAY', req.user.username, date, title);
  }
  res.redirect('/define-holidays');
}));
app.post('/define-holidays/delete', requireAuth, requireAdmin, wrap(async (req, res) => {
  const date = String(req.body.date || '');
  await db.setValue('holidays', (await db.getValue('holidays', [])).filter(h => h.date !== date));
  await logAudit('REMOVE_HOLIDAY', req.user.username, date, 'Removed holiday');
  res.redirect('/define-holidays');
}));

// Admin: User Manage (All 5 members)
app.get('/users', requireAuth, requireAdmin, wrap(async (req, res) => {
  const body = `<div class="portlet"><div class="portlet-head"><span>User Manage (Admin &amp; Staff Accounts)</span></div>
    <div class="portlet-body">
      <p id="userMsg" hidden></p>
      <div class="table-scroll" style="margin-bottom:20px">
        <table class="data"><thead><tr><th>Username</th><th>Name</th><th>Role</th><th>Status</th><th>Passes</th><th>Total Collected</th><th>Admin Controls</th></tr></thead>
        <tbody id="usersBody"></tbody></table>
      </div>
      <h3 class="form-section">Add New Member</h3>
      <form id="addUserForm" class="filters">
        <label>Username<input name="username" required maxlength="30"></label>
        <label>Display Name<input name="name" required maxlength="60"></label>
        <label>Role<select name="role"><option value="user">user</option><option value="admin">admin</option></select></label>
        <label>Password<input type="password" name="pw" minlength="${MIN_PASSWORD}" required></label>
        <button class="btn-teal" type="submit">Add User</button>
      </form>
    </div></div>`;
  res.send(appLayout(req, 'user-manage', 'User Manage', 'User Manage', body, '<script src="/static/users.js"></script>'));
}));

app.get('/api/users', requireAuth, requireAdmin, wrap(async (req, res) => {
  const passes = await db.passes();
  const users = (await db.users()).map(u => {
    const owned = passes.filter(p => p.status === 'active' && (p.createdBy || 'admin') === u.username);
    return {
      username: u.username, name: u.name || u.username, role: u.role === 'admin' ? 'admin' : 'user', enabled: u.enabled !== false,
      passes: owned.length, total: owned.reduce((s, p) => s + p.fees.total, 0),
    };
  });
  res.json({ users });
}));

app.post('/api/users', requireAuth, requireAdmin, wrap(async (req, res) => {
  const username = String(req.body.username || '').trim();
  const name = String(req.body.name || username).trim();
  const role = req.body.role === 'admin' ? 'admin' : 'user';
  const pw = String(req.body.pw || '');
  if (!/^[a-zA-Z0-9_.-]{3,30}$/.test(username)) return res.status(400).json({ error: 'Username must be 3-30 letters/numbers' });
  if (pw.length < MIN_PASSWORD) return res.status(400).json({ error: 'Password must be at least ' + MIN_PASSWORD + ' characters' });
  const added = await db.addUser({ username, name: name.slice(0, 60), role, enabled: true, ...hashPassword(pw) });
  if (!added) return res.status(409).json({ error: 'Username already exists' });
  await logAudit('CREATE_USER', req.user.username, username, `Role: ${role}`);
  res.json({ username });
}));

app.post('/api/users/:username/toggle', requireAuth, requireAdmin, wrap(async (req, res) => {
  const users = await db.users();
  const u = users.find(x => x.username === req.params.username);
  if (!u) return res.status(404).json({ error: 'User not found' });
  if (u.username === req.user.username) return res.status(400).json({ error: 'You cannot disable your own active admin account' });
  u.enabled = u.enabled === false;
  await db.saveUser(u);
  await logAudit('TOGGLE_USER', req.user.username, u.username, u.enabled ? 'Enabled' : 'Disabled');
  res.json({ ok: true, enabled: u.enabled });
}));

app.post('/api/users/:username/role', requireAuth, requireAdmin, wrap(async (req, res) => {
  const users = await db.users();
  const u = users.find(x => x.username === req.params.username);
  if (!u) return res.status(404).json({ error: 'User not found' });
  const newRole = req.body.role === 'admin' ? 'admin' : 'user';
  if (u.username === req.user.username && newRole !== 'admin') return res.status(400).json({ error: 'You cannot demote your own active admin account' });
  u.role = newRole;
  await db.saveUser(u);
  await logAudit('UPDATE_ROLE', req.user.username, u.username, `Role set to ${newRole}`);
  res.json({ ok: true });
}));

app.post('/api/users/:username/password', requireAuth, requireAdmin, wrap(async (req, res) => {
  const pw = String(req.body.pw || '');
  if (pw.length < MIN_PASSWORD) return res.status(400).json({ error: 'Password must be at least ' + MIN_PASSWORD + ' characters' });
  const users = await db.users();
  const u = users.find(x => x.username === req.params.username);
  if (!u) return res.status(404).json({ error: 'User not found' });
  Object.assign(u, hashPassword(pw));
  await db.saveUser(u);
  await logAudit('RESET_PASSWORD', req.user.username, u.username, 'Password updated by admin');
  res.json({ ok: true });
}));

// Admin: Booking Number Settings, Allow IP, Scanned Bookings, Remove Booking, Deleted Bookings, History
app.get('/booking-settings', requireAuth, requireAdmin, wrap(async (req, res) => {
  const prefix = await getPrefix();
  const savedMsg = req.query.saved ? '<p class="unauth-msg" style="font-size:13.5px;margin-bottom:12px">Booking prefix saved.</p>' : '';
  const body = `<div class="portlet"><div class="portlet-head"><span>Booking Number Settings</span></div><div class="portlet-body">
    ${savedMsg}
    <form method="post" action="/booking-settings" class="filters" style="margin-bottom:16px">
      <label>Booking Number Prefix<input name="prefix" value="${esc(prefix)}" maxlength="20" required></label>
      <button class="btn-teal" type="submit">Save Prefix</button>
    </form>
    <dl><dt>Current Prefix</dt><dd>${esc(prefix)}</dd><dt>Example Code</dt><dd>${esc(prefix)}-AB12CD34</dd><dt>Agency Name</dt><dd>${esc(settings.agencyName)}</dd><dt>Adult Fee</dt><dd>${money(settings.fees.adult.entry + settings.fees.adult.service)}</dd><dt>Child Fee</dt><dd>${money(settings.fees.child.entry + settings.fees.child.service)}</dd></dl>

  </div></div>`;
  
  res.send(appLayout(req, 'booking-settings', 'Booking Number Settings', 'Booking Number Settings', body));
}));
app.post('/booking-settings', requireAuth, requireAdmin, wrap(async (req, res) => {
  const prefix = String(req.body.prefix || '').trim().replace(/\s+/g, '');
  if (prefix && prefix.length <= 20 && !/[\/\\?#]/.test(prefix)) {
    await db.setValue('extra_settings', { ...await db.getValue('extra_settings', {}), bookingPrefix: prefix });
    await logAudit('UPDATE_PREFIX', req.user.username, prefix, 'Updated booking number prefix');
  }
  res.redirect('/booking-settings?saved=1');
}));

app.get('/allow-ip', requireAuth, requireAdmin, wrap(async (req, res) => {
  const extra = await db.getValue('extra_settings', { allowedIps: ['127.0.0.1'] });
  const body = `<div class="portlet"><div class="portlet-head"><span>Allow IP Address</span></div><div class="portlet-body">
    <p>Server binding: <code>${esc(host)}:${esc(port)}</code></p>
    <p>This page is for information only. It does not block any address.</p>
    <p>Listed IPs: <code>${esc((extra.allowedIps || ['127.0.0.1']).join(', '))}</code></p>
  </div></div>`;
  res.send(appLayout(req, 'allow-ip', 'Allow IP Address', 'Allow IP Address', body));
}));

app.get('/scanned-bookings', requireAuth, requireAdmin, wrap(async (req, res) => {
  const scans = (await db.audit()).filter(a => a.type === 'VERIFY_SCAN');
  const rows = scans.length ? scans.map(s => `<tr><td>${new Date(s.at).toLocaleString('en-IN')}</td><td><b>${esc(s.target)}</b></td><td>${esc(s.details)}</td></tr>`).join('') : '<tr><td colspan="3" class="muted">No QR lookups logged yet</td></tr>';
  res.send(appLayout(req, 'scanned-bookings', 'Scanned Bookings', 'Scanned Bookings', `<div class="portlet"><div class="portlet-head"><span>Scanned Bookings</span></div><div class="portlet-body"><table class="data"><thead><tr><th>Time</th><th>Booking No</th><th>Result</th></tr></thead><tbody>${rows}</tbody></table></div></div>`));
}));

app.get('/remove-booking', requireAuth, requireAdmin, wrap(async (req, res) => {
  res.redirect('/admin?showCancelled=on');
}));

app.get('/deleted-bookings', requireAuth, requireAdmin, wrap(async (req, res) => {
  const list = (await db.passes()).filter(p => p.status === 'cancelled');
  const rows = list.length ? list.map(p => `<tr><td><a href="/pass/${p.id}">${esc(p.bookingNo)}</a></td><td>${esc(p.createdBy || 'admin')}</td><td>${esc(p.name)}</td><td>${money(p.fees.total)}</td><td><a class="btn-xs gray" href="/admin?showCancelled=on">Manage</a></td></tr>`).join('') : '<tr><td colspan="5" class="muted">No cancelled bookings</td></tr>';
  res.send(appLayout(req, 'deleted-bookings', 'Deleted Bookings', 'Deleted Bookings', `<div class="portlet"><div class="portlet-head"><span>Cancelled / Deleted Bookings</span></div><div class="portlet-body"><table class="data"><thead><tr><th>Booking No</th><th>Member</th><th>Guest</th><th>Total</th><th></th></tr></thead><tbody>${rows}</tbody></table></div></div>`));
}));

app.get('/login-history', requireAuth, requireAdmin, wrap(async (req, res) => {
  const logs = (await db.audit()).filter(a => a.type === 'LOGIN_OK' || a.type === 'LOGIN_FAIL' || a.type === 'LOGOUT');
  const rows = logs.length ? logs.map(l => `<tr><td>${new Date(l.at).toLocaleString('en-IN')}</td><td><b>${esc(l.actor)}</b></td><td><span class="status-badge ${l.type === 'LOGIN_OK' ? 'active' : 'disabled'}">${esc(l.type)}</span></td><td>${esc(l.target)}</td><td>${esc(l.details)}</td></tr>`).join('') : '<tr><td colspan="5" class="muted">No login events yet</td></tr>';
  res.send(appLayout(req, 'login-history', 'Login History', 'Login History', `<div class="portlet"><div class="portlet-head"><span>Login History (All 5 Members)</span></div><div class="portlet-body"><div class="table-scroll"><table class="data"><thead><tr><th>Time</th><th>Username</th><th>Event</th><th>IP</th><th>Details</th></tr></thead><tbody>${rows}</tbody></table></div></div></div>`));
}));

app.get('/action-history', requireAuth, requireAdmin, wrap(async (req, res) => {
  const logs = (await db.audit()).filter(a => !['LOGIN_OK', 'LOGIN_FAIL', 'LOGOUT'].includes(a.type));
  const rows = logs.length ? logs.map(l => `<tr><td>${new Date(l.at).toLocaleString('en-IN')}</td><td><b>${esc(l.actor)}</b></td><td>${esc(l.type)}</td><td>${esc(l.target)}</td><td>${esc(l.details)}</td></tr>`).join('') : '<tr><td colspan="5" class="muted">No actions logged yet</td></tr>';
  res.send(appLayout(req, 'action-history', 'Action History', 'Action History', `<div class="portlet"><div class="portlet-head"><span>Action History (All 5 Members)</span></div><div class="portlet-body"><div class="table-scroll"><table class="data"><thead><tr><th>Time</th><th>Actor</th><th>Action</th><th>Target</th><th>Details</th></tr></thead><tbody>${rows}</tbody></table></div></div></div>`));
}));

async function filterPasses(q, user) {
  let list = await db.passes();
  if (user && user.role !== 'admin') {
    list = list.filter(p => (p.createdBy || 'admin') === user.username);
  } else if (q.member) {
    list = list.filter(p => (p.createdBy || 'admin') === q.member);
  }
  if (q.from) list = list.filter(p => localDay(p.createdAt) >= q.from);
  if (q.to) list = list.filter(p => localDay(p.createdAt) <= q.to);
  if (q.showCancelled !== 'on' && q.showCancelled !== 'true') list = list.filter(p => p.status === 'active');
  if (q.q) { const s = String(q.q).toLowerCase(); list = list.filter(p => [p.name, p.bookingNo, p.mobile, p.createdBy || 'admin'].some(v => String(v).toLowerCase().includes(s))); }
  return list.sort((a, b) => b.createdAt.localeCompare(a.createdAt));
}

app.get('/api/passes', requireAuth, wrap(async (req, res) => {
  const list = await filterPasses(req.query, req.user);
  const daily = {};
  for (const p of list) {
    if (p.status !== 'active') continue;
    const d = localDay(p.createdAt);
    daily[d] ??= { date: d, passes: 0, travellers: 0, entry: 0, service: 0, total: 0 };
    const r = daily[d];
    r.passes++; r.travellers += (p.counts.adult || 0) + (p.counts.child || 0);
    for (const l of p.fees.lines) { r.entry += l.qty * l.entry * p.fees.days; r.service += l.qty * l.service * p.fees.days; }
    r.total += p.fees.total;
  }
  const days = Object.values(daily).sort((a, b) => b.date.localeCompare(a.date));
  const sum = k => days.reduce((s, d) => s + d[k], 0);
  const today = localDay(new Date().toISOString());

  let members;
  if (req.user.role === 'admin') {
    const allUsers = await db.users();
    const map = {};
    for (const u of allUsers) map[u.username] = { username: u.username, name: u.name || u.username, role: u.role, passes: 0, travellers: 0, total: 0 };
    for (const p of list) {
      if (p.status !== 'active') continue;
      const owner = p.createdBy || 'admin';
      map[owner] ??= { username: owner, name: owner, role: 'user', passes: 0, travellers: 0, total: 0 };
      map[owner].passes++;
      map[owner].travellers += (p.counts.adult || 0) + (p.counts.child || 0);
      map[owner].total += p.fees.total;
    }
    members = Object.values(map);
  }

  res.json({
    passes: list.map(p => ({
      id: p.id, bookingNo: p.bookingNo, createdAt: p.createdAt,
      createdBy: p.createdBy || 'admin', createdByRole: p.createdByRole || 'admin',
      name: p.name, mobile: p.mobile, idType: p.idType, idNumber: maskId(p.idNumber),
      paymentMode: p.paymentMode || 'Cash',
      destination: p.destination, from: p.from, to: p.to,
      travellers: (p.counts.adult || 0) + (p.counts.child || 0), total: p.fees.total, status: p.status,
    })),
    daily: days,
    members,
    totals: { passes: sum('passes'), travellers: sum('travellers'), entry: sum('entry'), service: sum('service'), total: sum('total'), today: (daily[today] || { total: 0 }).total },
  });
}));

app.get('/api/export.csv', requireAuth, wrap(async (req, res) => {
  const list = await filterPasses({ ...req.query, showCancelled: 'on' }, req.user);
  const cols = ['bookingNo', 'createdAt', 'createdBy', 'status', 'name', 'age', 'gender', 'idType', 'mobile', 'email', 'vehicle', 'paymentMode', 'officialPermitNo', 'destination', 'from', 'to', 'adults', 'children', 'twoWheelers', 'fourWheelers', 'days', 'total'];
  const q = v => { let s = String(v ?? ''); if (/^[=+\-@]/.test(s)) s = "'" + s; return '"' + s.replace(/"/g, '""') + '"'; };
  const lines = [cols.join(',')].concat(list.map(p => [p.bookingNo, p.createdAt, p.createdBy || 'admin', p.status, p.name, p.age, p.gender, p.idType, p.mobile, p.email || '', p.vehicle, p.paymentMode || 'Cash', p.officialPermitNo, p.destination, p.from, p.to,
    p.counts.adult || 0, p.counts.child || 0, p.counts.twoWheeler || 0, p.counts.fourWheeler || 0, p.fees.days, p.fees.total].map(q).join(',')));
  res.setHeader('Content-Type', 'text/csv; charset=utf-8');
  res.setHeader('Content-Disposition', `attachment; filename="trip-passes-${localDay(new Date().toISOString())}.csv"`);
  res.send('﻿' + lines.join('\n'));
}));

const port = process.env.PORT || settings.port;
const host = process.env.HOST || '127.0.0.1';
if (!hasPhone) console.warn('settings.json: "phone" is still a placeholder, so slips leave it out.');
app.use((err, req, res, next) => {
  const status = err.status >= 400 && err.status < 500 ? err.status : 500;
  if (status === 500) console.error(err);
  if (res.headersSent) return next(err);
  const msg = status === 500 ? 'Something went wrong' : 'Bad request';
  if (req.path.startsWith('/api/')) return res.status(status).json({ error: msg });
  res.status(status).send(msg);
});
if (require.main === module) app.listen(port, host, () => console.log(`${settings.agencyName} running at http://${host === '0.0.0.0' ? 'localhost' : host}:${port}`));
module.exports = app;
