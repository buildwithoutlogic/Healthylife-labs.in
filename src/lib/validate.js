// Request validation and server-side pricing. Pure functions (no I/O), so they are unit tested directly.
// Rules mirror server/server.js and the checks in book.html / index.html; keep the three in step.

// Booking discount. Keep in step with DISCOUNT_PCT in book.html
export const DISCOUNT_PERCENT = 30;
// Slots in India time. Keep in step with SLOTS in book.html
export const SLOTS = ['06:30', '07:30', '08:30', '09:30', '10:30', '12:00', '15:00', '17:00'];
// Keep in step with CANCEL_REASONS in book.html
export const CANCEL_REASONS = [
  "I can't make it at this time",
  'I booked by mistake',
  'I chose the wrong test',
  'My doctor advised otherwise',
  "I'm getting the test done elsewhere",
  'Other reason'
];
export const OTHER_REASON = 'Other reason';
export const CALLBACK_KINDS = { booking: 'New booking', support: 'Support query' };
export const MAX_TESTS = 50;
export const NOTE_MAX = 300;

const GENDERS = ['Female', 'Male', 'Other'];
const MIN_LEAD_MS = 60 * 60e3;      // a slot must start at least 1 hour from now (the page offers 2+ hours)
const MAX_AHEAD_MS = 9 * 86400e3;   // and within 9 days (the page offers 7)

export const slotTime = (day, slot) => Date.parse(`${day}T${slot}:00+05:30`);   // India time

// Strips spaces and dashes, a +91 / 91 / 0 prefix; returns 10 digits or ''
export function normalizePhone(v) {
  if (typeof v !== 'string' && typeof v !== 'number') return '';
  const d = String(v).replace(/\D/g, '').replace(/^(91|0)(?=\d{10}$)/, '');
  return /^[6-9]\d{9}$/.test(d) ? d : '';
}

const str = v => (typeof v === 'string' ? v : typeof v === 'number' ? String(v) : '');
// one line: no line breaks, tabs or control characters
const oneLine = v => str(v).replace(/[\u0000-\u001f\u007f]/g, ' ').replace(/\s+/g, ' ').trim();
export const EMAIL_RE = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;

// A real calendar date (rejects 2026-02-30), as YYYY-MM-DD
function isCalendarDate(day) {
  if (!/^\d{4}-\d{2}-\d{2}$/.test(day)) return false;
  const [y, m, d] = day.split('-').map(Number);
  const dt = new Date(Date.UTC(y, m - 1, d));
  return dt.getUTCFullYear() === y && dt.getUTCMonth() === m - 1 && dt.getUTCDate() === d;
}

// catalogue: array of [name, price] (index = test id). Returns { errs } or { order }.
export function validateBooking(body, catalogue, now = Date.now()) {
  if (!body || typeof body !== 'object' || Array.isArray(body)) return { errs: ['body'] };
  const errs = [];

  // Tests: integer ids that exist in the catalogue, each at most once
  const raw = body.tests;
  let ids = [];
  if (!Array.isArray(raw) || !raw.length || raw.length > MAX_TESTS) errs.push('tests');
  else {
    ids = raw.map(v => (typeof v === 'number' ? v : typeof v === 'string' && /^\d+$/.test(v) ? Number(v) : NaN));
    const bad = ids.some(i => !Number.isSafeInteger(i) || i < 0 || i >= catalogue.length);
    const dup = new Set(ids).size !== ids.length;
    if (bad || dup) errs.push('tests');
  }

  const p = body.patient && typeof body.patient === 'object' ? body.patient : {};
  const name = oneLine(p.name);
  const age = str(p.age).trim();
  const phone = normalizePhone(p.phone);
  const email = str(p.email).trim();
  if (name.length < 2 || name.length > 80) errs.push('name');
  if (!/^\d{1,3}$/.test(age) || +age > 120) errs.push('age');
  if (!GENDERS.includes(p.gender)) errs.push('gender');
  if (!phone) errs.push('phone');
  if (email && (email.length > 254 || !EMAIL_RE.test(email))) errs.push('email');

  // Optional height (cm) and weight (kg): empty, or a number with at most one decimal in range
  const measure = v => str(v).trim().replace(',', '.').replace(/\.$/, '');
  const height = measure(p.height);
  const weight = measure(p.weight);
  const inRange = (v, min, max) => !v || (/^\d{1,3}(\.\d)?$/.test(v) && +v >= min && +v <= max);
  if (!inRange(height, 30, 250)) errs.push('height');
  if (!inRange(weight, 1, 300)) errs.push('weight');

  const mode = body.mode === 'lab' || body.mode === 'home' ? body.mode : null;
  if (!mode) errs.push('mode');
  let addr = null;
  if (mode === 'home') {
    const a = body.addr && typeof body.addr === 'object' ? body.addr : {};
    addr = { line: oneLine(a.line), pin: str(a.pin).trim(), land: oneLine(a.land) };
    if (addr.line.length < 6 || addr.line.length > 300 || !/^[1-9]\d{5}$/.test(addr.pin) || addr.land.length > 120) errs.push('addr');
  }
  // Lab visit: any address sent is ignored (not stored)

  const day = str(body.day);
  const slot = str(body.slot);
  if (!isCalendarDate(day) || !SLOTS.includes(slot)) errs.push('slot');
  else {
    const t = slotTime(day, slot);
    if (!(t - now > MIN_LEAD_MS) || t - now > MAX_AHEAD_MS) errs.push('slot');
  }

  if (errs.length) return { errs };
  const tests = ids.map(i => ({ id: i, name: catalogue[i][0], price: catalogue[i][1] }));
  return {
    order: {
      tests,
      ...priceFor(tests),
      patient: { name, age, gender: p.gender, phone, email, height, weight },
      mode,
      addr,
      day,
      slot
    }
  };
}

// Whole-rupee integer arithmetic. Same rounding as book.html: Math.round(subtotal * 30 / 100)
export function priceFor(tests) {
  const subtotal = tests.reduce((s, t) => s + t.price, 0);
  const discount = Math.round((subtotal * DISCOUNT_PERCENT) / 100);
  return { subtotal, discountPercent: DISCOUNT_PERCENT, discount, total: subtotal - discount };
}

export function validateCancel(id, body) {
  const b = body && typeof body === 'object' && !Array.isArray(body) ? body : {};
  const bookingId = str(id).toUpperCase();
  const phone = normalizePhone(b.phone);
  const reason = str(b.reason);
  const rawNote = oneLine(b.note);
  const errs = [];
  if (!/^HL-[0-9A-Z-]{4,30}$/.test(bookingId)) errs.push('id');
  if (!phone) errs.push('phone');
  if (!CANCEL_REASONS.includes(reason)) errs.push('reason');
  else if (reason === OTHER_REASON && rawNote.length < 3) errs.push('note');
  if (rawNote.length > NOTE_MAX) errs.push('note');
  return errs.length ? { errs } : { cancel: { id: bookingId, phone, reason, note: rawNote } };
}

export function validateCallback(body) {
  const b = body && typeof body === 'object' && !Array.isArray(body) ? body : {};
  const phone = normalizePhone(b.phone);
  const name = oneLine(b.name);
  const errs = [];
  if (!phone) errs.push('phone');
  if (name && (name.length < 2 || name.length > 80 || !/\p{L}/u.test(name))) errs.push('name');
  if (b.kind !== undefined && !Object.hasOwn(CALLBACK_KINDS, b.kind)) errs.push('kind');
  if (b.consent !== true) errs.push('consent');
  return errs.length ? { errs } : { callback: { phone, name, kind: b.kind || 'booking' } };
}
