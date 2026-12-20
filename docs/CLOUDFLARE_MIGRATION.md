# Cloudflare Workers + D1 migration

Status (2026-12-20): implemented and unit-tested locally. **Not deployed.** Production D1 is unchanged.

## 1. Audit (Stage A)

| Item | Finding |
|---|---|
| `CLOUDFLARE_BACKEND.md`, `src/worker.js` | Did not exist. No Worker code before this change. |
| `wrangler.json` | Only name, compatibility date and the D1 binding. No `main`, no static assets. |
| Remote D1 `healthylife-db` | Schema identical to `0001_init.sql`; `d1_migrations` holds only `0001_init.sql`; **0 bookings, 0 booking_tests**. |
| `server/server.js` (Express) | Source of the API contract: `/api/config`, `/api/bookings`, `/api/bookings/:id/cancel`, `/api/callback`, plus Razorpay routes. Stores to `data/bookings.json` / `data/callbacks.json`; emails with nodemailer (Gmail SMTP). |
| Catalogue | `assets/data/tests.js`: `window.HL_TESTS=[[name, price], ...]`, 3,029 entries, test id = array index, all prices positive integers, no duplicate names. |
| Pricing | `book.html` and server: `discount = Math.round(subtotal * 30 / 100)`, `total = subtotal - discount`. |
| Payment | `PAYMENTS_ON = false` in `book.html`; `/api/orders` and `/api/payments/verify` are only called when it is true, so the Worker does not need them. |
| Schema gaps | 0001 has no columns for height, weight, PIN, landmark, payment status, cancellation details; no callbacks table. `patient_email` is `NOT NULL` though email is optional (stored as `''`). |
| Email | nodemailer + SMTP does not run in a Worker. No HTTP provider is configured. |
| False confirmations | `book.html` showed a **confirmed booking saved only in the browser** when the server was unreachable or answered 404/405/501, and likewise **marked a booking cancelled locally** without the server. |
| Static assets risk | Serving the project root would publish `.env`, `server/`, `data/` (patient records), `node_modules/`, `migrations/`. |
| `data/bookings.json` | 7 local bookings from the Node server (6 confirmed, 1 cancelled). Not migrated to D1. |

## 2. Architecture

```
request ──► Cloudflare
             ├── /api/*  ──► src/worker.js (run_worker_first) ──► D1 (env.DB)
             └── others  ──► static assets from dist/public (404.html for unknown pages)
```

- `scripts/build.mjs` runs before every `wrangler dev` / `wrangler deploy` (`build.command`). It
  - generates `src/generated/catalogue.js` from `assets/data/tests.js` (fails the build on a malformed entry or non-integer price), so the Worker always prices from the same file as the pages;
  - copies an **allowlist** (`index.html`, `book.html`, `intro.html`, `404.html`, `_headers`, `assets/`) to `dist/public`. Nothing else can be published.
- Online payment does not exist in the Worker. Every booking: `payment_method = 'pay_at_collection'`, `payment_status = 'unpaid'`.

### API (shapes kept compatible with `server/server.js`)

| Endpoint | Success | Errors |
|---|---|---|
| `GET /api/config` | `{brand, keyId: null, paymentsReady: false, paymentMode: "offline"}` | |
| `POST /api/bookings` | `{ok, booking:{id, status, subtotal, discountPercent, discount, total, tests[{name,price}], patient{name,email}, mode, day, slot, payment{method,status}, emailed[], emailStatus}}`; `duplicate: true` on a resubmit | 400 `invalid` + `fields`, 413, 415, 429 `too_many`, 500 `server_error` |
| `POST /api/bookings/:id/cancel` | `{ok, already, booking:{id, status, cancelled{at,reason,note}, patient{name,email}}, emailed[]}` | 400, 404 `no_match` (unknown ID and wrong phone look the same), 409 `too_late` / `not_cancellable`, 429 |
| `POST /api/callback` | `{ok, saved: true, emailed}`; `repeat: true` within 30 min | 400 (phone, name, kind, consent), 429 |
| anything else under `/api/` | | 404 `{error:"not_found"}`, 405 wrong method |

### Safeguards

- Server-side validation of every field (rules ported 1:1 from `server/server.js`, plus: real calendar dates, integer test ids, duplicate test ids rejected, consent must be `true`, note ≤ 300 chars).
- Prices, discount and total computed only on the server, in whole rupees.
- Booking + its tests written in one `db.batch()` (one transaction). A booking is reported only after that succeeds.
- Duplicate submissions: SHA-256 of (phone, name, mode, day, slot, sorted tests) with a **partial unique index** on confirmed bookings, so a double click returns the same booking.
- Cancellation needs the booking's mobile number; the `UPDATE` re-checks `status = 'confirmed' AND patient_phone = ?`; wrong guesses are limited to 8 per 15 min per visitor.
- Rate limits in D1 (`rate_events`, salted SHA-256 of the IP, never the IP): 10 bookings/h, 5 callbacks/h, 8 failed cancels/15 min.
- 50 KB body cap (streamed), JSON-only, same-origin POSTs only (`Origin` / `Sec-Fetch-Site`), no CORS.
- Errors return a generic message; logs contain error class and message only, never request bodies.
- All SQL is parameterised; no dynamic SQL.

## 3. Change log

| File | Change |
|---|---|
| `wrangler.json` | Added `main`, `build`, `assets` (`dist/public`, `run_worker_first: ["/api/*"]`, `404-page`), `vars`. Name, compatibility date, D1 binding, database id, migrations dir unchanged. |
| `migrations/0002_backend_updates.sql` | **New, additive.** 14 columns on `bookings`, 3 indexes, `callbacks` and `rate_events` tables. No drops, no data changes. `0001_init.sql` untouched. |
| `src/worker.js`, `src/lib/validate.js`, `src/lib/notify.js`, `src/package.json` | New Worker. |
| `scripts/build.mjs` | New build step (catalogue + static allowlist). |
| `tests/worker.test.mjs`, `tests/d1-sqlite.mjs` | 57 automated tests running the Worker's real SQL on the real migrations (node:sqlite). |
| `tests/integration.mjs` | End-to-end script for `wrangler dev` (local only; refuses other hosts). |
| `book.html` | Removed the browser-only "confirmed" booking and the browser-only cancellation. Failures now say plainly the booking was **not** made / **not** cancelled and give the lab's WhatsApp/phone. Confirmation text says payment is due at the lab / at collection and nothing was charged. |
| `scripts/dev-node.mjs` | Local test server: real Worker + SQLite D1 stand-in + static files with `_headers`. Testing only. |
| `book.html` (round 2) | Removed claims that a confirmation is emailed (no email provider yet); "Pay at the lab or at collection"; clearer error when the page has no booking API; heading dash no longer wraps alone on mobile. |
| Post-implementation audit | `book.html`: `maxlength` on name (80), email (254), address (300), landmark (120) to match the server. `src/worker.js`: 400 responses name the first invalid field (e.g. "That time is no longer available") instead of one generic message; `error`/`fields` unchanged. 3 new tests. `package.json` description no longer mentions Razorpay. Verified from Cloudflare's router code that `run_worker_first: ["/api/*"]` matches nested paths and that `/book.html?add=N` redirects to `/book?add=N` keeping the query. |
| `package.json` | Scripts `build`, `test`, `cf:dev`, `cf:check`, `dev:node`. Test and `dev:node` scripts need Node 22.5+ (`node:sqlite`); the Node server itself still runs on Node 20. |
| `.gitignore` | `dist/`, `src/generated/`, `.wrangler/`, `.dev.vars`. |

Not changed: `index.html` (its callback form only *offers* WhatsApp when no email went out; it never claims the lab received the request), `server/server.js` (kept until the Worker is verified in production), `_headers`, `0001_init.sql`.

## 4. Test results

| Check | Result |
|---|---|
| `npm test` (64 tests: SMTP configured but unreachable (booking/cancel/callback still saved, emailed [], status failed, no patient data or password in logs), every Worker SQL statement compiles against 0001+0002, form maxlengths match server limits, field-specific 400 messages, pricing for all 3,029 tests, valid/invalid bookings, duplicate test ids, dates, slots, home/lab address, phone normalisation, duplicate submission, DB failure with rollback, FK, rate limits, body size, content type, bad JSON, cross-site, unknown routes, cancellation incl. wrong phone / repeat / too late / invalid state / guess limit, callbacks incl. consent / repeat / limit) | **64 passed, 0 failed** |
| `node --check` on Worker, build script, Node server, all inline page scripts | Pass |
| `wrangler deploy --dry-run` (config validation + bundle) | Pass: 190 asset files from `dist/public`, bindings DB + ASSETS |
| Secrets scan, `.env` not tracked, published files allowlisted | Pass |
| `tests/integration.mjs` against `npm run dev:node` (real Worker code, SQLite stand-in for D1) | **15 passed, 0 failed** |
| Browser walkthrough in headless Edge, desktop 1366px and mobile 390px: home page, callback form (valid + no consent), full booking flow, confirmation (server ID, server total, offline-payment text), My bookings, cancel (wrong phone, "Other" needs note, success), server unreachable, static host without API, 404 page, intro page, horizontal overflow, console errors | **50 passed, 0 failed**; no unexpected console errors |
| `wrangler dev` (real workerd runtime) | **Not run**: the local Workers runtime crashes on this PC (even a hello-world Worker) because the Microsoft Visual C++ Redistributable is v14.24 (2019). Install the latest x64 redistributable, then `npm run cf:dev` and `node tests/integration.mjs`. Until then use `npm run dev:node`. |

Local testing: **Live Server (port 5500) has no booking API**, so bookings there correctly fail with "Online booking is not available on this page address". Use `npm run dev:node` and open http://localhost:8787 instead. It allows 10 bookings an hour per visitor, so delete `.wrangler/node-dev.sqlite` and restart if you hit the limit.

## 5. Email

`src/lib/notify.js` (rewritten outside this audit) sends Gmail SMTP from the Worker with `worker-mailer` over Cloudflare TCP sockets (`cloudflare:sockets`, no `nodejs_compat` needed). Settings come from `wrangler.json` vars (`SMTP_HOST`, `SMTP_PORT`, `SMTP_SECURE`, `SMTP_USER`, `MAIL_NAME`, `BOOKINGS_EMAIL_TO`) and the **`SMTP_PASS` secret**, which exists on the Cloudflare Worker (set 2026-12-20 09:23 UTC; never put it in files). Without `SMTP_PASS` nothing is attempted (`not_configured`).

Behaviour verified by tests (SMTP made unreachable): bookings, cancellations and call backs are still saved, responses carry `emailed: []`, the row records `failed`, and the pages fall back to WhatsApp. **Real delivery through Gmail has not been tested**: it only runs on Cloudflare (locally `cloudflare:sockets` is replaced by a stand-in that always fails, `tests/cf-shims.mjs`).

Points to review in `notify.js`:
- With no recipients at all (no `BOOKINGS_EMAIL_TO` and no patient email) it records `sent` with an empty list; `not_configured` would be more accurate. Not user-visible (the page reads the `emailed` list).
- The booking email says "payable at collection" for lab visits too; the page says "at the lab".
- The booking response waits for SMTP (connect/response timeouts 12 s each), so confirmation can take noticeably longer when Gmail is slow. A retry after a timeout returns the same booking (duplicate guard).
- Customer emails go to the address typed in the form, so the lab's Gmail can be made to send a confirmation to any address (limited to 10 bookings per hour per visitor). Gmail may also rate-limit or flag sending from Cloudflare IPs.

## 6. Residual risks

- Cancelling needs only booking ID + mobile number, and a mobile number is not secret. Mitigated by the guess limit; an OTP or a per-booking secret would be stronger.
- D1 rate limiting is per visitor IP and not atomic (a burst can slightly exceed it); many users behind one mobile-carrier IP share a limit. Consider a Cloudflare WAF rate-limiting rule on `/api/*` as an outer layer.
- Until email is set up, the lab learns about bookings only from the customer's WhatsApp message or by querying D1: `npx wrangler d1 execute healthylife-db --remote --command "SELECT id, created_at, patient_name, patient_phone, appointment_day, appointment_slot, mode, total, status FROM bookings ORDER BY created_at DESC LIMIT 50"`. There is no admin screen.
- "My bookings" is still per browser (localStorage). Bookings saved by the old browser-only fallback exist only in that browser; cancelling them now correctly fails with "does not match".
- Tests ran on node:sqlite (SQLite 3.50), not on D1 itself; the integration run above closes that gap.
- `_headers` CSP still allows Razorpay domains (unused). Harmless; can be tightened later.
- Do not run the Node server and the Worker as production at the same time: they write to different stores.

## 7. Deployment (needs explicit approval)

```bash
npm test                                                    # must be 64/64
npx wrangler d1 migrations apply healthylife-db --remote    # applies 0002 only (additive)
npx wrangler deploy                                         # builds, uploads Worker + dist/public
npx wrangler d1 migrations list healthylife-db --remote     # expect: no migrations to apply
```

A Worker named `healthylife-labs-in` **already exists and has been deployed before** (2026-12-17 and 2026-12-19, not from this code) and holds the `SMTP_PASS` secret. `wrangler deploy` replaces its current version; `npx wrangler rollback` restores the previous one. `wrangler.json` has no `routes`, so the deploy serves the `workers.dev` address plus any routes/domains already attached in the dashboard. Attaching `healthylife-labs.in` is a separate step once it is clear where the domain points today.

Rollback: `npx wrangler rollback` for the Worker. The 0002 columns and tables can stay; nothing in 0001 changed.
