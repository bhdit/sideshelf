'use strict';
/*
 * Who may use the admin port. Every route that is not plain "browse and download" passes here.
 *   - scripts and the MCP server send   Authorization: Bearer <ADMIN_TOKEN>
 *   - the browser signs in once and gets a cookie that is a signed expiry date, nothing else.
 *     Changing ADMIN_TOKEN signs every browser out.
 * A web page open in the owner's browser must not be able to drive the store, so requests for an
 * unknown Host (DNS rebinding) or from another Origin (CSRF) are refused before the token is read.
 */
const crypto = require('crypto');
const net = require('net');
const config = require('./config');

const COOKIE = 'store_admin';
const DAYS = 30;
const same = (a, b) => {
  const h = (v) => crypto.createHash('sha256').update(String(v)).digest();
  return crypto.timingSafeEqual(h(a), h(b));
};
const sign = (exp) => crypto.createHmac('sha256', config.ADMIN_TOKEN).update(`session:${exp}`).digest('base64url');
const isAdminToken = (t) => !!config.ADMIN_TOKEN && typeof t === 'string' && same(t, config.ADMIN_TOKEN);
const bearer = (req) => /^Bearer (\S+)$/.exec(String(req.headers.authorization || ''))?.[1];

function foreign(req) {
  const host = String(req.headers.host || '').toLowerCase();
  if (!config.ADMIN_HOSTS.has(host)) return `the admin side does not answer to "${host.slice(0, 80)}". Add it to ADMIN_HOSTS in .env`;
  const o = req.headers.origin;
  if (o && o !== `https://${host}` && o !== `http://${host}`) return 'request from another website';
  const site = req.headers['sec-fetch-site'];
  if (req.method !== 'GET' && site && site !== 'same-origin' && site !== 'none') return 'request from another website';
  return null;
}
// The store page has no sign-in, but a website open in someone's browser must not read it by pointing its own
// name at this computer. Addresses and local names cannot be used for that; other names must be known.
function unknownHost(req) {
  const host = String(req.headers.host || '').toLowerCase(), name = host.replace(/:\d+$/, '');
  if (net.isIP(name.replace(/^\[|\]$/g, '')) || !name.includes('.') || name.endsWith('.local') || config.PUBLIC_HOSTS.has(name)) return null;
  return `the store does not answer to "${name.slice(0, 80)}". Set PUBLIC_BASE or PUBLIC_HOSTS in .env`;
}
function hasSession(req) {
  const c = String(req.headers.cookie || '').split(/;\s*/).find((x) => x.startsWith(`${COOKIE}=`))?.slice(COOKIE.length + 1);
  const m = /^(\d{10,14})\.([A-Za-z0-9_-]{43})$/.exec(c || '');
  return !!m && Number(m[1]) > Date.now() && same(m[2], sign(m[1]));
}
const isAdmin = (req) => !!config.ADMIN_TOKEN && !foreign(req) && (isAdminToken(bearer(req)) || hasSession(req));

function cookie(req, clear = false) {
  const exp = Date.now() + DAYS * 864e5;
  const secure = req.headers['x-forwarded-proto'] === 'https' ? '; Secure' : '';
  return `${COOKIE}=${clear ? '' : `${exp}.${sign(exp)}`}; Path=/; HttpOnly; SameSite=Strict; Max-Age=${clear ? 0 : DAYS * 86400}${secure}`;
}
module.exports = { foreign, unknownHost, isAdmin, isAdminToken, bearer, cookie };
