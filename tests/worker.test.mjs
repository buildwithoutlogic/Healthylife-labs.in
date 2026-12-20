// Unit / API tests for the Worker. Run: npm test
// The Worker's handlers run against a real SQLite database built from migrations/*.sql.
// All data here is synthetic test data (no real patients).
import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import worker, { handleApi } from '../src/worker.js';
import CATALOGUE from '../src/generated/catalogue.js';
import { priceFor, DISCOUNT_PERCENT } from '../src/lib/validate.js';
import { FakeD1 } from './d1-sqlite.mjs';

const ORIGIN = 'https://healthylife.test';
const IST = 330 * 60e3;
const istDay = offsetDays => new Date(Date.now() + IST + offsetDays * 86400e3).toISOString().slice(0, 10);
const TOMORROW = istDay(1);
let ipSeq = 0;
const freshIp = () => `203.0.113.${++ipSeq}`;

function makeEnv(extra = {}) {
  const db = new FakeD1();
  return {
    db,
    env: {
      DB: db, BRAND_NAME: 'HealthyLife labs.in', CONTACT_PHONE: '+91 72497 03817',
      ASSETS: { fetch: async req => new Response('static:' + new URL(req.url).pathname) },
      ...extra
    }
  };
}
function post(path, body, { ip = freshIp(), headers = {} } = {}) {
  return new Request(ORIGIN + path, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', 'CF-Connecting-IP': ip, Origin: ORIGIN, ...headers },
    body: typeof body === 'string' ? body : JSON.stringify(body)
  });
}
async function call(env, req) {
  const res = await handleApi(req, env);
  const text = await res.text();
  let data = null;
  try { data = JSON.parse(text); } catch { /* not JSON */ }
  return { status: res.status, data, headers: res.headers, text };
}
const booking = (over = {}) => ({
  tests: [0, 2],
  patient: { name: 'TEST Patient Alpha', age: '34', gender: 'Female', phone: '9876543210', email: 'test.alpha@example.com', height: '165', weight: '60.5' },
  mode: 'home',
  addr: { line: 'TEST 12 Example Road', pin: '445001', land: 'TEST landmark' },
  day: TOMORROW,
  slot: '08:30',
  ...over
});
const withPatient = (p, over = {}) => booking({ patient: { ...booking().patient, ...p }, ...over });

/* ---------------- Catalogue and pricing ---------------- */

test('catalogue is generated from assets/data/tests.js unchanged', () => {
  const src = readFileSync(new URL('../assets/data/tests.js', import.meta.url), 'utf8');
  const list = JSON.parse(src.slice(src.indexOf('[', src.indexOf('HL_TESTS=')), src.lastIndexOf(']') + 1));
  assert.deepEqual(CATALOGUE, list);
});

test('pricing: integers, same rounding as book.html for every test', () => {
  for (let i = 0; i < CATALOGUE.length; i++) {
    const price = CATALOGUE[i][1];
    const p = priceFor([{ price }]);
    const frontendDiscount = Math.round(price * DISCOUNT_PERCENT / 100);   // book.html formula
    assert.equal(p.discount, frontendDiscount);
    assert.equal(p.total, price - frontendDiscount);
    assert.ok(Number.isInteger(p.subtotal) && Number.isInteger(p.discount) && Number.isInteger(p.total));
  }
  assert.deepEqual(priceFor([{ price: 727 }, { price: 449 }]), { subtotal: 1176, discountPercent: 30, discount: 353, total: 823 });
});

/* ---------------- Schema and page consistency ---------------- */

test('every SQL statement in worker.js compiles against migrations 0001 + 0002', () => {
  const src = readFileSync(new URL('../src/worker.js', import.meta.url), 'utf8');
  const sqls = [...src.matchAll(/prepare\(\s*(`[\s\S]*?`|'[^']*'|"[^"]*")\s*\)/g)].map(m => m[1].slice(1, -1));
  assert.ok(sqls.length >= 13, `found ${sqls.length} statements`);
  const { db } = makeEnv();
  for (const sql of sqls) assert.doesNotThrow(() => db.db.prepare(sql), sql.replace(/\s+/g, ' ').slice(0, 80));
});

test('booking form maxlengths match the server limits', () => {
  const html = readFileSync(new URL('../book.html', import.meta.url), 'utf8');
  const max = id => Number((html.match(new RegExp(`<(?:input|textarea)[^>]*id="${id}"[^>]*maxlength="(\\d+)"`)) || [])[1]);
  assert.deepEqual({ fName: max('fName'), fEmail: max('fEmail'), fAddr: max('fAddr'), fLand: max('fLand'), cxNote: max('cxNote') },
    { fName: 80, fEmail: 254, fAddr: 300, fLand: 120, cxNote: 300 });
});

test('booking 400 messages name the problem', async () => {
  const { env } = makeEnv();
  const slot = await call(env, post('/api/bookings', booking({ slot: '09:00' })));
  assert.match(slot.data.message, /no longer available/);
  const addr = await call(env, post('/api/bookings', booking({ addr: null })));
  assert.match(addr.data.message, /address/);
  assert.equal(addr.data.error, 'invalid');
});

/* ---------------- Bookings ---------------- */

test('valid home booking is saved with its tests and server-side prices', async () => {
  const { env, db } = makeEnv();
  const r = await call(env, post('/api/bookings', booking({ total: 1, subtotal: 1, discount: 99999, price: 0 })));
  assert.equal(r.status, 200);
  const b = r.data.booking;
  assert.equal(r.data.ok, true);
  assert.match(b.id, /^HL-\d{6}-[0-9A-F]{6}$/);
  assert.equal(b.status, 'confirmed');
  const sub = CATALOGUE[0][1] + CATALOGUE[2][1];
  const disc = Math.round(sub * 30 / 100);
  assert.equal(b.total, sub - disc);   // client-sent total/discount ignored
  assert.deepEqual(b.tests, [{ name: CATALOGUE[0][0], price: CATALOGUE[0][1] }, { name: CATALOGUE[2][0], price: CATALOGUE[2][1] }]);
  assert.deepEqual(b.payment, { method: 'pay_at_collection', status: 'unpaid' });
  assert.deepEqual(b.emailed, []);
  assert.equal(b.emailStatus, 'not_configured');
  assert.deepEqual(b.patient, { name: 'TEST Patient Alpha', email: 'test.alpha@example.com' });
  assert.equal(r.headers.get('Cache-Control'), 'no-store');

  const [row] = db.query('SELECT * FROM bookings WHERE id = ?', b.id);
  assert.equal(row.subtotal, sub);
  assert.equal(row.discount, disc);
  assert.equal(row.total, sub - disc);
  assert.equal(row.discount_percent, 30);
  assert.equal(row.patient_phone, '9876543210');
  assert.equal(row.patient_height, '165');
  assert.equal(row.patient_weight, '60.5');
  assert.equal(row.addr, 'TEST 12 Example Road');
  assert.equal(row.addr_pin, '445001');
  assert.equal(row.addr_landmark, 'TEST landmark');
  assert.equal(row.payment_method, 'pay_at_collection');
  assert.equal(row.payment_status, 'unpaid');
  assert.equal(row.email_status, 'not_configured');
  assert.equal(row.appointment_day, TOMORROW);
  assert.equal(row.appointment_slot, '08:30');
  const tests = db.query('SELECT test_id, test_name, price FROM booking_tests WHERE booking_id = ? ORDER BY test_id', b.id);
  assert.deepEqual(tests, [
    { test_id: 0, test_name: CATALOGUE[0][0], price: CATALOGUE[0][1] },
    { test_id: 2, test_name: CATALOGUE[2][0], price: CATALOGUE[2][1] }
  ]);
});

test('lab visit: address is not required and not stored; email optional', async () => {
  const { env, db } = makeEnv();
  const r = await call(env, post('/api/bookings', withPatient({ email: '', height: '', weight: '' }, { mode: 'lab', addr: { line: 'TEST ignored', pin: 'x' } })));
  assert.equal(r.status, 200);
  const [row] = db.query('SELECT addr, addr_pin, patient_email, patient_height FROM bookings');
  assert.deepEqual({ ...row }, { addr: null, addr_pin: null, patient_email: '', patient_height: null });
});

test('phone is normalised (+91, spaces, dashes)', async () => {
  const { env, db } = makeEnv();
  const r = await call(env, post('/api/bookings', withPatient({ phone: '+91 98765-43210' })));
  assert.equal(r.status, 200);
  assert.equal(db.query('SELECT patient_phone FROM bookings')[0].patient_phone, '9876543210');
});

const invalidCases = [
  ['missing patient name', withPatient({ name: '' }), 'name'],
  ['one-letter name', withPatient({ name: 'A' }), 'name'],
  ['invalid phone', withPatient({ phone: '12345' }), 'phone'],
  ['phone starting with 5', withPatient({ phone: '5876543210' }), 'phone'],
  ['invalid email', withPatient({ email: 'not-an-email' }), 'email'],
  ['invalid age', withPatient({ age: '130' }), 'age'],
  ['invalid gender', withPatient({ gender: 'X' }), 'gender'],
  ['height out of range', withPatient({ height: '400' }), 'height'],
  ['invalid test id', booking({ tests: [999999] }), 'tests'],
  ['negative test id', booking({ tests: [-1] }), 'tests'],
  ['fractional test id', booking({ tests: [1.5] }), 'tests'],
  ['duplicate test id', booking({ tests: [3, 3] }), 'tests'],
  ['no tests', booking({ tests: [] }), 'tests'],
  ['tests not an array', booking({ tests: '1,2' }), 'tests'],
  ['impossible date', booking({ day: '2026-02-30' }), 'slot'],
  ['malformed date', booking({ day: 'tomorrow' }), 'slot'],
  ['past date', booking({ day: istDay(-2) }), 'slot'],
  ['too far ahead', booking({ day: istDay(20) }), 'slot'],
  ['invalid time slot', booking({ slot: '09:00' }), 'slot'],
  ['home without address', booking({ addr: null }), 'addr'],
  ['home with bad PIN', booking({ addr: { line: 'TEST 12 Example Road', pin: '012345' } }), 'addr'],
  ['unknown mode', booking({ mode: 'drone' }), 'mode']
];
for (const [label, body, field] of invalidCases) {
  test(`booking rejected: ${label}`, async () => {
    const { env, db } = makeEnv();
    const r = await call(env, post('/api/bookings', body));
    assert.equal(r.status, 400);
    assert.equal(r.data.error, 'invalid');
    assert.ok(r.data.fields.includes(field), `fields ${JSON.stringify(r.data.fields)} should include ${field}`);
    assert.equal(db.query('SELECT COUNT(*) n FROM bookings')[0].n, 0);
  });
}

test('duplicate submission returns the same booking, saved once', async () => {
  const { env, db } = makeEnv();
  const ip = freshIp();
  const a = await call(env, post('/api/bookings', booking(), { ip }));
  const b = await call(env, post('/api/bookings', booking({ tests: [2, 0] }), { ip }));   // same tests, other order
  assert.equal(a.status, 200);
  assert.equal(b.status, 200);
  assert.equal(b.data.duplicate, true);
  assert.equal(b.data.booking.id, a.data.booking.id);
  assert.equal(db.query('SELECT COUNT(*) n FROM bookings')[0].n, 1);
  assert.equal(db.query('SELECT COUNT(*) n FROM booking_tests')[0].n, 2);
});

test('database failure: nothing is reported as booked and nothing half-saved', async () => {
  const { env, db } = makeEnv();
  const logs = [];
  const orig = console.error;
  console.error = (...a) => logs.push(a.join(' '));
  try {
    db.failOn = /INSERT INTO booking_tests/;   // second statement of the batch fails
    const r = await call(env, post('/api/bookings', booking()));
    assert.equal(r.status, 500);
    assert.equal(r.data.error, 'server_error');
    assert.equal(r.data.ok, undefined);
    assert.equal(r.data.booking, undefined);
    assert.doesNotMatch(r.text, /D1_ERROR|INSERT|sqlite/i);   // no internals to the user
  } finally { console.error = orig; }
  db.failOn = null;
  assert.equal(db.query('SELECT COUNT(*) n FROM bookings')[0].n, 0, 'booking row rolled back');
  assert.equal(db.query('SELECT COUNT(*) n FROM booking_tests')[0].n, 0);
  const joined = logs.join('\n');
  assert.ok(joined.length > 0, 'error was logged');
  assert.doesNotMatch(joined, /TEST Patient|9876543210|example\.com|Example Road/, 'no patient data in logs');
});

test('database unavailable entirely: 500, no confirmation', async () => {
  const { env, db } = makeEnv();
  db.failOn = /./;
  const orig = console.error; console.error = () => {};
  try {
    const r = await call(env, post('/api/bookings', booking()));
    assert.equal(r.status, 500);
    assert.equal(r.data.booking, undefined);
  } finally { console.error = orig; }
});

test('foreign key: a test row cannot point at a missing booking', () => {
  const { db } = makeEnv();
  assert.throws(() => db.db.prepare("INSERT INTO booking_tests (booking_id, test_id, test_name, price) VALUES ('HL-NOPE', 1, 'x', 1)").run(), /FOREIGN KEY/);
});

test('booking rate limit per visitor', async () => {
  const { env } = makeEnv({ BOOKINGS_PER_HOUR: '2' });
  const ip = freshIp();
  const slots = ['06:30', '07:30', '10:30'];
  const res = [];
  for (const slot of slots) res.push(await call(env, post('/api/bookings', booking({ slot }), { ip })));
  assert.deepEqual(res.map(r => r.status), [200, 200, 429]);
  assert.equal(res[2].data.error, 'too_many');
  const other = await call(env, post('/api/bookings', booking({ slot: '12:00' }), { ip: freshIp() }));
  assert.equal(other.status, 200, 'another visitor is not affected');
});

test('rate_events stores a hash, never the IP', async () => {
  const { env, db } = makeEnv();
  await call(env, post('/api/bookings', booking(), { ip: '198.51.100.77' }));
  const rows = db.query('SELECT client FROM rate_events');
  assert.equal(rows.length, 1);
  assert.match(rows[0].client, /^[0-9a-f]{64}$/);
  assert.ok(!rows[0].client.includes('198.51'));
});

/* ---------------- Request hygiene ---------------- */

test('request body over 50 KB is refused', async () => {
  const { env } = makeEnv();
  const big = JSON.stringify(withPatient({ name: 'x'.repeat(60 * 1024) }));
  const r = await call(env, post('/api/bookings', big));
  assert.equal(r.status, 413);
});
test('non-JSON content type is refused', async () => {
  const { env } = makeEnv();
  const r = await call(env, post('/api/bookings', 'a=b', { headers: { 'Content-Type': 'application/x-www-form-urlencoded' } }));
  assert.equal(r.status, 415);
});
test('malformed JSON is a 400 without details', async () => {
  const { env } = makeEnv();
  const r = await call(env, post('/api/bookings', '{"tests": [1,'));
  assert.equal(r.status, 400);
  assert.deepEqual(r.data, { error: 'bad_request', message: 'Bad request.' });
});
test('cross-site POST is refused', async () => {
  const { env, db } = makeEnv();
  const r = await call(env, post('/api/bookings', booking(), { headers: { Origin: 'https://evil.example' } }));
  assert.equal(r.status, 403);
  const r2 = await call(env, post('/api/callback', { phone: '9876543210', consent: true }, { headers: { Origin: ORIGIN, 'Sec-Fetch-Site': 'cross-site' } }));
  assert.equal(r2.status, 403);
  assert.equal(db.query('SELECT COUNT(*) n FROM bookings')[0].n, 0);
});
test('unknown API routes and payment routes are JSON 404; wrong method is 405', async () => {
  const { env } = makeEnv();
  for (const p of ['/api/nope', '/api/orders', '/api/payments/verify', '/api/razorpay/webhook']) {
    const r = await call(env, post(p, {}));
    assert.equal(r.status, 404, p);
    assert.deepEqual(r.data, { error: 'not_found' });
    assert.match(r.headers.get('Content-Type'), /application\/json/);
  }
  const g = await call(env, new Request(ORIGIN + '/api/bookings'));
  assert.equal(g.status, 405);
  assert.equal(g.headers.get('Allow'), 'POST');
});
test('GET /api/config: online payment is off', async () => {
  const { env } = makeEnv();
  const r = await call(env, new Request(ORIGIN + '/api/config'));
  assert.equal(r.status, 200);
  assert.deepEqual(r.data, { brand: 'HealthyLife labs.in', keyId: null, paymentsReady: false, paymentMode: 'offline' });
});
test('non-API paths go to static assets', async () => {
  const { env } = makeEnv();
  for (const p of ['/', '/book.html', '/assets/data/tests.js', '/apix', '/api-docs']) {
    const res = await worker.fetch(new Request(ORIGIN + p), env);
    assert.equal(await res.text(), 'static:' + p);
  }
  const api = await worker.fetch(new Request(ORIGIN + '/api/config'), env);
  assert.match(api.headers.get('Content-Type'), /json/);
});

/* ---------------- Cancellation ---------------- */

async function booked(env, over = {}, ip) {
  const r = await call(env, post('/api/bookings', booking(over), { ip }));
  assert.equal(r.status, 200);
  return r.data.booking.id;
}
const cancel = (env, id, body, ip) => call(env, post(`/api/bookings/${encodeURIComponent(id)}/cancel`, body, { ip }));

test('valid cancellation; repeat says already cancelled', async () => {
  const { env, db } = makeEnv();
  const id = await booked(env);
  const r = await cancel(env, id, { phone: '+91 9876543210', reason: 'I booked by mistake', note: '' });
  assert.equal(r.status, 200);
  assert.equal(r.data.ok, true);
  assert.equal(r.data.already, false);
  assert.equal(r.data.booking.status, 'cancelled');
  assert.equal(r.data.booking.cancelled.reason, 'I booked by mistake');
  assert.deepEqual(r.data.emailed, []);
  const [row] = db.query('SELECT status, cancelled_from, cancel_reason, cancelled_at, payment_status FROM bookings WHERE id = ?', id);
  assert.equal(row.status, 'cancelled');
  assert.equal(row.cancelled_from, 'confirmed');
  assert.equal(row.cancel_reason, 'I booked by mistake');
  assert.ok(row.cancelled_at);
  assert.equal(row.payment_status, 'unpaid');

  const again = await cancel(env, id, { phone: '9876543210', reason: 'I booked by mistake' });
  assert.equal(again.status, 200);
  assert.equal(again.data.already, true);
});

test('cancellation with the wrong phone is refused and changes nothing', async () => {
  const { env, db } = makeEnv();
  const id = await booked(env);
  const r = await cancel(env, id, { phone: '9123456789', reason: 'I booked by mistake' });
  assert.equal(r.status, 404);
  assert.equal(r.data.error, 'no_match');
  assert.equal(db.query('SELECT status FROM bookings WHERE id = ?', id)[0].status, 'confirmed');
});

test('unknown booking ID gives the same answer as a wrong phone', async () => {
  const { env } = makeEnv();
  const r = await cancel(env, 'HL-990101-ABCDEF', { phone: '9876543210', reason: 'I booked by mistake' });
  assert.equal(r.status, 404);
  assert.equal(r.data.error, 'no_match');
});

test('cancellation validation: reason, Other needs a note, 300-character limit, bad id', async () => {
  const { env } = makeEnv();
  const id = await booked(env);
  const bad = async (body, field, bid = id) => {
    const r = await cancel(env, bid, body);
    assert.equal(r.status, 400, JSON.stringify(body));
    assert.ok(r.data.fields.includes(field), `${JSON.stringify(r.data.fields)} has ${field}`);
  };
  await bad({ phone: '9876543210', reason: 'Because' }, 'reason');
  await bad({ phone: '9876543210', reason: 'Other reason', note: '' }, 'note');
  await bad({ phone: '9876543210', reason: 'Other reason', note: 'x'.repeat(301) }, 'note');
  await bad({ phone: 'abc', reason: 'I booked by mistake' }, 'phone');
  await bad({ phone: '9876543210', reason: 'I booked by mistake' }, 'id', 'not-an-id');
  const ok = await cancel(env, id, { phone: '9876543210', reason: 'Other reason', note: 'TEST note, exactly fine' });
  assert.equal(ok.status, 200);
  assert.equal(ok.data.booking.cancelled.note, 'TEST note, exactly fine');
});

test('appointment already started: cannot be cancelled', async () => {
  const { env, db } = makeEnv();
  const id = await booked(env);
  db.db.prepare('UPDATE bookings SET appointment_day = ? WHERE id = ?').run(istDay(-1), id);
  const r = await cancel(env, id, { phone: '9876543210', reason: 'I booked by mistake' });
  assert.equal(r.status, 409);
  assert.equal(r.data.error, 'too_late');
  assert.equal(db.query('SELECT status FROM bookings WHERE id = ?', id)[0].status, 'confirmed');
});

test('other states cannot move to cancelled', async () => {
  const { env, db } = makeEnv();
  const id = await booked(env);
  db.db.prepare("UPDATE bookings SET status = 'collected' WHERE id = ?").run(id);
  const r = await cancel(env, id, { phone: '9876543210', reason: 'I booked by mistake' });
  assert.equal(r.status, 409);
  assert.equal(db.query('SELECT status FROM bookings WHERE id = ?', id)[0].status, 'collected');
});

test('wrong-phone guesses are limited per visitor', async () => {
  const { env } = makeEnv();
  const id = await booked(env);
  const ip = freshIp();
  const codes = [];
  for (let i = 0; i < 9; i++) codes.push((await cancel(env, id, { phone: `91234567${String(i).padStart(2, '0')}`, reason: 'I booked by mistake' }, ip)).status);
  assert.deepEqual(codes, [404, 404, 404, 404, 404, 404, 404, 404, 429]);
  const right = await cancel(env, id, { phone: '9876543210', reason: 'I booked by mistake' }, ip);
  assert.equal(right.status, 429, 'blocked visitor stays blocked for the window');
});

test('after cancelling, the same booking can be made again', async () => {
  const { env } = makeEnv();
  const ip = freshIp();
  const id = await booked(env, {}, ip);
  await cancel(env, id, { phone: '9876543210', reason: 'I booked by mistake' });
  const again = await call(env, post('/api/bookings', booking(), { ip }));
  assert.equal(again.status, 200);
  assert.notEqual(again.data.booking.id, id);
  assert.equal(again.data.duplicate, undefined);
});

/* ---------------- Call backs ---------------- */

test('valid callback is saved', async () => {
  const { env, db } = makeEnv();
  const r = await call(env, post('/api/callback', { phone: '09876543210', name: 'TEST Caller', kind: 'support', consent: true }));
  assert.equal(r.status, 200);
  assert.deepEqual(r.data, { ok: true, saved: true, emailed: false });
  const [row] = db.query('SELECT phone, name, kind, consent, status, email_status FROM callbacks');
  assert.deepEqual({ ...row }, { phone: '9876543210', name: 'TEST Caller', kind: 'support', consent: 1, status: 'new', email_status: 'not_configured' });
});

test('callback from the phone-only strip (no name) defaults to a booking request', async () => {
  const { env, db } = makeEnv();
  const r = await call(env, post('/api/callback', { phone: '9876543210', kind: 'booking', consent: true }));
  assert.equal(r.status, 200);
  assert.deepEqual({ ...db.query('SELECT name, kind FROM callbacks')[0] }, { name: null, kind: 'booking' });
});

for (const [label, body, field] of [
  ['without consent', { phone: '9876543210', consent: false }, 'consent'],
  ['consent as a string', { phone: '9876543210', consent: 'yes' }, 'consent'],
  ['invalid phone', { phone: '12345', consent: true }, 'phone'],
  ['invalid kind', { phone: '9876543210', kind: 'sales', consent: true }, 'kind'],
  ['name without letters', { phone: '9876543210', name: '12345', consent: true }, 'name']
]) {
  test(`callback rejected: ${label}`, async () => {
    const { env, db } = makeEnv();
    const r = await call(env, post('/api/callback', body));
    assert.equal(r.status, 400);
    assert.ok(r.data.fields.includes(field));
    assert.equal(db.query('SELECT COUNT(*) n FROM callbacks')[0].n, 0);
  });
}

test('same number again within 30 minutes is not saved twice', async () => {
  const { env, db } = makeEnv();
  const ip = freshIp();
  await call(env, post('/api/callback', { phone: '9876543210', consent: true }, { ip }));
  const r = await call(env, post('/api/callback', { phone: '9876543210', consent: true }, { ip }));
  assert.equal(r.data.repeat, true);
  assert.equal(db.query('SELECT COUNT(*) n FROM callbacks')[0].n, 1);
});

test('callback rate limit per visitor (5 an hour)', async () => {
  const { env } = makeEnv();
  const ip = freshIp();
  const codes = [];
  for (let i = 0; i < 6; i++) codes.push((await call(env, post('/api/callback', { phone: `98765432${10 + i}`, consent: true }, { ip }))).status);
  assert.deepEqual(codes, [200, 200, 200, 200, 200, 429]);
});

/* ---------------- Email configured but SMTP unreachable ---------------- */
// SMTP_PASS set => notify.js tries to send. Under Node, cloudflare:sockets is a stand-in that always
// fails (tests/cf-shims.mjs), so this checks the honest-failure contract end to end.

const SMTP_ENV = { SMTP_PASS: 'test-not-a-real-password', SMTP_USER: 'lab@example.com', SMTP_HOST: 'smtp.example.com', BOOKINGS_EMAIL_TO: 'lab@example.com' };
async function quietly(fn) {
  const logs = [];
  const orig = console.error;
  console.error = (...a) => logs.push(a.join(' '));
  try { return { result: await fn(), logs: logs.join('\n') }; } finally { console.error = orig; }
}

test('SMTP failure: booking still saved, nothing claimed as emailed, failure recorded', async () => {
  const { env, db } = makeEnv(SMTP_ENV);
  const { result: r, logs } = await quietly(() => call(env, post('/api/bookings', booking())));
  assert.equal(r.status, 200);
  assert.deepEqual(r.data.booking.emailed, []);
  assert.equal(r.data.booking.emailStatus, 'failed');
  const [row] = db.query('SELECT email_status, emailed, emailed_at FROM bookings WHERE id = ?', r.data.booking.id);
  assert.deepEqual({ ...row }, { email_status: 'failed', emailed: '[]', emailed_at: null });
  assert.equal(db.query('SELECT COUNT(*) n FROM booking_tests WHERE booking_id = ?', r.data.booking.id)[0].n, 2);
  assert.ok(logs.length > 0, 'failure was logged');
  assert.doesNotMatch(logs, /TEST Patient|9876543210|test\.alpha@example\.com|Example Road|test-not-a-real-password/);
});

test('SMTP failure: cancellation still saved, nothing claimed as emailed', async () => {
  const { env, db } = makeEnv(SMTP_ENV);
  const { result: id } = await quietly(() => booked(env));
  const { result: r, logs } = await quietly(() => cancel(env, id, { phone: '9876543210', reason: 'I booked by mistake' }));
  assert.equal(r.status, 200);
  assert.deepEqual(r.data.emailed, []);
  const [row] = db.query('SELECT status, cancel_email_status, cancel_emailed FROM bookings WHERE id = ?', id);
  assert.deepEqual({ ...row }, { status: 'cancelled', cancel_email_status: 'failed', cancel_emailed: '[]' });
  assert.doesNotMatch(logs, /TEST Patient|9876543210|test-not-a-real-password/);
});

test('SMTP failure: callback still saved, emailed false so the page offers WhatsApp', async () => {
  const { env, db } = makeEnv(SMTP_ENV);
  const { result: r } = await quietly(() => call(env, post('/api/callback', { phone: '9876543210', name: 'TEST Caller', consent: true })));
  assert.equal(r.status, 200);
  assert.deepEqual(r.data, { ok: true, saved: true, emailed: false });
  const [row] = db.query('SELECT email_status, emailed_at FROM callbacks');
  assert.deepEqual({ ...row }, { email_status: 'failed', emailed_at: null });
});

test('without SMTP_PASS no email is attempted', async () => {
  const { env, db } = makeEnv({ ...SMTP_ENV, SMTP_PASS: '' });
  const r = await call(env, post('/api/bookings', booking()));
  assert.equal(r.data.booking.emailStatus, 'not_configured');
  assert.equal(db.query('SELECT email_status FROM bookings')[0].email_status, 'not_configured');
});
