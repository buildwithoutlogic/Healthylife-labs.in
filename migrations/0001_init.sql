-- 1. Main bookings table
CREATE TABLE IF NOT EXISTS bookings (
    id TEXT PRIMARY KEY,
    created_at TEXT NOT NULL,
    status TEXT NOT NULL,

    subtotal INTEGER NOT NULL,
    discount_percent REAL DEFAULT 0,
    discount INTEGER DEFAULT 0,
    total INTEGER NOT NULL,

    patient_name TEXT NOT NULL,
    patient_age TEXT,
    patient_gender TEXT,
    patient_phone TEXT,
    patient_email TEXT NOT NULL,

    mode TEXT NOT NULL,
    addr TEXT,

    appointment_day TEXT,
    appointment_slot TEXT,

    payment_method TEXT,

    emailed TEXT DEFAULT '[]',
    emailed_at TEXT
);

-- 2. Booking tests table
CREATE TABLE IF NOT EXISTS booking_tests (
    id INTEGER PRIMARY KEY AUTOINCREMENT,

    booking_id TEXT NOT NULL,
    test_id INTEGER,
    test_name TEXT NOT NULL,
    price INTEGER NOT NULL,

    FOREIGN KEY (booking_id)
        REFERENCES bookings(id)
        ON DELETE CASCADE
);

-- 3. Indexes for faster searches
CREATE INDEX IF NOT EXISTS idx_bookings_email
ON bookings(patient_email);

CREATE INDEX IF NOT EXISTS idx_bookings_phone
ON bookings(patient_phone);

CREATE INDEX IF NOT EXISTS idx_bookings_status
ON bookings(status);

CREATE INDEX IF NOT EXISTS idx_booking_tests_booking
ON booking_tests(booking_id);