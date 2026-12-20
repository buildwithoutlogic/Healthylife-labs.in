// End-to-end check against a running Worker (real workerd runtime + local D1).
//
//   npm run cf:dev                      (terminal 1: applies migrations to the LOCAL D1, starts wrangler dev)
//   node tests/integration.mjs http://127.0.0.1:8787   (terminal 2)
//
// Never point this at the production site: it creates (clearly marked TEST) bookings.
// Uses synthetic data only. Bookings per hour are limited to 10 per visitor, so a second run within
// the hour may see 429s: restart wrangler dev with a fresh --persist-to directory.
import assert from 'node:assert/strict';

const BASE = (process.argv[2] || 'http://127.0.0.1:8787').replace(/\/$/, '');
if (!/^http:\/\/(127\.0\.0\.1|localhost)(:\d+)?$/.test(BASE)) {
  console.error('Refusing to run against anything but a local wrangler dev address.');
  process.exit(1);
}
const IST = 330 * 60e3;
const day = n => new Date(Date.now() + IST + n * 86400e3).toISOString().slice(0, 10);
const post = async (path, body) => {
  const r = await fetch(BASE + path, { method: 'POST', headers: { 'Content-Type': 'application/json', Origin: BASE }, body: JSON.stringify(body) });
  return { status: r.status, type: r.headers.get('content-type') || '', data: await r.json().catch(() => null) };
};
const results = [];
async function check(name, fn) {
  try { await fn(); results.push(['PASS', name]); } catch (e) { results.push(['FAIL', name, e.message]); }
}
const booking = (over = {}) => ({
  tests: [0, 7], mode: 'home', day: day(1), slot: '08:30',
  patient: { name: 'TEST Integration', age: '40', gender: 'Male', phone: '9876500001', email: '', height: '', weight: '' },
  addr: { line: 'TEST 1 Integration Street', pin: '445001', land: '' }, ...over
});

let id;
await check('static: / serves the home page', async () => {
  const r = await fetch(BASE + '/'); assert.equal(r.status, 200); assert.match(await r.text(), /HealthyLife/);
});
await check('static: book.html loads (directly or via redirect)', async () => {
  const r = await fetch(BASE + '/book.html'); assert.equal(r.status, 200); assert.match(await r.text(), /confirmWithoutPayment/);
});
await check('static: catalogue script loads', async () => {
  const r = await fetch(BASE + '/assets/data/tests.js'); assert.equal(r.status, 200); assert.match(await r.text(), /HL_TESTS=/);
});
await check('static: unknown page gets 404.html', async () => {
  const r = await fetch(BASE + '/no-such-page'); assert.equal(r.status, 404); assert.match(r.headers.get('content-type'), /html/);
});
await check('static: private files are not published', async () => {
  for (const p of ['/.env', '/server/server.js', '/data/bookings.json', '/migrations/0001_init.sql', '/wrangler.json', '/package.json']) {
    const r = await fetch(BASE + p); assert.equal(r.status, 404, p);
  }
});
await check('api: unknown route is JSON 404', async () => {
  const r = await post('/api/nope', {}); assert.equal(r.status, 404); assert.match(r.type, /json/);
});
await check('api: config says offline payment', async () => {
  const r = await fetch(BASE + '/api/config'); assert.deepEqual((await r.json()).paymentsReady, false);
});
await check('api: valid booking saved in D1', async () => {
  const r = await post('/api/bookings', booking());
  assert.equal(r.status, 200, JSON.stringify(r.data));
  assert.equal(r.data.booking.payment.status, 'unpaid');
  id = r.data.booking.id;
});
await check('api: duplicate submission returns same ID', async () => {
  const r = await post('/api/bookings', booking()); assert.equal(r.data.booking.id, id); assert.equal(r.data.duplicate, true);
});
await check('api: invalid booking rejected', async () => {
  const r = await post('/api/bookings', booking({ tests: [3, 3] })); assert.equal(r.status, 400);
});
await check('api: cancellation with wrong phone refused', async () => {
  const r = await post(`/api/bookings/${id}/cancel`, { phone: '9123400000', reason: 'I booked by mistake' }); assert.equal(r.status, 404);
});
await check('api: valid cancellation', async () => {
  const r = await post(`/api/bookings/${id}/cancel`, { phone: '9876500001', reason: 'I booked by mistake', note: '' });
  assert.equal(r.status, 200); assert.equal(r.data.already, false);
});
await check('api: repeat cancellation says already', async () => {
  const r = await post(`/api/bookings/${id}/cancel`, { phone: '9876500001', reason: 'I booked by mistake' }); assert.equal(r.data.already, true);
});
await check('api: callback saved', async () => {
  const r = await post('/api/callback', { phone: '9876500002', name: 'TEST Integration', kind: 'booking', consent: true });
  assert.equal(r.status, 200); assert.equal(r.data.saved, true);
});
await check('api: callback without consent refused', async () => {
  const r = await post('/api/callback', { phone: '9876500003', consent: false }); assert.equal(r.status, 400);
});

for (const [s, n, m] of results) console.log(`${s}  ${n}${m ? '  -> ' + m : ''}`);
const failed = results.filter(r => r[0] === 'FAIL').length;
console.log(`\n${results.length - failed} passed, ${failed} failed`);
process.exit(failed ? 1 : 0);
