// Runs the whole app on Netlify. Files under /static come straight from the CDN.
import serverless from 'serverless-http';
// Netlify only packs libraries it sees imported in this file. Keep these three.
import 'express';
import 'pg';
import 'qrcode';

process.env.APP_HOST = 'netlify'; // must be set before the app loads
let handler;

export default async (request, context) => {
  const missing = ['DATABASE_URL', 'DATA_KEY'].filter(k => !process.env[k]);
  if (missing.length) {
    console.error('Missing environment variables: ' + missing.join(', '));
    return new Response('The site is not set up yet.', { status: 503 });
  }
  handler ||= serverless((await import('../../server.js')).default);

  const url = new URL(request.url);
  const headers = Object.fromEntries(request.headers);
  for (const h of Object.keys(headers)) if (h.startsWith('x-forwarded-')) delete headers[h]; // visitors can fake these
  headers.host = url.host;
  headers['x-forwarded-proto'] = url.protocol.slice(0, -1);
  const query = {};
  for (const [k, v] of url.searchParams) (query[k] ||= []).push(v);

  const out = await handler({
    httpMethod: request.method,
    path: url.pathname,
    headers,
    multiValueQueryStringParameters: query,
    queryStringParameters: Object.fromEntries(url.searchParams),
    body: ['GET', 'HEAD'].includes(request.method) ? null : Buffer.from(await request.arrayBuffer()).toString('base64'),
    isBase64Encoded: true,
    requestContext: { identity: { sourceIp: context.ip } },
  }, {});

  const res = new Headers();
  for (const [k, v] of Object.entries(out.headers || {})) res.set(k, String(v));
  for (const [k, vs] of Object.entries(out.multiValueHeaders || {})) { res.delete(k); for (const v of vs) res.append(k, String(v)); }
  const empty = [204, 304].includes(out.statusCode) || request.method === 'HEAD';
  return new Response(empty ? null : Buffer.from(out.body || '', out.isBase64Encoded ? 'base64' : 'utf8'), { status: out.statusCode, headers: res });
};

export const config = { path: '/*', preferStatic: true };
