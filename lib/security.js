const crypto = require('crypto');

// On Render every request comes through Cloudflare, which sets CF-Connecting-IP itself.
// X-Forwarded-For can be faked by the visitor there, so it must not drive the login limits.
const ON_RENDER = Boolean(process.env.RENDER);
const clientIp = req => (ON_RENDER && req.headers['cf-connecting-ip']) || req.ip;

// ---------- headers + cross-site request check ----------
function securityHeaders(req, res, next) {
  const nonce = crypto.randomBytes(16).toString('base64');
  res.locals.nonce = nonce;
  res.set({
    'Content-Security-Policy': `default-src 'none'; script-src 'self' 'nonce-${nonce}'; style-src 'self' 'unsafe-inline'; img-src 'self' data:; connect-src 'self'; form-action 'self'; base-uri 'none'; frame-ancestors 'none'`,
    'X-Content-Type-Options': 'nosniff',
    'X-Frame-Options': 'DENY',
    'Referrer-Policy': 'same-origin',
    'Permissions-Policy': 'camera=(), microphone=(), geolocation=()',
    'Cross-Origin-Opener-Policy': 'same-origin',
    'X-Robots-Tag': 'noindex, nofollow',
  });
  if (req.secure) res.set('Strict-Transport-Security', 'max-age=31536000');
  if (!req.path.startsWith('/static/')) res.set('Cache-Control', 'no-store');
  next();
}

function sameOriginOnly(req, res, next) {
  if (['GET', 'HEAD', 'OPTIONS'].includes(req.method)) return next();
  const origin = req.headers.origin;
  if (!origin) return next(); // non-browser client; the SameSite=Strict cookie still applies
  let host = null;
  try { host = new URL(origin).host; } catch { /* "null" or malformed */ }
  if (host && host === req.headers.host) return next();
  res.status(403).send('Cross-site request blocked');
}

// ---------- captcha ----------
// Drawn as jittered line segments in random order, so the code never appears as
// text in the image. It only slows down simple bots; login limits do the real work.
const GLYPHS = {
  A: [[0, 10, 4, 0], [4, 0, 8, 10], [1.6, 6, 6.4, 6]],
  C: [[8, 1, 3, 0], [3, 0, 0, 3], [0, 3, 0, 7], [0, 7, 3, 10], [3, 10, 8, 9]],
  E: [[0, 0, 0, 10], [0, 0, 7, 0], [0, 5, 6, 5], [0, 10, 7, 10]],
  F: [[0, 0, 0, 10], [0, 0, 7, 0], [0, 5, 6, 5]],
  H: [[0, 0, 0, 10], [8, 0, 8, 10], [0, 5, 8, 5]],
  K: [[0, 0, 0, 10], [7, 0, 0, 6], [2.4, 4, 8, 10]],
  L: [[0, 0, 0, 10], [0, 10, 7, 10]],
  M: [[0, 10, 0, 0], [0, 0, 4, 6], [4, 6, 8, 0], [8, 0, 8, 10]],
  N: [[0, 10, 0, 0], [0, 0, 8, 10], [8, 10, 8, 0]],
  P: [[0, 0, 0, 10], [0, 0, 5, 0], [5, 0, 7.5, 2.7], [7.5, 2.7, 5, 5.4], [5, 5.4, 0, 5.4]],
  R: [[0, 0, 0, 10], [0, 0, 5, 0], [5, 0, 7.5, 2.7], [7.5, 2.7, 5, 5.4], [5, 5.4, 0, 5.4], [3.5, 5.4, 8, 10]],
  T: [[0, 0, 8, 0], [4, 0, 4, 10]],
  W: [[0, 0, 2, 10], [2, 10, 4, 4], [4, 4, 6, 10], [6, 10, 8, 0]],
  X: [[0, 0, 8, 10], [8, 0, 0, 10]],
  Y: [[0, 0, 4, 5], [8, 0, 4, 5], [4, 5, 4, 10]],
  3: [[0, 0, 7, 0], [7, 0, 3, 4], [3, 4, 7, 6.5], [7, 6.5, 5, 10], [5, 10, 0, 9]],
  4: [[6, 10, 6, 0], [6, 0, 0, 7], [0, 7, 8, 7]],
};
const CHARS = Object.keys(GLYPHS);
function createCaptcha() {
  let code = '';
  for (let i = 0; i < 6; i++) code += CHARS[crypto.randomInt(CHARS.length)];
  return { id: crypto.randomBytes(16).toString('hex'), code };
}
function renderCaptchaSvg(code) {
  const rnd = r => (crypto.randomInt(-1000, 1001) / 1000) * r;
  const segs = [];
  [...code].forEach((ch, i) => {
    const ox = 15 + i * 26 + rnd(2), oy = 10 + rnd(2.5), a = rnd(0.2), sx = 1.85 + rnd(0.2), sy = 1.95 + rnd(0.2);
    const pt = (x, y) => {
      const dx = (x - 4) * sx, dy = (y - 5) * sy;
      return [ox + 8 + dx * Math.cos(a) - dy * Math.sin(a), oy + 10 + dx * Math.sin(a) + dy * Math.cos(a)];
    };
    for (const [x1, y1, x2, y2] of GLYPHS[ch]) {
      const [ax, ay] = pt(x1, y1), [bx, by] = pt(x2, y2);
      const mx = (ax + bx) / 2 + rnd(1), my = (ay + by) / 2 + rnd(1);
      const f = n => n.toFixed(1);
      segs.push([f(ax + rnd(0.4)), f(ay + rnd(0.4)), f(mx), f(my)], [f(mx), f(my), f(bx + rnd(0.4)), f(by + rnd(0.4))]);
    }
  });
  for (let i = 0; i < 14; i++) { // decoys, same style as real strokes
    const x = crypto.randomInt(4, 168), y = crypto.randomInt(3, 37);
    segs.push([x, y, (x + rnd(6)).toFixed(1), (y + rnd(6)).toFixed(1)]);
  }
  for (let i = segs.length - 1; i > 0; i--) { const j = crypto.randomInt(i + 1); [segs[i], segs[j]] = [segs[j], segs[i]]; }
  const d = segs.map(([a, b, c, e]) => `M${a} ${b}L${c} ${e}`).join('');
  return `<svg xmlns="http://www.w3.org/2000/svg" width="175" height="40" viewBox="0 0 175 40"><rect width="175" height="40" fill="#e9e3ec"/><path d="${d}" fill="none" stroke="#3b2f42" stroke-width="2" stroke-linecap="round"/></svg>`;
}

module.exports = { clientIp, securityHeaders, sameOriginOnly, createCaptcha, renderCaptchaSvg };
