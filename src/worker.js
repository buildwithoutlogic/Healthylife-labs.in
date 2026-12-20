// HealthyLife Labs: Cloudflare Worker (API) + static assets.
//
// /api/* runs here (wrangler.json: assets.run_worker_first). Everything else is served from
// dist/public by Cloudflare's static assets, with 404.html for unknown pages.
//
//   GET  /api/config                 public settings (online payment is always off)
//   POST /api/bookings               validate, price from the catalogue, save to D1 (pay offline)
//   POST /api/bookings/:id/cancel    cancel with booking ID + the mobile number it was booked with
//   POST /api/callback               "Get a call back" request, saved to D1
//
// Online payment is not offered: there is no /api/orders or /api/payments/verify, every booking is
// saved with payment_method 'pay_at_collection' and payment_status 'unpaid'.
// Request/response shapes match server/server.js so book.html and index.html work unchanged.

import CATALOGUE from './generated/catalogue.js';
import {
  validateBooking, validateCancel, validateCallback, slotTime, CALLBACK_KINDS
} from './lib/validate.js';
import { emailConfigured, notifyBooking, notifyCancellation, notifyCallback } from './lib/notify.js';

const MAX_BODY_BYTES = 50 * 1024;
const HOUR = 3600e3;
const CALLBACK_REPEAT_MS = 30 * 60e3;   // same number again within 30 min: not saved twice
const CANCEL_MISS_LIMIT = 8;            // wrong booking ID / mobile pairs per visitor...
const CANCEL_MISS_WINDOW = 15 * 60e3;   // ...per 15 minutes
const RATE_KEEP_MS = 2 * HOUR;          // rate_events older than this are deleted

const API_HEADERS = {
  'Content-Type': 'application/json; charset=utf-8',
  'Cache-Control': 'no-store',
  'X-Content-Type-Options': 'nosniff',
  'Referrer-Policy': 'strict-origin-when-cross-origin',
  'X-Frame-Options': 'DENY',
  'Content-Security-Policy': "default-src 'none'; frame-ancestors 'none'",
  'Cross-Origin-Resource-Policy': 'same-origin'
};
const json = (status, data, extra = {}) =>
  new Response(JSON.stringify(data), { status, headers: { ...API_HEADERS, ...extra } });

class HttpError extends Error {
  constructor(status, body) { super(body.error); this.status = status; this.body = body; }
}

const posInt = (v, d) => (/^\d+$/.test(String(v || '')) && +v > 0 ? +v : d);
const settings = env => ({
  brand: env.BRAND_NAME || 'HealthyLife labs.in',
  contactPhone: env.CONTACT_PHONE || '+91 72497 03817',
  bookingsPerHour: posInt(env.BOOKINGS_PER_HOUR, 10),
  callbacksPerHour: posInt(env.CALLBACKS_PER_HOUR, 5)
});

/* ---------------- Request helpers ---------------- */

// Same-site requests only: the API is used by this site's own pages. A browser on another site
// sends an Origin (and Sec-Fetch-Site) that does not match, and is refused.
function sameOrigin(request, url) {
  const origin = request.headers.get('Origin');
  if (origin && origin !== url.origin) return false;
  const site = request.headers.get('Sec-Fetch-Site');
  return !site || site === 'same-origin' || site === 'none';
}

async function readJson(request) {
  const type = (request.headers.get('Content-Type') || '').toLowerCase();
  if (!type.startsWith('application/json')) {
    throw new HttpError(415, { error: 'unsupported_media_type', message: 'Please send JSON.' });
  }
  const declared = Number(request.headers.get('Content-Length') || 0);
  if (declared > MAX_BODY_BYTES) throw new HttpError(413, { error: 'too_large', message: 'Request too large.' });
  // Read at most MAX_BODY_BYTES even when no (or a false) Content-Length is sent
  const chunks = [];
  let size = 0;
  if (request.body) {
    const reader = request.body.getReader();
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      size += value.byteLength;
      if (size > MAX_BODY_BYTES) {
        reader.cancel().catch(() => {});
        throw new HttpError(413, { error: 'too_large', message: 'Request too large.' });
      }
      chunks.push(value);
    }
  }
  const buf = new Uint8Array(size);
  let off = 0;
  for (const c of chunks) { buf.set(c, off); off += c.byteLength; }
  try {
    return JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(buf));
  } catch {
    throw new HttpError(400, { error: 'bad_request', message: 'Bad request.' });
  }
}

const hex = buf => [...new Uint8Array(buf)].map(b => b.toString(16).padStart(2, '0')).join('');
const sha256 = async text => hex(await crypto.subtle.digest('SHA-256', new TextEncoder().encode(text)));
const randomHex = bytes => hex(crypto.getRandomValues(new Uint8Array(bytes))).toUpperCase();

// Visitors are told apart by a salted hash of their IP; the IP itself is never stored
const clientKey = (request, env) =>
  sha256(`${env.RATE_LIMIT_SALT || 'hl-rate-v1'}|${request.headers.get('CF-Connecting-IP') || 'unknown'}`);

/* ---------------- Rate limiting (D1) ---------------- */

async function rateCount(db, bucket, client, windowMs, now) {
  const row = await db.prepare('SELECT COUNT(*) AS n FROM rate_events WHERE bucket = ? AND client = ? AND created_at > ?')
    .bind(bucket, client, now - windowMs).first();
  return row ? Number(row.n) : 0;
}
function rateAdd(db, bucket, client, now) {
  return db.batch([
    db.prepare('INSERT INTO rate_events (bucket, client, created_at) VALUES (?, ?, ?)').bind(bucket, client, now),
    db.prepare('DELETE FROM rate_events WHERE created_at < ?').bind(now - RATE_KEEP_MS)
  ]);
}

/* ---------------- Handlers ---------------- */

function getConfig(env) {
  const c = settings(env);
  // keyId / paymentsReady kept for compatibility with the old /api/config shape
  return json(200, { brand: c.brand, keyId: null, paymentsReady: false, paymentMode: 'offline' });
}

function bookingPayload(b, extra = {}) {
  return {
    ok: true,
    ...extra,
    booking: {
      id: b.id,
      status: b.status,
      subtotal: b.subtotal,
      discountPercent: b.discountPercent,
      discount: b.discount,
      total: b.total,
      tests: b.tests.map(t => ({ name: t.name, price: t.price })),
      patient: { name: b.patient.name, email: b.patient.email },
      mode: b.mode,
      day: b.day,
      slot: b.slot,
      payment: { method: 'pay_at_collection', status: 'unpaid' },
      emailed: b.emailed,
      emailStatus: b.emailStatus
    }
  };
}

const UNIQUE = /UNIQUE constraint failed/i;

// book.html shows `message` as is, so it names the first problem in words the patient can act on
const BOOKING_ERRORS = {
  slot: 'That time is no longer available. Please go back and choose another day or time.',
  tests: 'Please check the selected tests (1 to 50 tests, each once). Refreshing the page may help.',
  name: "Please enter the patient's name (2 to 80 characters).",
  age: 'Please enter the age in years (0 to 120).',
  gender: 'Please choose the gender.',
  phone: 'Please enter a valid 10-digit mobile number.',
  email: 'That email address does not look right.',
  height: 'Please enter the height in cm (30 to 250), or leave it empty.',
  weight: 'Please enter the weight in kg (1 to 300), or leave it empty.',
  mode: 'Please choose home collection or lab visit.',
  addr: 'Please enter the collection address (at least 6 characters) and a valid 6-digit PIN code.'
};
const bookingErrorMessage = errs =>
  BOOKING_ERRORS[errs.find(f => BOOKING_ERRORS[f])] || 'Some booking details are missing or invalid.';

async function createBooking(request, env, now) {
  const c = settings(env);
  const body = await readJson(request);
  const v = validateBooking(body, CATALOGUE, now);
  if (v.errs) return json(400, { error: 'invalid', fields: v.errs, message: bookingErrorMessage(v.errs) });

  const db = env.DB;
  const client = await clientKey(request, env);
  if (await rateCount(db, 'booking', client, HOUR, now) >= c.bookingsPerHour) {
    return json(429, { error: 'too_many', message: `Several bookings have been made from this connection in the last hour. Please try again later, or WhatsApp or call us on ${c.contactPhone}.` });
  }
  await rateAdd(db, 'booking', client, now);

  const o = v.order;
  // Same patient, tests and slot already booked and still confirmed (a double click, a resubmit):
  // answer with that booking instead of making a second one. Enforced by a unique index too.
  const requestHash = await sha256(JSON.stringify([
    'v1', o.patient.phone, o.patient.name.toLowerCase(), o.mode, o.day, o.slot, o.tests.map(t => t.id).sort((a, b) => a - b)
  ]));
  const replay = async () => {
    const prev = await db.prepare("SELECT id, emailed, email_status FROM bookings WHERE request_hash = ? AND status = 'confirmed'")
      .bind(requestHash).first();
    if (!prev) return null;
    return json(200, bookingPayload({
      ...o, id: prev.id, status: 'confirmed',
      emailed: safeList(prev.emailed), emailStatus: prev.email_status || 'not_configured'
    }, { duplicate: true }));
  };
  const dup = await replay();
  if (dup) return dup;

  const at = new Date(now).toISOString();
  const emailStatus = emailConfigured(env) ? 'pending' : 'not_configured';
  let id;
  for (let attempt = 0; ; attempt++) {
    id = `HL-${o.day.replace(/-/g, '').slice(2)}-${randomHex(3)}`;
    const p = o.patient;
    const stmts = [
      db.prepare(`INSERT INTO bookings (
          id, created_at, updated_at, status, subtotal, discount_percent, discount, total,
          patient_name, patient_age, patient_gender, patient_phone, patient_email, patient_height, patient_weight,
          mode, addr, addr_pin, addr_landmark, appointment_day, appointment_slot,
          payment_method, payment_status, emailed, email_status, request_hash
        ) VALUES (?, ?, ?, 'confirmed', ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 'pay_at_collection', 'unpaid', '[]', ?, ?)`)
        .bind(
          id, at, at, o.subtotal, o.discountPercent, o.discount, o.total,
          p.name, p.age, p.gender, p.phone, p.email, p.height || null, p.weight || null,
          o.mode, o.addr ? o.addr.line : null, o.addr ? o.addr.pin : null, o.addr && o.addr.land ? o.addr.land : null,
          o.day, o.slot, emailStatus, requestHash
        ),
      ...o.tests.map(t => db.prepare('INSERT INTO booking_tests (booking_id, test_id, test_name, price) VALUES (?, ?, ?, ?)')
        .bind(id, t.id, t.name, t.price))
    ];
    try {
      await db.batch(stmts);   // one transaction: the booking and all its tests, or nothing
      break;
    } catch (e) {
      const msg = String((e && e.message) || e);
      if (UNIQUE.test(msg) && /request_hash/.test(msg)) {
        const r = await replay();
        if (r) return r;
      }
      if (UNIQUE.test(msg) && /bookings\.id/.test(msg) && attempt < 3) continue;   // ID collision: new ID
      throw e;
    }
  }

  const booking = { ...o, id, status: 'confirmed', emailed: [], emailStatus };
  if (emailStatus === 'pending') {
    const n = await safeNotify(() => notifyBooking(env, booking));
    booking.emailed = n.sent;
    booking.emailStatus = n.status;
    await db.prepare('UPDATE bookings SET emailed = ?, email_status = ?, emailed_at = ?, updated_at = ? WHERE id = ?')
      .bind(JSON.stringify(n.sent), n.status, n.sent.length ? new Date().toISOString() : null, new Date().toISOString(), id)
      .run().catch(err => logError('booking email status', err));
  }
  return json(200, bookingPayload(booking));
}

async function cancelBooking(request, env, rawId, now) {
  const c = settings(env);
  const db = env.DB;
  const client = await clientKey(request, env);
  if (await rateCount(db, 'cancel_miss', client, CANCEL_MISS_WINDOW, now) >= CANCEL_MISS_LIMIT) {
    return json(429, { error: 'too_many', message: `Too many tries. Please wait 15 minutes, or WhatsApp or call us on ${c.contactPhone}.` });
  }
  const body = await readJson(request);
  const v = validateCancel(rawId, body);
  if (v.errs) {
    const message = v.errs.includes('note') && v.errs.length === 1
      ? 'Please describe the reason in a few words (up to 300 characters).'
      : 'Please choose a reason and enter the mobile number you booked with.';
    return json(400, { error: 'invalid', fields: v.errs, message });
  }
  const { id, phone, reason, note } = v.cancel;

  const load = () => db.prepare(`SELECT id, status, patient_name, patient_email, patient_phone, appointment_day, appointment_slot,
      cancelled_at, cancel_reason, cancel_note, cancel_emailed FROM bookings WHERE id = ?`).bind(id).first();
  const cancelledPayload = (row, already, emailed) => json(200, {
    ok: true,
    already,
    booking: {
      id: row.id, status: 'cancelled',
      cancelled: { at: row.cancelled_at, reason: row.cancel_reason, note: row.cancel_note || '' },
      patient: { name: row.patient_name, email: row.patient_email || '' }
    },
    emailed
  });

  const row = await load();
  // Unknown ID and wrong number get the same answer, and both count towards the limit
  if (!row || row.patient_phone !== phone) {
    await rateAdd(db, 'cancel_miss', client, now);
    return json(404, { error: 'no_match', message: 'This mobile number does not match the booking. Please enter the number you booked with.' });
  }
  if (row.status === 'cancelled') return cancelledPayload(row, true, safeList(row.cancel_emailed));
  if (row.status !== 'confirmed') {
    return json(409, { error: 'not_cancellable', message: `This booking can no longer be cancelled here. Please WhatsApp or call us on ${c.contactPhone}.` });
  }
  if (slotTime(row.appointment_day, row.appointment_slot) <= now) {
    return json(409, { error: 'too_late', message: `This appointment time has already started, so it can no longer be cancelled here. Please WhatsApp or call us on ${c.contactPhone}.` });
  }

  const at = new Date(now).toISOString();
  const emailStatus = emailConfigured(env) ? 'pending' : 'not_configured';
  // Only a confirmed booking with this number moves to cancelled (checked again inside the UPDATE)
  const res = await db.prepare(`UPDATE bookings SET status = 'cancelled', cancelled_from = status, cancelled_at = ?,
      cancel_reason = ?, cancel_note = ?, cancel_email_status = ?, cancel_emailed = '[]', updated_at = ?
      WHERE id = ? AND status = 'confirmed' AND patient_phone = ?`)
    .bind(at, reason, note || null, emailStatus, at, id, phone).run();
  const after = await load();
  if (!res.meta || res.meta.changes !== 1) {
    // Someone else changed it between the read and the update
    if (after && after.status === 'cancelled') return cancelledPayload(after, true, safeList(after.cancel_emailed));
    return json(409, { error: 'not_cancellable', message: `This booking can no longer be cancelled here. Please WhatsApp or call us on ${c.contactPhone}.` });
  }

  let emailed = [];
  if (emailStatus === 'pending') {
    const n = await safeNotify(() => notifyCancellation(env, after));
    emailed = n.sent;
    await db.prepare('UPDATE bookings SET cancel_emailed = ?, cancel_email_status = ?, updated_at = ? WHERE id = ?')
      .bind(JSON.stringify(n.sent), n.status, new Date().toISOString(), id)
      .run().catch(err => logError('cancel email status', err));
  }
  return cancelledPayload(after, false, emailed);
}

async function createCallback(request, env, now) {
  const c = settings(env);
  const body = await readJson(request);
  const v = validateCallback(body);
  if (v.errs) {
    const messages = {
      phone: 'Please enter a valid 10-digit mobile number.',
      name: 'Please enter your name (2 to 80 letters).',
      consent: 'Please tick the box so that we can call you.',
      kind: 'Please choose what the call is about.'
    };
    return json(400, { error: 'invalid', fields: v.errs, message: messages[v.errs[0]] });
  }
  const db = env.DB;
  const client = await clientKey(request, env);
  if (await rateCount(db, 'callback', client, HOUR, now) >= c.callbacksPerHour) {
    return json(429, { error: 'too_many', message: `Several call backs have been asked for from this connection in the last hour. Please WhatsApp or call us on ${c.contactPhone}.` });
  }
  await rateAdd(db, 'callback', client, now);

  const { phone, name, kind } = v.callback;
  const prev = await db.prepare('SELECT id, email_status FROM callbacks WHERE phone = ? AND created_at > ? ORDER BY created_at DESC LIMIT 1')
    .bind(phone, new Date(now - CALLBACK_REPEAT_MS).toISOString()).first();
  if (prev) return json(200, { ok: true, repeat: true, saved: true, emailed: prev.email_status === 'sent' });

  const cb = { id: `CB-${randomHex(4)}`, at: new Date(now).toISOString(), kind, kindLabel: CALLBACK_KINDS[kind], phone, name };
  const emailStatus = emailConfigured(env) ? 'pending' : 'not_configured';
  await db.prepare('INSERT INTO callbacks (id, created_at, kind, phone, name, consent, status, email_status) VALUES (?, ?, ?, ?, ?, 1, ?, ?)')
    .bind(cb.id, cb.at, kind, phone, name || null, 'new', emailStatus).run();

  let emailed = false;
  if (emailStatus === 'pending') {
    const n = await safeNotify(() => notifyCallback(env, cb));
    emailed = n.sent.length > 0;
    await db.prepare('UPDATE callbacks SET email_status = ?, emailed_at = ? WHERE id = ?')
      .bind(n.status, emailed ? new Date().toISOString() : null, cb.id)
      .run().catch(err => logError('callback email status', err));
  }
  // emailed:false makes the home page offer WhatsApp as well, which is the honest answer
  // while no email provider is set up: the request is saved, but nobody has been notified.
  return json(200, { ok: true, saved: true, emailed });
}

/* ---------------- Small utilities ---------------- */

function safeList(v) {
  try { const a = JSON.parse(v || '[]'); return Array.isArray(a) ? a.filter(x => typeof x === 'string') : []; } catch { return []; }
}
async function safeNotify(fn) {
  try {
    const r = await fn();
    return r && Array.isArray(r.sent) ? r : { status: 'failed', sent: [] };
  } catch (err) {
    logError('notify', err);
    return { status: 'failed', sent: [] };
  }
}
// Error class and message only: never request bodies, so no patient details reach the logs
function logError(where, err) {
  console.error(`[api] ${where}: ${(err && err.name) || 'Error'}: ${String((err && err.message) || err).slice(0, 300)}`);
}

/* ---------------- Router ---------------- */

const ROUTES = [
  { re: /^\/api\/config$/, methods: { GET: (req, env) => getConfig(env) } },
  { re: /^\/api\/bookings$/, methods: { POST: (req, env, m, now) => createBooking(req, env, now) } },
  { re: /^\/api\/bookings\/([^/]{1,64})\/cancel$/, methods: { POST: (req, env, m, now) => cancelBooking(req, env, m[1], now) } },
  { re: /^\/api\/callback$/, methods: { POST: (req, env, m, now) => createCallback(req, env, now) } }
];

export async function handleApi(request, env, now = Date.now()) {
  const url = new URL(request.url);
  let path = url.pathname;
  try { path = decodeURIComponent(path); } catch { return json(400, { error: 'bad_request', message: 'Bad request.' }); }
  const route = ROUTES.find(r => r.re.test(path));
  if (!route) return json(404, { error: 'not_found' });
  const method = request.method === 'HEAD' ? 'GET' : request.method;
  const handler = route.methods[method];
  if (!handler) return json(405, { error: 'method_not_allowed' }, { Allow: Object.keys(route.methods).join(', ') });
  if (method !== 'GET' && !sameOrigin(request, url)) return json(403, { error: 'forbidden', message: 'Forbidden.' });
  try {
    const res = await handler(request, env, path.match(route.re), now);
    return request.method === 'HEAD' ? new Response(null, res) : res;
  } catch (err) {
    if (err instanceof HttpError) return json(err.status, err.body);
    logError(`${method} ${route.re.source}`, err);
    const c = settings(env);
    return json(500, { error: 'server_error', message: `Something went wrong on our side. Please try again, or WhatsApp or call us on ${c.contactPhone}.` });
  }
}

export default {
  async fetch(request, env) {
    const { pathname } = new URL(request.url);
    if (pathname === '/api' || pathname.startsWith('/api/')) return handleApi(request, env);
    return env.ASSETS.fetch(request);
  }
};
