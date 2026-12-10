/* Podcast backend (Cloudflare Worker + D1).
   Public:  POST /e  /subscribe  /unsubscribe      (called by the listener's browser)
   Private: POST /notify   (Bearer NOTIFY_TOKEN, called by the GitHub Action)
            GET  /stats    (Bearer ADMIN_TOKEN,  called by manager.html)
   No IP addresses or user-agent strings are stored. Country comes from Cloudflare's
   edge header; browser and OS are reduced to a short label on arrival. */

const CORS = {
  'Access-Control-Allow-Origin': '*',
  'Access-Control-Allow-Methods': 'GET, POST, OPTIONS',
  'Access-Control-Allow-Headers': 'Authorization, Content-Type',
  'Access-Control-Max-Age': '86400'
};
const json = (obj, status = 200) =>
  new Response(JSON.stringify(obj), { status, headers: { 'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'no-store', ...CORS } });
const empty = (status = 204) => new Response(null, { status, headers: CORS });

const BATCH = 35;                       // pushes per /notify call (free plan allows 50 subrequests)
const RECENT_DAYS = 14;                 // older episodes added later are recorded but not announced
const PUSH_HOSTS = ['fcm.googleapis.com', 'push.services.mozilla.com', 'push.apple.com', 'notify.windows.com'];

/* ---------- small helpers ---------- */
const str = (v, max) => (typeof v === 'string' && v.length > 0 && v.length <= max ? v : '');
const num = (v) => (typeof v === 'number' && isFinite(v) ? v : 0);
const clamp = (v, lo, hi) => Math.min(hi, Math.max(lo, v));
const utcDay = (ms) => new Date(ms).toISOString().slice(0, 10);
async function readJson(request) {
  try { const t = await request.text(); if (t.length > 20000) return null; const j = JSON.parse(t); return j && typeof j === 'object' ? j : null; }
  catch (e) { return null; }
}
async function authOk(request, secret) {
  if (!secret) return false;
  const m = /^Bearer\s+(.+)$/i.exec(request.headers.get('Authorization') || '');
  if (!m) return false;
  const enc = new TextEncoder();
  const [a, b] = await Promise.all([crypto.subtle.digest('SHA-256', enc.encode(m[1])), crypto.subtle.digest('SHA-256', enc.encode(secret))]);
  const x = new Uint8Array(a), y = new Uint8Array(b);
  let d = 0; for (let i = 0; i < 32; i++) d |= x[i] ^ y[i];
  return d === 0;
}
function parseUA(ua) {
  ua = ua || '';
  let os = 'Other';
  if (/iPhone|iPad|iPod/.test(ua)) os = 'iOS';
  else if (/Android/.test(ua)) os = 'Android';
  else if (/CrOS/.test(ua)) os = 'ChromeOS';
  else if (/Windows/.test(ua)) os = 'Windows';
  else if (/Mac OS X|Macintosh/.test(ua)) os = 'macOS';
  else if (/Linux/.test(ua)) os = 'Linux';
  let browser = 'Other';
  if (/Edg\//.test(ua)) browser = 'Edge';
  else if (/OPR\/|Opera/.test(ua)) browser = 'Opera';
  else if (/SamsungBrowser/.test(ua)) browser = 'Samsung Internet';
  else if (/Firefox\/|FxiOS/.test(ua)) browser = 'Firefox';
  else if (/Chrome\/|CriOS/.test(ua)) browser = 'Chrome';
  else if (/Safari\//.test(ua)) browser = 'Safari';
  return { os, browser };
}
// Cloudflare's own codes: XX = unknown, T1 = Tor. Both are stored as unknown.
function countryOf(request) {
  const c = request.cf && request.cf.country;
  return typeof c === 'string' && /^[A-Z]{2}$/.test(c) && c !== 'XX' ? c : null;
}
function pushEndpointOk(u) {
  try {
    const x = new URL(u);
    return x.protocol === 'https:' && u.length <= 1000 && PUSH_HOSTS.some((h) => x.hostname === h || x.hostname.endsWith('.' + h));
  } catch (e) { return false; }
}

/* ---------- listening events ---------- */
async function onEvent(request, env) {
  const b = await readJson(request);
  if (!b) return json({ error: 'bad request' }, 400);
  const lid = str(b.lid, 64), sid = str(b.sid, 64), ep = str(b.ep, 160);
  if (!lid || !sid || !ep) return json({ error: 'missing fields' }, 400);
  const now = Date.now();
  const ua = parseUA(request.headers.get('User-Agent'));
  const country = countryOf(request);
  await env.DB.prepare(
    'INSERT INTO listens (ts, day, lid, sid, ep, sec, started, completed, pos, dur, country, os, browser, installed) VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?)'
  ).bind(now, utcDay(now), lid, sid, ep, clamp(num(b.sec), 0, 120), b.start ? 1 : 0, b.done ? 1 : 0,
    clamp(num(b.pos), 0, 86400), clamp(num(b.dur), 0, 86400), country, ua.os, ua.browser, b.app ? 1 : 0).run();
  return empty();
}

/* ---------- notification subscriptions ---------- */
async function onSubscribe(request, env) {
  const b = await readJson(request);
  const endpoint = b && str(b.endpoint, 1000);
  if (!endpoint || !pushEndpointOk(endpoint)) return json({ error: 'unsupported push service' }, 400);
  const keys = b.keys || {};
  const now = Date.now();
  const ua = parseUA(request.headers.get('User-Agent'));
  const country = countryOf(request);
  await env.DB.prepare(
    `INSERT INTO subs (endpoint, p256dh, auth, created, day, country, os, active, removed_day) VALUES (?,?,?,?,?,?,?,1,NULL)
     ON CONFLICT(endpoint) DO UPDATE SET active = 1, removed_day = NULL, p256dh = excluded.p256dh, auth = excluded.auth`
  ).bind(endpoint, str(keys.p256dh, 200) || null, str(keys.auth, 100) || null, now, utcDay(now), country, ua.os).run();
  return json({ ok: true });
}
async function onUnsubscribe(request, env) {
  const b = await readJson(request);
  const endpoint = b && str(b.endpoint, 1000);
  if (!endpoint) return json({ error: 'bad request' }, 400);
  await env.DB.prepare('UPDATE subs SET active = 0, removed_day = ? WHERE endpoint = ? AND active = 1').bind(utcDay(Date.now()), endpoint).run();
  return json({ ok: true });
}

/* ---------- Web Push (VAPID, no payload: the service worker looks up the newest episode itself) ---------- */
const b64u = (buf) => {
  const a = new Uint8Array(buf); let s = '';
  for (let i = 0; i < a.length; i++) s += String.fromCharCode(a[i]);
  return btoa(s).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
};
const unb64u = (s) => Uint8Array.from(atob(s.replace(/-/g, '+').replace(/_/g, '/')), (c) => c.charCodeAt(0));
let vapid = null;
async function getVapid(env) {
  if (vapid) return vapid;
  const jwk = JSON.parse(env.VAPID_PRIVATE_JWK);
  const key = await crypto.subtle.importKey('jwk', { kty: jwk.kty, crv: jwk.crv, x: jwk.x, y: jwk.y, d: jwk.d }, { name: 'ECDSA', namedCurve: 'P-256' }, false, ['sign']);
  const pub = new Uint8Array(65); pub[0] = 4; pub.set(unb64u(jwk.x), 1); pub.set(unb64u(jwk.y), 33);
  vapid = { key, pub: b64u(pub) };
  return vapid;
}
async function vapidJwt(aud, env) {
  const { key } = await getVapid(env);
  const enc = new TextEncoder();
  const head = b64u(enc.encode(JSON.stringify({ typ: 'JWT', alg: 'ES256' })));
  const claims = b64u(enc.encode(JSON.stringify({ aud, exp: Math.floor(Date.now() / 1000) + 12 * 3600, sub: env.VAPID_SUBJECT })));
  const sig = await crypto.subtle.sign({ name: 'ECDSA', hash: 'SHA-256' }, key, enc.encode(head + '.' + claims));
  return head + '.' + claims + '.' + b64u(sig);
}
async function sendPush(endpoint, env, jwts) {
  const aud = new URL(endpoint).origin;
  if (!jwts.has(aud)) jwts.set(aud, await vapidJwt(aud, env));
  const { pub } = await getVapid(env);
  const res = await fetch(endpoint, { method: 'POST', headers: { Authorization: 'vapid t=' + jwts.get(aud) + ', k=' + pub, TTL: '86400', Urgency: 'normal' } });
  return res.status;
}

async function onNotify(request, env) {
  if (!(await authOk(request, env.NOTIFY_TOKEN))) return json({ error: 'unauthorized' }, 401);
  if (!env.VAPID_PRIVATE_JWK) return json({ error: 'VAPID_PRIVATE_JWK is not set' }, 500);
  const b = (await readJson(request)) || {};
  const cursor = Math.max(0, parseInt(b.cursor, 10) || 0);
  const force = !!b.force;

  if (cursor === 0) {
    // Decide whether anything is genuinely new. The announced table is the source of truth.
    const eps = (Array.isArray(b.episodes) ? b.episodes : []).map((e) => ({ id: str(e && e.id, 160), date: str(e && e.date, 40) })).filter((e) => e.id).slice(0, 500);
    if (!eps.length) return json({ error: 'no episodes given' }, 400);
    const known = new Set(((await env.DB.prepare('SELECT ep FROM announced').all()).results || []).map((r) => r.ep));
    const fresh = eps.filter((e) => !known.has(e.id));
    const baseline = known.size === 0 && !force;                       // first ever run: remember, don't announce
    const cutoff = utcDay(Date.now() - RECENT_DAYS * 86400000);
    const worthy = fresh.filter((e) => !e.date || e.date >= cutoff);
    const toSend = force ? eps.length > 0 : (!baseline && worthy.length > 0);
    if (fresh.length) {
      await env.DB.batch(fresh.map((e) => env.DB.prepare('INSERT OR IGNORE INTO announced (ep, ts, silent) VALUES (?,?,?)')
        .bind(e.id, Date.now(), baseline || !(worthy.includes(e) || force) ? 1 : 0)));
    }
    if (!toSend) return json({ ok: true, sent: 0, next: null, note: baseline ? 'baseline recorded, nobody notified' : fresh.length ? 'new episodes were older than ' + RECENT_DAYS + ' days, nobody notified' : 'nothing new' });
  }

  const rows = ((await env.DB.prepare('SELECT rowid AS rid, endpoint FROM subs WHERE active = 1 AND rowid > ? ORDER BY rowid LIMIT ?').bind(cursor, BATCH).all()).results) || [];
  const jwts = new Map();
  const codes = await Promise.all(rows.map((r) => sendPush(r.endpoint, env, jwts).catch(() => 0)));
  let sent = 0, gone = 0, failed = 0; const dead = [];
  codes.forEach((c, i) => { if (c >= 200 && c < 300) sent++; else if (c === 404 || c === 410) { gone++; dead.push(rows[i].endpoint); } else failed++; });
  if (dead.length) await env.DB.batch(dead.map((e) => env.DB.prepare('UPDATE subs SET active = 0, removed_day = ? WHERE endpoint = ?').bind(utcDay(Date.now()), e)));
  return json({ ok: true, sent, gone, failed, next: rows.length === BATCH ? rows[rows.length - 1].rid : null });
}

/* ---------- stats for manager.html ---------- */
async function onStats(request, env, url) {
  if (!(await authOk(request, env.ADMIN_TOKEN))) return json({ error: 'unauthorized' }, 401);
  const dParam = parseInt(url.searchParams.get('days'), 10);
  const days = isNaN(dParam) ? 28 : clamp(dParam, 0, 3650);              // 0 = all time
  const today = utcDay(Date.now());
  const from = days ? utcDay(Date.now() - (days - 1) * 86400000) : '0000-00-00';
  const prevFrom = days ? utcDay(Date.now() - (2 * days - 1) * 86400000) : null;
  const q = (sql, ...a) => env.DB.prepare(sql).bind(...a);
  const totalsSql = 'SELECT COALESCE(SUM(started),0) plays, COUNT(DISTINCT CASE WHEN sec > 0 OR started = 1 THEN lid END) listeners, COALESCE(SUM(sec),0) secs, COALESCE(SUM(completed),0) completes FROM listens WHERE day >= ? AND day <= ?';
  const by = (col) => q(`SELECT COALESCE(${col}, 'Unknown') k, COUNT(DISTINCT lid) v FROM listens WHERE day >= ? GROUP BY k ORDER BY v DESC LIMIT 15`, from);
  const res = await env.DB.batch([
    q(totalsSql, from, today),                                                                                                          // 0 totals
    prevFrom ? q(totalsSql, prevFrom, utcDay(Date.now() - days * 86400000)) : q(totalsSql, '9999', '0000'),                              // 1 previous period
    q('SELECT day, COALESCE(SUM(started),0) plays, COUNT(DISTINCT lid) listeners, COALESCE(SUM(sec),0) secs FROM listens WHERE day >= ? GROUP BY day ORDER BY day', from), // 2 daily
    q('SELECT ep, COALESCE(SUM(started),0) plays, COUNT(DISTINCT lid) listeners, COALESCE(SUM(sec),0) secs, COALESCE(SUM(completed),0) completes FROM listens WHERE day >= ? GROUP BY ep', from), // 3 episodes
    q('SELECT ep, MAX(pos) mp, MAX(dur) d FROM listens WHERE day >= ? GROUP BY sid, ep LIMIT 50000', from),                              // 4 sessions (retention)
    by('country'), by('os'), by('browser'),                                                                                              // 5,6,7
    q('SELECT installed k, COUNT(DISTINCT lid) v FROM listens WHERE day >= ? GROUP BY installed', from),                                 // 8
    q('SELECT COUNT(*) n FROM (SELECT lid, MIN(day) f FROM listens GROUP BY lid HAVING f >= ?)', from),                                  // 9 new listeners
    q('SELECT COUNT(*) n FROM subs WHERE active = 1'),                                                                                   // 10
    q('SELECT day, COUNT(*) n FROM subs WHERE day >= ? GROUP BY day ORDER BY day', from),                                                // 11 added
    q('SELECT removed_day day, COUNT(*) n FROM subs WHERE removed_day >= ? GROUP BY removed_day ORDER BY removed_day', from),            // 12 removed
    q('SELECT MIN(day) d FROM listens')                                                                                                  // 13 first data day
  ]);
  const rows = (i) => res[i].results || [];
  const tot = (r) => ({ plays: r.plays || 0, listeners: r.listeners || 0, hours: (r.secs || 0) / 3600, completes: r.completes || 0 });
  const reach = {};
  rows(4).forEach((s) => {
    if (!(s.d > 0)) return;
    const r = reach[s.ep] || (reach[s.ep] = { n: 0, b: new Array(10).fill(0) });
    const f = Math.min(1, s.mp / s.d); r.n++;
    for (let i = 0; i < 10; i++) if (f >= (i + 1) / 10 - 1e-9) r.b[i]++;           // reached at least (i+1)*10 %
  });
  return json({
    generated: Date.now(), days, from: days ? from : (rows(13)[0] && rows(13)[0].d) || today, to: today,
    totals: tot(rows(0)[0] || {}), previous: days ? tot(rows(1)[0] || {}) : null,
    daily: rows(2).map((r) => ({ day: r.day, plays: r.plays, listeners: r.listeners, hours: r.secs / 3600 })),
    episodes: rows(3).map((r) => ({
      id: r.ep, plays: r.plays, listeners: r.listeners, hours: r.secs / 3600, completes: r.completes,
      sessions: (reach[r.ep] && reach[r.ep].n) || 0, retention: reach[r.ep] ? reach[r.ep].b.map((c) => c / reach[r.ep].n) : null
    })),
    audience: {
      countries: rows(5), os: rows(6), browsers: rows(7),
      installed: { app: (rows(8).find((r) => r.k === 1) || {}).v || 0, web: (rows(8).find((r) => r.k === 0) || {}).v || 0 },
      newListeners: (rows(9)[0] || {}).n || 0
    },
    subscribers: { total: (rows(10)[0] || {}).n || 0, added: rows(11), removed: rows(12) }
  });
}

export default {
  async fetch(request, env) {
    if (request.method === 'OPTIONS') return empty();
    const url = new URL(request.url);
    try {
      if (request.method === 'POST') {
        if (url.pathname === '/e') return await onEvent(request, env);
        if (url.pathname === '/subscribe') return await onSubscribe(request, env);
        if (url.pathname === '/unsubscribe') return await onUnsubscribe(request, env);
        if (url.pathname === '/notify') return await onNotify(request, env);
      }
      if (request.method === 'GET') {
        if (url.pathname === '/stats') return await onStats(request, env, url);
        if (url.pathname === '/') return json({ ok: true });
      }
      return json({ error: 'not found' }, 404);
    } catch (e) {
      return json({ error: 'server error' }, 500);
    }
  }
};
