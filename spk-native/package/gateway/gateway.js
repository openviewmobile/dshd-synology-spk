#!/usr/bin/env node
'use strict';

/*
 * DSM-authenticated gateway for DSHD Native.
 *
 * dsh still listens on 127.0.0.1 only. This process exposes a small login page
 * on the LAN port, verifies the user against DSM's SYNO.API.Auth endpoint, and
 * then reverse-proxies the dsh UI/WebSocket with the dsh token injected server
 * side. The token is never sent to the browser.
 */

const http = require('http');
const https = require('https');
const fs = require('fs');
const crypto = require('crypto');
const os = require('os');

const DASH_PORT = Number(process.env.DSHD_DASH_PORT || 3082);
const GATEWAY_PORT = Number(process.env.DSHD_GATEWAY_PORT || 3081);
const TOKEN_FILE = process.env.DSHD_TOKEN_FILE || '/var/packages/dshd/var/token-url.txt';
const SECRET_FILE = process.env.DSHD_GATEWAY_SECRET_FILE || '/var/packages/dshd/var/gateway.secret';
const DSM_API_URL = (process.env.DSM_API_URL || '').trim();
const DSM_API_FALLBACK_URL = (process.env.DSM_API_FALLBACK_URL || '').trim();
const DSM_HOST = (process.env.DSM_HOST || '').trim();
const COOKIE = 'dshd_session';
const MAX_AGE = 8 * 60 * 60;
const ALLOW_PUBLIC = process.env.DSHD_GATEWAY_ALLOW_PUBLIC === '1';
const URL_PREFIX = (process.env.DSHD_URL_PREFIX || '').replace(/\/$/, '');
const GATEWAY_BIND = process.env.DSHD_GATEWAY_BIND || '127.0.0.1';

const failures = new Map();
let dshCookie = '';
let dshCookieAt = 0;
let secret = '';

function log(...args) {
  console.log(new Date().toISOString(), ...args);
}

function readSecret() {
  try {
    const s = fs.readFileSync(SECRET_FILE, 'utf8').trim();
    if (s) return s;
  } catch (_) {}
  const s = crypto.randomBytes(32).toString('hex');
  try {
    fs.mkdirSync(require('path').dirname(SECRET_FILE), { recursive: true, mode: 0o700 });
    fs.writeFileSync(SECRET_FILE, s + '\n', { mode: 0o600 });
  } catch (e) {
    log('cannot persist gateway secret:', e.message);
  }
  return s;
}

function sign(value) {
  return crypto.createHmac('sha256', secret).update(value).digest('base64url');
}

function issueSession(user) {
  const payload = Buffer.from(JSON.stringify({ u: user, exp: Math.floor(Date.now() / 1000) + MAX_AGE })).toString('base64url');
  return payload + '.' + sign(payload);
}

function verifySession(value) {
  if (!value || typeof value !== 'string') return null;
  const i = value.lastIndexOf('.');
  if (i < 1) return null;
  const payload = value.slice(0, i);
  const sig = value.slice(i + 1);
  const expected = sign(payload);
  const a = Buffer.from(sig);
  const b = Buffer.from(expected);
  if (a.length !== b.length || !crypto.timingSafeEqual(a, b)) return null;
  try {
    const data = JSON.parse(Buffer.from(payload, 'base64url').toString());
    if (!data.exp || data.exp < Math.floor(Date.now() / 1000)) return null;
    return data;
  } catch (_) {
    return null;
  }
}

function parseCookies(header) {
  const out = {};
  for (const pair of String(header || '').split(';')) {
    const i = pair.indexOf('=');
    if (i > 0) out[pair.slice(0, i).trim()] = pair.slice(i + 1).trim();
  }
  return out;
}

function getSession(req) {
  return verifySession(parseCookies(req.headers.cookie)[COOKIE]);
}

function cookieHeader(value, secure) {
  return `${COOKIE}=${value}; Path=/; HttpOnly; SameSite=Lax; Max-Age=${MAX_AGE}${secure ? '; Secure' : ''}`;
}

function isPrivate(addr) {
  if (!addr) return false;
  if (addr === '::1' || addr.startsWith('127.') || addr.startsWith('fc') || addr.startsWith('fd') || addr.startsWith('fe80:')) return true;
  if (addr.startsWith('::ffff:')) return isPrivate(addr.slice(7));
  const p = addr.split('.').map(Number);
  if (p.length !== 4 || p.some((n) => !Number.isInteger(n))) return false;
  return p[0] === 10 || (p[0] === 172 && p[1] >= 16 && p[1] <= 31) || (p[0] === 192 && p[1] === 168);
}

function remoteAllowed(req) {
  if (ALLOW_PUBLIC) return true;
  // A DSM reverse proxy connects from loopback, so this still works for HTTPS
  // publication while direct public access is rejected.
  return isPrivate(req.socket.remoteAddress);
}

function readBody(req, limit = 8192) {
  return new Promise((resolve, reject) => {
    let size = 0;
    const chunks = [];
    req.on('data', (c) => {
      size += c.length;
      if (size > limit) { reject(new Error('body too large')); req.destroy(); return; }
      chunks.push(c);
    });
    req.on('end', () => resolve(Buffer.concat(chunks).toString('utf8')));
    req.on('error', reject);
  });
}

function logFailure(ip) {
  const now = Date.now();
  const entry = failures.get(ip) || { count: 0, first: now };
  if (now - entry.first > 5 * 60 * 1000) { entry.count = 0; entry.first = now; }
  entry.count += 1;
  failures.set(ip, entry);
  return entry.count;
}

function loginAllowed(ip) {
  const entry = failures.get(ip);
  if (!entry) return true;
  if (Date.now() - entry.first > 5 * 60 * 1000) { failures.delete(ip); return true; }
  return entry.count < 8;
}

function requestJson(method, base, path, body) {
  return new Promise((resolve, reject) => {
    let url;
    try { url = new URL(base); } catch (e) { reject(e); return; }
    const lib = url.protocol === 'https:' ? https : http;
    const data = body ? Buffer.from(body) : null;
    const req = lib.request({
      hostname: url.hostname,
      port: url.port || (url.protocol === 'https:' ? 443 : 80),
      path,
      method,
      timeout: 8000,
      rejectUnauthorized: false,
      headers: data ? {
        'Content-Type': 'application/x-www-form-urlencoded',
        'Content-Length': data.length,
      } : {},
    }, (res) => {
      const chunks = [];
      res.on('data', (c) => chunks.push(c));
      res.on('end', () => {
        const raw = Buffer.concat(chunks).toString('utf8');
        let parsed;
        try { parsed = JSON.parse(raw); } catch (_) { reject(new Error(`invalid DSM response (HTTP ${res.statusCode})`)); return; }
        resolve(parsed);
      });
    });
    req.on('timeout', () => req.destroy(new Error('DSM API timeout')));
    req.on('error', reject);
    if (data) req.write(data);
    req.end();
  });
}

function readSynoPorts() {
  const ports = [];
  try {
    const text = fs.readFileSync('/etc/synoinfo.conf', 'utf8');
    for (const line of text.split('\n')) {
      const m = line.match(/^(http_port|https_port|admin_port)="?([0-9]+)"?/);
      if (!m) continue;
      const port = Number(m[2]);
      if (port >= 1 && port <= 65535) ports.push({ port, scheme: m[1] === 'https_port' ? 'https' : 'http' });
    }
  } catch (_) {}
  return ports;
}

function fetchText(url, timeout = 2500) {
  return new Promise((resolve, reject) => {
    let u;
    try { u = new URL(url); } catch (e) { reject(e); return; }
    const lib = u.protocol === 'https:' ? https : http;
    const req = lib.request({
      hostname: u.hostname,
      port: u.port || (u.protocol === 'https:' ? 443 : 80),
      path: u.pathname + u.search,
      method: 'GET',
      timeout,
      rejectUnauthorized: false,
    }, (res) => {
      let body = '';
      res.setEncoding('utf8');
      res.on('data', (c) => { if (body.length < 65536) body += c; });
      res.on('end', () => resolve({ status: res.statusCode, body }));
    });
    req.on('timeout', () => req.destroy(new Error('timeout')));
    req.on('error', reject);
    req.end();
  });
}

async function redirectPorts() {
  // The DSM web root on :80/:443 exposes a small redirect page with the
  // configured HTTP/HTTPS ports. This covers custom DSM ports even when
  // /etc/synoinfo.conf is unreadable.
  const found = [];
  for (const base of ['http://127.0.0.1', 'http://127.0.0.1:80', 'https://127.0.0.1', 'https://127.0.0.1:443']) {
    try {
      const r = await fetchText(base + '/');
      const re = /name="(http|https)"\s+value="([0-9]+)"/g;
      let m;
      while ((m = re.exec(r.body || ''))) {
        const port = Number(m[2]);
        if (port >= 1 && port <= 65535) found.push({ port, scheme: m[1] === 'https' ? 'https' : 'http' });
      }
      if (found.length) break;
    } catch (_) {}
  }
  return found;
}

async function discoverBases() {
  if (DSM_API_URL) {
    const bases = [DSM_API_URL];
    if (DSM_API_FALLBACK_URL && DSM_API_FALLBACK_URL !== DSM_API_URL) bases.push(DSM_API_FALLBACK_URL);
    return [...new Set(bases)];
  }

  const hosts = new Set(['127.0.0.1']);
  if (DSM_HOST) hosts.add(DSM_HOST);
  try {
    const hn = os.hostname();
    if (hn && hn !== 'localhost') hosts.add(hn);
  } catch (_) {}
  try {
    for (const list of Object.values(os.networkInterfaces())) {
      for (const item of list || []) {
        if (item && item.family === 'IPv4' && !item.internal) hosts.add(item.address);
      }
    }
  } catch (_) {}

  const ports = readSynoPorts();
  for (const p of await redirectPorts()) {
    if (!ports.some((x) => x.port === p.port && x.scheme === p.scheme)) ports.push(p);
  }
  // Conventional DSM endpoints remain a fallback, never an assumption when
  // DSM_API_URL/DSM_HOST is configured.
  for (const p of [{ port: 5000, scheme: 'http' }, { port: 5001, scheme: 'https' }]) {
    if (!ports.some((x) => x.port === p.port)) ports.push(p);
  }

  const bases = [];
  for (const host of hosts) {
    for (const p of ports) {
      const authority = host.includes(':') ? `[${host}]` : host;
      bases.push(`${p.scheme}://${authority}:${p.port}`);
    }
  }
  const seen = new Set();
  return bases.filter((u) => (seen.has(u) ? false : (seen.add(u), true)));
}

async function dsmLogin(account, passwd, otp) {
  const form = {
    api: 'SYNO.API.Auth',
    method: 'login',
    account,
    passwd,
    session: 'DSHD',
    format: 'sid',
  };
  if (otp) form.otp_code = otp;

  // Explicit DSM_API_URL wins. Otherwise discover from DSM's port config and
  // the local host interfaces; never from an untrusted request Host header.
  const bases = await discoverBases();
  const paths = ['/webapi/entry.cgi', '/webapi/auth.cgi'];
  const versions = ['7', '6'];
  let lastError = `DSM authentication failed; tried ${bases.join(', ') || 'no endpoint'}`;
  for (const base of bases) {
    for (const path of paths) {
      for (const version of versions) {
        const params = new URLSearchParams({ ...form, version });
        try {
          const r = await requestJson('POST', base, path, params.toString());
          if (r && r.success && r.data && r.data.sid) return { ok: true };
          const code = r && r.error && r.error.code;
          if (code === 403) lastError = '需要两步验证，请在下方填写验证码';
          else if (code === 400) lastError = 'DSM 用户名或密码错误';
          else lastError = `DSM 登录失败（${base}${path}, version ${version}, code ${code || 'unknown'}）`;
          log('DSM auth rejected:', base + path, 'v' + version, 'code=' + code);
        } catch (e) {
          lastError = `无法连接 DSM WebAPI（${base}）：${e.message}`;
          log('DSM auth connection failed:', base + path, e.message);
        }
      }
    }
  }
  return { ok: false, error: lastError };
}

function loginPage(error = '', starting = false) {
  return `<!doctype html>
<html lang="zh-CN"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1">
<title>DeepSeek Harness</title>
<style>
:root{color-scheme:dark}*{box-sizing:border-box}body{margin:0;min-height:100vh;display:grid;place-items:center;background:radial-gradient(700px 500px at 80% 0%,#12304d,transparent 70%),#07101c;color:#f1f6ff;font-family:-apple-system,BlinkMacSystemFont,"Segoe UI","Noto Sans SC",sans-serif}
.card{width:min(420px,calc(100vw - 32px));background:#0e1a2b;border:1px solid #26364d;border-radius:18px;padding:30px;box-shadow:0 24px 80px rgba(0,0,0,.45)}
.logo{width:54px;height:54px;border-radius:14px;background:#fff;display:grid;place-items:center;font-size:28px;margin-bottom:16px}
h1{font-size:25px;letter-spacing:-.03em;margin:0 0 6px}p{color:#a9b7ca;font-size:14px;line-height:1.55;margin:0 0 20px}
label{display:block;font-size:13px;color:#cbd5e1;margin:12px 0 6px}
input{width:100%;padding:11px 12px;border-radius:9px;border:1px solid #31435d;background:#081321;color:#f1f6ff;font-size:15px;outline:none}
input:focus{border-color:#67e8f9;box-shadow:0 0 0 3px rgba(103,232,249,.12)}
button{width:100%;margin-top:18px;padding:12px;border:0;border-radius:9px;background:#67e8f9;color:#04121a;font-size:15px;font-weight:700;cursor:pointer}
.err{background:#3b1320;color:#fecdd3;border:1px solid #7f1d3a;padding:10px 12px;border-radius:8px;font-size:13px;margin-bottom:12px}
.note{font-size:12px;color:#7f8ea4;margin-top:16px;line-height:1.5}
</style></head><body><main class="card">
<div class="logo">🐋</div><h1>DeepSeek Harness</h1>
<p>使用你的 DSM 账号登录。登录成功后会自动进入 AI 工作区，不需要复制 token。</p>
${error ? `<div class="err">${error.replace(/[<>&"]/g, (c) => ({'<':'&lt;','>':'&gt;','&':'&amp;','"':'&quot;'}[c]))}</div>` : ''}
${starting ? '<div class="err">服务正在启动，请稍后重试。</div>' : ''}
<form method="post" action="${URL_PREFIX}/__dshd/login">
<label for="account">DSM 用户名</label><input id="account" name="account" autocomplete="username" required autofocus>
<label for="passwd">DSM 密码</label><input id="passwd" name="passwd" type="password" autocomplete="current-password" required>
<label for="otp">两步验证码（如已启用）</label><input id="otp" name="otp" inputmode="numeric" autocomplete="one-time-code" placeholder="可选">
<button type="submit">登录并使用 DeepSeek Harness</button>
</form>
<p class="note">网关会优先复用当前浏览器的 DSM 登录状态（DSM cookie + SynoToken）；只有拿不到该会话时才显示此表单。若已在 DSM 登录仍未自动进入，请通过 HTTPS 打开本页——DSM 的 Secure cookie 不会发送到 HTTP 3080。账号只用于 NAS 本机 DSM 认证，不写入日志或 dsh 配置。</p>
</main></body></html>`;
}

function serveLogin(res, req, error = '', starting = false) {
  const body = loginPage(error, starting);
  res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8', 'Cache-Control': 'no-store', 'Content-Security-Policy': "default-src 'self'; style-src 'unsafe-inline'; form-action 'self'" });
  res.end(body);
}

function dsmCookies(req) {
  const all = parseCookies(req.headers.cookie);
  const pass = {};
  for (const [k, v] of Object.entries(all)) {
    if (k === COOKIE) continue;
    pass[k] = v;
  }
  return pass;
}

function requestDsmJson(base, path, headers, timeout = 4000) {
  return new Promise((resolve, reject) => {
    let u;
    try { u = new URL(base); } catch (e) { reject(e); return; }
    const lib = u.protocol === 'https:' ? https : http;
    const req = lib.request({
      hostname: u.hostname,
      port: u.port || (u.protocol === 'https:' ? 443 : 80),
      path,
      method: 'GET',
      timeout,
      rejectUnauthorized: false,
      headers,
    }, (res) => {
      let raw = '';
      res.setEncoding('utf8');
      res.on('data', (c) => { if (raw.length < 65536) raw += c; });
      res.on('end', () => {
        try { resolve(JSON.parse(raw)); } catch (_) { reject(new Error(`non-JSON DSM response (HTTP ${res.statusCode})`)); }
      });
    });
    req.on('timeout', () => req.destroy(new Error('DSM API timeout')));
    req.on('error', reject);
    req.end();
  });
}

async function validateDsmSession(req) {
  const cookies = dsmCookies(req);
  const sid = cookies.id || cookies.sid;
  if (!sid) return null;
  const token = cookies.SynoToken || cookies.synotoken || '';
  const cookieHeader = Object.entries(cookies).map(([k, v]) => `${k}=${v}`).join('; ');
  const bases = await discoverBases();
  for (const base of bases) {
    const path = '/webapi/entry.cgi?api=SYNO.Core.Desktop.Timeout&version=1&method=check&_sid=' + encodeURIComponent(sid);
    const headers = { Cookie: cookieHeader, Accept: 'application/json' };
    if (token) headers['X-SYNO-TOKEN'] = token;
    try {
      const r = await requestDsmJson(base, path, headers);
      if (r && r.success) return { user: 'DSM user' };
      log('DSM SSO rejected:', base, 'code=' + (r && r.error && r.error.code));
    } catch (e) {
      log('DSM SSO probe failed:', base, e.message);
    }
  }
  return null;
}

function ssoRedirect(res, req, user) {
  const secure = req.headers['x-forwarded-proto'] === 'https';
  res.writeHead(302, { 'Set-Cookie': cookieHeader(issueSession(user), secure), Location: req.url || '/' });
  res.end();
}

function refreshDshCookie() {
  let tokenUrl;
  try {
    tokenUrl = fs.readFileSync(TOKEN_FILE, 'utf8').trim();
    if (!tokenUrl) return;
    const u = new URL(tokenUrl);
    const exchange = (path, fallback) => {
      const req = http.request({
        hostname: '127.0.0.1',
        port: DASH_PORT,
        path,
        method: 'GET',
        timeout: 8000,
        headers: { Host: `127.0.0.1:${DASH_PORT}` },
      }, (res) => {
        const sc = res.headers['set-cookie'];
        if (Array.isArray(sc) && sc.length) {
          dshCookie = sc.map((x) => x.split(';')[0]).join('; ');
          dshCookieAt = Date.now();
          log('dsh session cookie refreshed');
        } else if (fallback) {
          exchange(fallback, null);
        }
        res.resume();
      });
      req.on('timeout', () => req.destroy());
      req.on('error', (e) => log('token exchange failed:', e.message));
      req.end();
    };
    // dsh may advertise the public subpath; try it, then the internal root.
    const tokenQuery = u.search || '';
    exchange((u.pathname || '/') + tokenQuery, '/?token=' + encodeURIComponent(u.searchParams.get('token') || ''));
  } catch (e) {
    log('token exchange unavailable:', e.message);
  }
}

function upstreamPath(reqUrl) {
  let u;
  try { u = new URL(reqUrl, 'http://gateway.local'); } catch (_) { return reqUrl; }
  if (URL_PREFIX && (u.pathname === URL_PREFIX || u.pathname.startsWith(URL_PREFIX + '/'))) {
    u.pathname = u.pathname.slice(URL_PREFIX.length) || '/';
  }
  return u.pathname + u.search;
}

function proxyHttp(req, res) {
  if (!dshCookie) { serveLogin(res, req, '', true); return; }
  const headers = Object.assign({}, req.headers);
  delete headers.cookie;
  delete headers.host;
  headers.host = `127.0.0.1:${DASH_PORT}`;
  headers.cookie = dshCookie;
  if (headers.origin) headers.origin = `http://127.0.0.1:${DASH_PORT}`;
  if (headers.referer) headers.referer = String(headers.referer).replace(/^https?:\/\/[^/]+/, `http://127.0.0.1:${DASH_PORT}`);
  const up = http.request({
    hostname: '127.0.0.1',
    port: DASH_PORT,
    path: upstreamPath(req.url),
    method: req.method,
    headers,
    timeout: 0,
  }, (ur) => {
    const h = Object.assign({}, ur.headers);
    delete h['set-cookie'];
    delete h['x-frame-options'];
    if (h.location && h.location.startsWith(`http://127.0.0.1:${DASH_PORT}`)) h.location = h.location.slice(`http://127.0.0.1:${DASH_PORT}`.length) || '/';
    if (h.location && h.location.startsWith('/') && URL_PREFIX && !h.location.startsWith(URL_PREFIX + '/')) h.location = URL_PREFIX + h.location;
    res.writeHead(ur.statusCode || 502, h);
    ur.pipe(res);
  });
  up.on('timeout', () => up.destroy(new Error('dsh timeout')));
  up.on('error', (e) => {
    log('proxy error:', e.message);
    if (!res.headersSent) { res.writeHead(502, { 'Content-Type': 'text/plain; charset=utf-8' }); res.end('DeepSeek Harness is not ready'); }
  });
  req.pipe(up);
}

function routePath(pathname) {
  if (!URL_PREFIX) return pathname;
  if (pathname === URL_PREFIX) return '/';
  if (pathname.startsWith(URL_PREFIX + '/')) return pathname.slice(URL_PREFIX.length) || '/';
  return pathname;
}

const server = http.createServer(async (req, res) => {
  try {
    if (!remoteAllowed(req)) {
      res.writeHead(403, { 'Content-Type': 'text/plain; charset=utf-8' });
      res.end('DeepSeek Harness is available on the local network only');
      return;
    }
    const url = new URL(req.url, 'http://gateway.local');
    const route = routePath(url.pathname);
    if (route === '/__dshd/health') { res.writeHead(200, { 'Content-Type': 'text/plain' }); res.end('ok'); return; }
    if (route === '/__dshd/logout') {
      res.writeHead(302, { 'Set-Cookie': `${COOKIE}=; Path=/; Max-Age=0; HttpOnly; SameSite=Lax`, Location: `${URL_PREFIX}/` });
      res.end();
      return;
    }
    if (route === '/__dshd/login' && req.method === 'POST') {
      const ip = req.socket.remoteAddress || 'unknown';
      if (!loginAllowed(ip)) { serveLogin(res, req, '尝试次数过多，请 5 分钟后再试。'); return; }
      const body = await readBody(req);
      const form = new URLSearchParams(body);
      const account = (form.get('account') || '').trim();
      const passwd = form.get('passwd') || '';
      const otp = (form.get('otp') || '').trim();
      if (!account || !passwd) { serveLogin(res, req, '请输入 DSM 用户名和密码。'); return; }
      const result = await dsmLogin(account, passwd, otp);
      if (!result.ok) { logFailure(ip); serveLogin(res, req, result.error); return; }
      failures.delete(ip);
      const secure = req.headers['x-forwarded-proto'] === 'https';
      res.writeHead(302, { 'Set-Cookie': cookieHeader(issueSession(account), secure), 'Location': '/' });
      res.end();
      return;
    }
    const session = getSession(req);
    if (!session) {
      // Official DSM apps share the DSM session cookie (id) and SynoToken.
      // Reuse that session instead of asking the user for a second login.
      if (req.method === 'GET' && (url.pathname === '/' || req.headers.accept?.includes('text/html'))) {
        const sso = await validateDsmSession(req);
        if (sso) { ssoRedirect(res, req, sso.user); return; }
      }
      if (route === '/' || req.headers.accept?.includes('text/html')) serveLogin(res, req);
      else { res.writeHead(401, { 'Content-Type': 'text/plain; charset=utf-8' }); res.end('login required'); }
      return;
    }
    proxyHttp(req, res);
  } catch (e) {
    log('request failed:', e.stack || e.message);
    if (!res.headersSent) { res.writeHead(500, { 'Content-Type': 'text/plain; charset=utf-8' }); res.end('gateway error'); }
  }
});

server.on('upgrade', (req, socket, head) => {
  try {
    if (!remoteAllowed(req) || !getSession(req) || !dshCookie) { socket.end('HTTP/1.1 401 Unauthorized\r\n\r\n'); return; }
    const headers = Object.assign({}, req.headers);
    headers.host = `127.0.0.1:${DASH_PORT}`;
    headers.cookie = dshCookie;
    if (headers.origin) headers.origin = `http://127.0.0.1:${DASH_PORT}`;
    if (headers.referer) headers.referer = String(headers.referer).replace(/^https?:\/\/[^/]+/, `http://127.0.0.1:${DASH_PORT}`);
    const up = http.request({ hostname: '127.0.0.1', port: DASH_PORT, path: req.url, method: 'GET', headers });
    up.on('upgrade', (ur, upSocket, upHead) => {
      socket.write(`HTTP/1.1 101 Switching Protocols\r\n`);
      for (let i = 0; i < ur.rawHeaders.length; i += 2) socket.write(`${ur.rawHeaders[i]}: ${ur.rawHeaders[i + 1]}\r\n`);
      socket.write('\r\n');
      if (upHead && upHead.length) socket.write(upHead);
      upSocket.pipe(socket);
      socket.pipe(upSocket);
      upSocket.on('error', () => socket.destroy());
      socket.on('error', () => upSocket.destroy());
    });
    up.on('error', () => socket.destroy());
    up.end();
  } catch (_) {
    socket.destroy();
  }
});

secret = readSecret();
if (!Number.isInteger(DASH_PORT) || !Number.isInteger(GATEWAY_PORT) || DASH_PORT < 1 || GATEWAY_PORT < 1) {
  log('invalid port configuration');
  process.exit(1);
}
server.listen(GATEWAY_PORT, GATEWAY_BIND, () => log(`gateway listening on ${GATEWAY_BIND}:${GATEWAY_PORT} -> 127.0.0.1:${DASH_PORT} (prefix ${URL_PREFIX || '/'})`));
refreshDshCookie();
setInterval(refreshDshCookie, 30 * 1000).unref();
process.on('SIGTERM', () => server.close(() => process.exit(0)));
process.on('SIGINT', () => server.close(() => process.exit(0)));
