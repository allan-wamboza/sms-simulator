'use strict';

/**
 * SMS Simulator / Gateway
 * - Zero dependencies (Node.js built-ins only)
 * - Gateway API protected by HTTP Basic auth OR API key
 * - Messages stored as JSON Lines in a plain text file
 * - Recipient inbox page (/inbox) and admin page (/admin)
 */

const http = require('http');
const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const { URL } = require('url');

// ---------------------------------------------------------------------------
// Configuration (config.json, overridable via environment variables)
// ---------------------------------------------------------------------------
const ROOT = __dirname;
const config = JSON.parse(fs.readFileSync(path.join(ROOT, 'config.json'), 'utf8'));

const PORT = Number(process.env.PORT || config.port || 8090);
const HOST = process.env.HOST || config.host || '0.0.0.0';
const STORAGE_FILE = path.resolve(ROOT, process.env.STORAGE_FILE || config.storageFile || 'data/messages.txt');
const DEFAULT_SENDER = config.defaultSender || 'SIMULATOR';

const basicUsers = [...(config.auth?.basic || [])];
const apiKeys = [...(config.auth?.apiKeys || [])];
if (process.env.BASIC_USER && process.env.BASIC_PASS) {
  basicUsers.push({ username: process.env.BASIC_USER, password: process.env.BASIC_PASS });
}
if (process.env.API_KEY) apiKeys.push({ name: 'env', key: process.env.API_KEY });

const API_KEY_HEADERS = (config.auth?.apiKeyHeaders || ['x-api-key']).map((h) => h.toLowerCase());
const API_KEY_QUERY = config.auth?.apiKeyQueryParams || ['api_key'];
const RECIPIENTS = config.recipients || [];

fs.mkdirSync(path.dirname(STORAGE_FILE), { recursive: true });
if (!fs.existsSync(STORAGE_FILE)) fs.writeFileSync(STORAGE_FILE, '');

// ---------------------------------------------------------------------------
// Storage: one JSON object per line in a text file
// ---------------------------------------------------------------------------
function readMessages() {
  const raw = fs.readFileSync(STORAGE_FILE, 'utf8');
  const out = [];
  for (const line of raw.split(/\r?\n/)) {
    if (!line.trim()) continue;
    try { out.push(JSON.parse(line)); } catch { /* skip corrupt line */ }
  }
  return out;
}

function appendMessages(msgs) {
  fs.appendFileSync(STORAGE_FILE, msgs.map((m) => JSON.stringify(m)).join('\n') + '\n');
}

function rewriteMessages(msgs) {
  fs.writeFileSync(STORAGE_FILE, msgs.map((m) => JSON.stringify(m)).join('\n') + (msgs.length ? '\n' : ''));
}

// ---------------------------------------------------------------------------
// Helpers
// ---------------------------------------------------------------------------

/** Normalise phone numbers so "0911000001", "+251 911 000 001" and "251911000001" match. */
function normalizePhone(p) {
  let d = String(p || '').replace(/\D/g, '');
  if (d.startsWith('00')) d = d.slice(2);
  if (d.length === 10 && d.startsWith('0')) d = '251' + d.slice(1); // Ethiopian local format
  if (d.length === 9 && /^[79]/.test(d)) d = '251' + d;              // 9XXXXXXXX
  return d;
}

function safeEqual(a, b) {
  const ba = Buffer.from(String(a));
  const bb = Buffer.from(String(b));
  return ba.length === bb.length && crypto.timingSafeEqual(ba, bb);
}

function send(res, status, body, headers = {}) {
  const isObj = typeof body === 'object' && !Buffer.isBuffer(body);
  res.writeHead(status, {
    'Content-Type': isObj ? 'application/json' : 'text/plain; charset=utf-8',
    'Access-Control-Allow-Origin': '*',
    ...headers,
  });
  res.end(isObj ? JSON.stringify(body, null, 2) : body);
}

function readBody(req, limit = 1024 * 1024) {
  return new Promise((resolve, reject) => {
    let size = 0;
    const chunks = [];
    req.on('data', (c) => {
      size += c.length;
      if (size > limit) { reject(new Error('Payload too large')); req.destroy(); return; }
      chunks.push(c);
    });
    req.on('end', () => resolve(Buffer.concat(chunks).toString('utf8')));
    req.on('error', reject);
  });
}

function parseBody(raw, contentType = '') {
  if (!raw) return {};
  const ct = contentType.toLowerCase();
  if (ct.includes('application/json') || /^\s*[{[]/.test(raw)) {
    try { return JSON.parse(raw); } catch { throw new Error('Invalid JSON body'); }
  }
  if (ct.includes('text/plain')) return { message: raw };
  if (ct.includes('application/x-www-form-urlencoded') || (!ct && raw.includes('='))) {
    return Object.fromEntries(new URLSearchParams(raw));
  }
  // text/plain: treat the whole body as the message text
  return { message: raw };
}

/** Pick the first present field among a list of aliases (case-insensitive, supports nested "a.b"). */
function pick(obj, aliases) {
  if (!obj || typeof obj !== 'object') return undefined;
  const lowerMap = {};
  for (const k of Object.keys(obj)) lowerMap[k.toLowerCase()] = obj[k];
  for (const a of aliases) {
    if (a.includes('.')) {
      const v = a.split('.').reduce((o, k) => (o && typeof o === 'object' ? o[k] : undefined), obj);
      if (v !== undefined && v !== null && v !== '') return v;
    } else {
      const v = lowerMap[a.toLowerCase()];
      if (v !== undefined && v !== null && v !== '') return v;
    }
  }
  return undefined;
}

const TO_ALIASES = ['to', 'mobile', 'msisdn', 'phone', 'phoneNumber', 'recipient', 'recipients',
  'destination', 'destinationAddress', 'number', 'receiver', 'mobileNumber', 'outboundSMSMessageRequest.address'];
const BODY_ALIASES = ['body', 'message', 'text', 'content', 'msg', 'sms', 'messageText',
  'outboundSMSMessageRequest.outboundSMSTextMessage.message'];
const FROM_ALIASES = ['from', 'sender', 'senderId', 'senderAddress', 'source', 'originator',
  'outboundSMSMessageRequest.senderAddress'];

function toList(v) {
  if (Array.isArray(v)) return v.flatMap(toList);
  return String(v).split(/[,;]/).map((s) => s.trim().replace(/^tel:/i, '')).filter(Boolean);
}

// ---------------------------------------------------------------------------
// Authentication: Basic OR API key
// ---------------------------------------------------------------------------
function authenticate(req, url) {
  // API key (header)
  for (const h of API_KEY_HEADERS) {
    const v = req.headers[h];
    if (v) {
      const k = apiKeys.find((x) => safeEqual(x.key, v));
      return k ? { ok: true, method: 'apikey', principal: k.name } : { ok: false, reason: 'Invalid API key' };
    }
  }
  // API key (query string)
  for (const q of API_KEY_QUERY) {
    const v = url.searchParams.get(q);
    if (v) {
      const k = apiKeys.find((x) => safeEqual(x.key, v));
      return k ? { ok: true, method: 'apikey', principal: k.name } : { ok: false, reason: 'Invalid API key' };
    }
  }
  // Authorization header: Basic, or "ApiKey <key>" / "Bearer <key>"
  const auth = req.headers.authorization || '';
  const [scheme, cred] = auth.split(' ');
  if (/^basic$/i.test(scheme) && cred) {
    const decoded = Buffer.from(cred, 'base64').toString('utf8');
    const idx = decoded.indexOf(':');
    const user = decoded.slice(0, idx);
    const pass = decoded.slice(idx + 1);
    const u = basicUsers.find((x) => safeEqual(x.username, user) && safeEqual(x.password, pass));
    return u ? { ok: true, method: 'basic', principal: u.username } : { ok: false, reason: 'Invalid username or password' };
  }
  if (/^(apikey|bearer)$/i.test(scheme) && cred) {
    const k = apiKeys.find((x) => safeEqual(x.key, cred));
    return k ? { ok: true, method: 'apikey', principal: k.name } : { ok: false, reason: 'Invalid API key' };
  }
  return { ok: false, reason: 'Missing credentials (use HTTP Basic auth or an API key)' };
}

function requireAuth(req, res, url) {
  const a = authenticate(req, url);
  if (!a.ok) {
    send(res, 401, { error: 'unauthorized', message: a.reason },
      { 'WWW-Authenticate': 'Basic realm="SMS Simulator"' });
    return null;
  }
  return a;
}

// ---------------------------------------------------------------------------
// Core: send SMS
// ---------------------------------------------------------------------------
async function handleSend(req, res, url, auth) {
  let payload = {};
  if (req.method !== 'GET') {
    try {
      payload = parseBody(await readBody(req), req.headers['content-type']);
    } catch (e) {
      return send(res, 400, { error: 'bad_request', message: e.message });
    }
  }
  // Query-string params are merged in (body wins), so GET-style gateways work too.
  const query = Object.fromEntries(url.searchParams);
  for (const q of API_KEY_QUERY) delete query[q];
  const merged = { ...query, ...(Array.isArray(payload) ? {} : payload) };

  const toRaw = pick(merged, TO_ALIASES);
  const body = pick(merged, BODY_ALIASES);
  const from = pick(merged, FROM_ALIASES) || DEFAULT_SENDER;

  const recipients = toRaw !== undefined ? toList(toRaw) : [];
  if (!recipients.length || body === undefined) {
    return send(res, 400, {
      error: 'bad_request',
      message: 'Both a recipient and a message body are required',
      acceptedRecipientFields: TO_ALIASES,
      acceptedBodyFields: BODY_ALIASES,
      received: merged,
    });
  }

  const now = new Date().toISOString();
  const msgs = recipients.map((to) => ({
    id: crypto.randomUUID(),
    to,
    toNormalized: normalizePhone(to),
    from: String(from),
    body: typeof body === 'string' ? body : JSON.stringify(body),
    status: 'DELIVERED',
    timestamp: now,
    auth: { method: auth.method, principal: auth.principal },
    client: req.socket.remoteAddress,
    userAgent: req.headers['user-agent'] || '',
    endpoint: `${req.method} ${url.pathname}`,
  }));
  appendMessages(msgs);

  for (const m of msgs) {
    console.log(`[${now}] SMS ${m.id} ${m.from} -> ${m.to} via ${auth.method}(${auth.principal}): ${m.body.slice(0, 80)}`);
  }

  return send(res, 201, {
    status: 'accepted',
    count: msgs.length,
    messages: msgs.map(({ id, to, from: f, status, timestamp }) => ({ id, to, from: f, status, timestamp })),
  });
}

// ---------------------------------------------------------------------------
// Message queries
// ---------------------------------------------------------------------------
function filterMessages(url) {
  let msgs = readMessages();
  const phone = url.searchParams.get('phone') || url.searchParams.get('to');
  if (phone) {
    const n = normalizePhone(phone);
    msgs = msgs.filter((m) => (m.toNormalized || normalizePhone(m.to)) === n);
  }
  const q = url.searchParams.get('q');
  if (q) {
    const s = q.toLowerCase();
    msgs = msgs.filter((m) => [m.to, m.from, m.body].some((v) => String(v).toLowerCase().includes(s)));
  }
  msgs.sort((a, b) => (a.timestamp < b.timestamp ? 1 : -1));
  const limit = Number(url.searchParams.get('limit') || 0);
  return limit > 0 ? msgs.slice(0, limit) : msgs;
}

function deleteById(res, rawId) {
  const id = decodeURIComponent(rawId);
  const all = readMessages();
  const rest = all.filter((x) => x.id !== id);
  if (rest.length === all.length) return send(res, 404, { error: 'not_found', id });
  rewriteMessages(rest);
  return send(res, 200, { status: 'deleted', id });
}

function stats() {
  const msgs = readMessages();
  const known = new Set(RECIPIENTS.map((r) => normalizePhone(r.phone)));
  return {
    total: msgs.length,
    toKnownRecipients: msgs.filter((m) => known.has(m.toNormalized)).length,
    toUnknownNumbers: msgs.filter((m) => !known.has(m.toNormalized)).length,
    perRecipient: RECIPIENTS.map((r) => ({
      ...r,
      count: msgs.filter((m) => m.toNormalized === normalizePhone(r.phone)).length,
    })),
  };
}

// ---------------------------------------------------------------------------
// Static pages
// ---------------------------------------------------------------------------
const PUBLIC = path.join(ROOT, 'public');
const MIME = { '.html': 'text/html; charset=utf-8', '.css': 'text/css', '.js': 'application/javascript' };

function serveStatic(res, file) {
  const p = path.join(PUBLIC, file);
  if (!p.startsWith(PUBLIC) || !fs.existsSync(p)) return send(res, 404, { error: 'not_found' });
  res.writeHead(200, { 'Content-Type': MIME[path.extname(p)] || 'application/octet-stream' });
  fs.createReadStream(p).pipe(res);
}

// ---------------------------------------------------------------------------
// Router
// ---------------------------------------------------------------------------
const SEND_PATHS = new Set(['/api/sms/send', '/api/v1/sms/send', '/api/sms', '/sms/send', '/send']);

const server = http.createServer(async (req, res) => {
  const url = new URL(req.url, `http://${req.headers.host || 'localhost'}`);
  const p = url.pathname.replace(/\/+$/, '') || '/';

  try {
    if (req.method === 'OPTIONS') {
      return send(res, 204, '', {
        'Access-Control-Allow-Methods': 'GET,POST,DELETE,OPTIONS',
        'Access-Control-Allow-Headers': ['Authorization', 'Content-Type', ...API_KEY_HEADERS].join(','),
      });
    }

    // ---- Pages (open, for viewing) ----
    if (req.method === 'GET' && (p === '/' || p === '/index.html')) return serveStatic(res, 'index.html');
    if (req.method === 'GET' && p === '/inbox') return serveStatic(res, 'inbox.html');
    if (req.method === 'GET' && p === '/admin') return serveStatic(res, 'admin.html');
    if (req.method === 'GET' && p === '/health') return send(res, 200, { status: 'UP', time: new Date().toISOString() });

    // ---- UI data endpoints (unauthenticated, used by the pages) ----
    if (req.method === 'GET' && p === '/ui/recipients') return send(res, 200, RECIPIENTS);
    if (req.method === 'GET' && p === '/ui/messages') return send(res, 200, filterMessages(url));
    if (req.method === 'GET' && p === '/ui/stats') return send(res, 200, stats());
    if (req.method === 'DELETE' && p === '/ui/messages') { rewriteMessages([]); return send(res, 200, { status: 'cleared' }); }
    if (req.method === 'DELETE' && p.startsWith('/ui/messages/')) return deleteById(res, p.slice('/ui/messages/'.length));

    // ---- Gateway API (Basic or API key) ----
    if (p.startsWith('/api') || SEND_PATHS.has(p)) {
      const auth = requireAuth(req, res, url);
      if (!auth) return;

      if (SEND_PATHS.has(p) && (req.method === 'POST' || req.method === 'GET')) {
        return handleSend(req, res, url, auth);
      }
      if (req.method === 'GET' && p === '/api/messages') return send(res, 200, filterMessages(url));
      if (req.method === 'GET' && p.startsWith('/api/messages/')) {
        const id = decodeURIComponent(p.slice('/api/messages/'.length));
        const m = readMessages().find((x) => x.id === id);
        return m ? send(res, 200, m) : send(res, 404, { error: 'not_found', id });
      }
      if (req.method === 'DELETE' && p === '/api/messages') { rewriteMessages([]); return send(res, 200, { status: 'cleared' }); }
      if (req.method === 'DELETE' && p.startsWith('/api/messages/')) return deleteById(res, p.slice('/api/messages/'.length));
      if (req.method === 'GET' && p === '/api/recipients') return send(res, 200, RECIPIENTS);
      if (req.method === 'GET' && p === '/api/stats') return send(res, 200, stats());
      if (req.method === 'GET' && p === '/api/whoami') return send(res, 200, auth);
    }

    return send(res, 404, { error: 'not_found', path: p });
  } catch (e) {
    console.error(e);
    return send(res, 500, { error: 'internal_error', message: e.message });
  }
});

server.listen(PORT, HOST, () => {
  console.log(`SMS Simulator listening on http://${HOST === '0.0.0.0' ? 'localhost' : HOST}:${PORT}`);
  console.log(`  Inbox : http://localhost:${PORT}/inbox`);
  console.log(`  Admin : http://localhost:${PORT}/admin`);
  console.log(`  Send  : POST http://localhost:${PORT}/api/sms/send`);
  console.log(`  Store : ${STORAGE_FILE}`);
});
