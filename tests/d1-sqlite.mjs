// Minimal D1-compatible database on node:sqlite, for unit tests only.
// Runs the real migrations/*.sql and the Worker's real SQL. Mirrors the D1 behaviour the Worker
// relies on: prepare().bind().first()/all()/run(), batch() as one transaction, foreign keys on,
// and an error when a bound value is undefined.
import { DatabaseSync } from 'node:sqlite';
import { readFileSync, readdirSync } from 'node:fs';
import { join, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';

const MIGRATIONS = join(dirname(fileURLToPath(import.meta.url)), '..', 'migrations');

class Stmt {
  constructor(d1, sql, args = []) { this.d1 = d1; this.sql = sql; this.args = args; }
  bind(...args) {
    if (args.some(a => a === undefined)) throw new Error('D1_TYPE_ERROR: Type undefined is not supported');
    return new Stmt(this.d1, this.sql, args);
  }
  _check() { this.d1._maybeFail(this.sql); }
  async first(col) {
    this._check();
    const r = this.d1.db.prepare(this.sql).get(...this.args);
    if (!r) return null;
    return col ? r[col] : { ...r };
  }
  async all() {
    this._check();
    return { success: true, results: this.d1.db.prepare(this.sql).all(...this.args).map(r => ({ ...r })), meta: {} };
  }
  async run() { return this._runSync(); }
  _runSync() {
    this._check();
    const r = this.d1.db.prepare(this.sql).run(...this.args);
    return { success: true, meta: { changes: Number(r.changes), last_row_id: Number(r.lastInsertRowid) } };
  }
}

export class FakeD1 {
  // file: ':memory:' (tests) or a path (local dev server). Migrations are applied once each,
  // recorded in d1_migrations like wrangler does.
  constructor(file = ':memory:') {
    this.db = new DatabaseSync(file);
    this.db.exec('PRAGMA foreign_keys = ON');
    this.failOn = null;   // RegExp: statements whose SQL matches throw, to simulate a D1 outage
    this.db.exec('CREATE TABLE IF NOT EXISTS d1_migrations (id INTEGER PRIMARY KEY AUTOINCREMENT, name TEXT UNIQUE, applied_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP NOT NULL)');
    const done = new Set(this.db.prepare('SELECT name FROM d1_migrations').all().map(r => r.name));
    for (const f of readdirSync(MIGRATIONS).filter(f => f.endsWith('.sql')).sort()) {
      if (done.has(f)) continue;
      this.db.exec('BEGIN');
      try {
        this.db.exec(readFileSync(join(MIGRATIONS, f), 'utf8'));
        this.db.prepare('INSERT INTO d1_migrations (name) VALUES (?)').run(f);
        this.db.exec('COMMIT');
      } catch (e) { this.db.exec('ROLLBACK'); throw e; }
    }
  }
  _maybeFail(sql) { if (this.failOn && this.failOn.test(sql)) throw new Error('D1_ERROR: simulated outage'); }
  prepare(sql) { return new Stmt(this, sql); }
  async batch(stmts) {
    this.db.exec('BEGIN');
    try {
      const out = stmts.map(s => s._runSync());
      this.db.exec('COMMIT');
      return out;
    } catch (e) {
      this.db.exec('ROLLBACK');
      throw new Error('D1_ERROR: ' + e.message);
    }
  }
  query(sql, ...args) { return this.db.prepare(sql).all(...args).map(r => ({ ...r })); }
}
