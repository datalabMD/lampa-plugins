import { readFileSync } from 'node:fs';
import { timingSafeEqual, createHash } from 'node:crypto';

// Opt-in TV console relay. Bounded so it can never load the proxy:
// in-memory ring only, small bodies, one batch per device per interval.
export const LIMITS = Object.freeze({
  bodyBytes: 16 * 1024,
  batchEntries: 50,
  messageChars: 500,
  ringEntries: 500,
  ringChars: 256 * 1024,
  intervalMs: 5000,
  trackedClients: 64
});

const LEVELS = new Set(['log', 'warn', 'error', 'event']);

function originFrom(value) {
  try {
    const url = new URL(value);
    if (url.protocol !== 'https:' || url.username || url.password || url.pathname !== '/' || url.search || url.hash) return '';
    return url.origin;
  } catch { return ''; }
}

function digest(value) { return createHash('sha256').update(String(value)).digest(); }

function clean(value, max) {
  return String(value == null ? '' : value).replace(/[\u0000-\u0008\u000b-\u001f\u007f]/g, ' ').slice(0, max);
}

export function createTvLog(env = {}, now = () => Date.now()) {
  const key = String(env.TV_LOG_KEY || '');
  const publicOrigin = originFrom(env.TV_LOG_ORIGIN || env.TORRSERVE_GATEWAY_ORIGIN || '');
  const enabled = key.length >= 16 && !!publicOrigin;
  const keyDigest = digest(key);
  const ring = [];
  const lastSeen = new Map();
  let ringChars = 0, seq = 0, dropped = 0;

  function authorized(req) {
    const given = String(req.headers['x-tv-log-key'] || req.query?.key || '');
    return given.length > 0 && timingSafeEqual(digest(given), keyDigest);
  }

  function admit(client) {
    const t = now();
    const last = lastSeen.get(client);
    if (last !== undefined && t - last < LIMITS.intervalMs) return false;
    lastSeen.delete(client);
    lastSeen.set(client, t);
    while (lastSeen.size > LIMITS.trackedClients) lastSeen.delete(lastSeen.keys().next().value);
    return true;
  }

  function push(entry) {
    ring.push(entry);
    ringChars += entry.m.length;
    while (ring.length > LIMITS.ringEntries || ringChars > LIMITS.ringChars) {
      ringChars -= ring.shift().m.length;
      dropped++;
    }
  }

  function receive(req, res) {
    const body = Buffer.isBuffer(req.body) ? req.body : Buffer.alloc(0);
    if (!body.length || body.length > LIMITS.bodyBytes) return res.status(413).end();
    let data;
    try { data = JSON.parse(body.toString('utf8')); } catch { return res.status(400).end(); }
    const device = clean(data && data.d, 32).replace(/[^\w.-]/g, '') || 'unknown';
    const ip = String(req.ip || '');
    if (!admit(ip + '|' + device)) return res.status(429).set('Retry-After', String(LIMITS.intervalMs / 1000)).end();
    const entries = Array.isArray(data.e) ? data.e.slice(0, LIMITS.batchEntries) : [];
    const received = new Date(now()).toISOString();
    for (const raw of entries) {
      if (!raw || typeof raw !== 'object') continue;
      const level = LEVELS.has(raw.l) ? raw.l : 'log';
      const count = Math.min(1e6, Math.max(1, Math.floor(Number(raw.n) || 1)));
      push({ s: ++seq, r: received, t: Number(raw.t) || 0, d: device, l: level, n: count, m: clean(raw.m, LIMITS.messageChars) });
    }
    res.status(204).end();
  }

  function read(req, res) {
    if (!authorized(req)) return res.status(404).end();
    if (req.query.clear === '1') { ring.length = 0; ringChars = 0; return res.json({ ok: true, cleared: true }); }
    const since = Number(req.query.since) || 0;
    const device = req.query.device ? String(req.query.device) : '';
    const entries = ring.filter(e => e.s > since && (!device || e.d === device));
    res.set('Cache-Control', 'no-store').json({ ok: true, seq, dropped, size: ring.length, entries });
  }

  return {
    enabled,
    handler(req, res, next) {
      if (!enabled) return res.status(404).end();
      if (req.path !== '/') return next();
      if (req.method === 'POST') return receive(req, res);
      if (req.method === 'GET') return read(req, res);
      res.status(405).end();
    },
    // Oversized or unreadable bodies: answer briefly instead of logging a stack trace.
    errorHandler(err, req, res, next) {
      if (res.headersSent) return next(err);
      res.status(err && err.status >= 400 && err.status < 500 ? err.status : 400).end();
    },
    renderAddon() {
      if (!enabled) return '';
      return readFileSync(new URL('./tv-log-addon.js', import.meta.url), 'utf8')
        .replace('__TV_LOG_ENDPOINT_JSON__', JSON.stringify(publicOrigin + '/debug/tv-log'));
    },
    stats() { return { size: ring.length, chars: ringChars, seq, dropped }; }
  };
}
