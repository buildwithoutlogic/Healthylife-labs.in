-- 0002_backend_updates.sql
-- Additive only: new columns, tables and indexes needed by the Cloudflare Worker (src/worker.js).
-- Nothing is dropped, renamed or rewritten. 0001_init.sql is already applied and is not changed.

-- 1. Booking fields the booking page sends but 0001 had no column for
ALTER TABLE bookings ADD COLUMN patient_height TEXT;          -- cm, optional
ALTER TABLE bookings ADD COLUMN patient_weight TEXT;          -- kg, optional
ALTER TABLE bookings ADD COLUMN addr_pin TEXT;                -- home collection PIN (addr holds the address line)
ALTER TABLE bookings ADD COLUMN addr_landmark TEXT;           -- home collection landmark, optional

-- 2. Offline payment: every booking is unpaid until the lab collects payment in person
ALTER TABLE bookings ADD COLUMN payment_status TEXT NOT NULL DEFAULT 'unpaid';

-- 3. Notification outcome: not_configured | sent | partial | failed
ALTER TABLE bookings ADD COLUMN email_status TEXT;

-- 4. Duplicate-submission guard: hash of (phone, name, tests, mode, day, slot)
ALTER TABLE bookings ADD COLUMN request_hash TEXT;

-- 5. Cancellation metadata
ALTER TABLE bookings ADD COLUMN cancelled_at TEXT;
ALTER TABLE bookings ADD COLUMN cancel_reason TEXT;
ALTER TABLE bookings ADD COLUMN cancel_note TEXT;
ALTER TABLE bookings ADD COLUMN cancelled_from TEXT;          -- status before cancelling
ALTER TABLE bookings ADD COLUMN cancel_email_status TEXT;
ALTER TABLE bookings ADD COLUMN cancel_emailed TEXT;          -- JSON array, like emailed

ALTER TABLE bookings ADD COLUMN updated_at TEXT;

-- The same patient cannot hold two identical confirmed bookings (double click, resubmit).
-- Partial index: once a booking is cancelled the same booking can be made again.
CREATE UNIQUE INDEX IF NOT EXISTS idx_bookings_request_hash_active
ON bookings(request_hash) WHERE status = 'confirmed' AND request_hash IS NOT NULL;

CREATE INDEX IF NOT EXISTS idx_bookings_appointment
ON bookings(appointment_day, appointment_slot);

-- A test appears at most once in a booking
CREATE UNIQUE INDEX IF NOT EXISTS idx_booking_tests_booking_test
ON booking_tests(booking_id, test_id);

-- 6. "Get a call back" requests from the home page
CREATE TABLE IF NOT EXISTS callbacks (
    id TEXT PRIMARY KEY,
    created_at TEXT NOT NULL,
    kind TEXT NOT NULL CHECK (kind IN ('booking', 'support')),
    phone TEXT NOT NULL,
    name TEXT,
    consent INTEGER NOT NULL CHECK (consent IN (0, 1)),
    status TEXT NOT NULL DEFAULT 'new',
    email_status TEXT,
    emailed_at TEXT
);
CREATE INDEX IF NOT EXISTS idx_callbacks_phone_created ON callbacks(phone, created_at);
CREATE INDEX IF NOT EXISTS idx_callbacks_created ON callbacks(created_at);

-- 7. Rate limiting (per visitor). client is a SHA-256 hash of the visitor's IP, never the IP itself.
CREATE TABLE IF NOT EXISTS rate_events (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    bucket TEXT NOT NULL,          -- booking | callback | cancel_miss
    client TEXT NOT NULL,
    created_at INTEGER NOT NULL    -- epoch milliseconds
);
CREATE INDEX IF NOT EXISTS idx_rate_events_lookup ON rate_events(bucket, client, created_at);
CREATE INDEX IF NOT EXISTS idx_rate_events_created ON rate_events(created_at);
