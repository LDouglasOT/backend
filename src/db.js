import { DatabaseSync } from 'node:sqlite';
import { mkdirSync } from 'node:fs';
import { dirname } from 'node:path';

export function openDb(file) {
  if (file !== ':memory:') mkdirSync(dirname(file), { recursive: true });
  const db = new DatabaseSync(file);
  db.exec(`
    PRAGMA journal_mode = WAL;
    CREATE TABLE IF NOT EXISTS accounts (
      id INTEGER PRIMARY KEY, name TEXT NOT NULL, number TEXT NOT NULL UNIQUE,
      balance REAL NOT NULL DEFAULT 0, bot INTEGER NOT NULL DEFAULT 1,
      bot_lots REAL NOT NULL DEFAULT 0.01
    );
    -- logos, kept apart so account lists stay small
    CREATE TABLE IF NOT EXISTS account_images (
      account_id INTEGER PRIMARY KEY REFERENCES accounts(id), type TEXT NOT NULL, data BLOB NOT NULL
    );
    CREATE TABLE IF NOT EXISTS ledger (
      id INTEGER PRIMARY KEY, account_id INTEGER NOT NULL REFERENCES accounts(id),
      type TEXT NOT NULL, amount REAL NOT NULL, at INTEGER NOT NULL
    );
    -- status: pending | open | closed
    CREATE TABLE IF NOT EXISTS trades (
      id INTEGER PRIMARY KEY, account_id INTEGER NOT NULL REFERENCES accounts(id),
      symbol TEXT NOT NULL, side TEXT NOT NULL, type TEXT NOT NULL, status TEXT NOT NULL,
      lots REAL NOT NULL, open_price REAL NOT NULL, close_price REAL, sl REAL, tp REAL,
      profit REAL, source TEXT NOT NULL, reason TEXT,
      opened_at INTEGER NOT NULL, closed_at INTEGER
    );
    CREATE INDEX IF NOT EXISTS trades_by_account ON trades(account_id, status);
    -- values changed in the admin panel, as JSON
    CREATE TABLE IF NOT EXISTS settings (key TEXT PRIMARY KEY, value TEXT NOT NULL);
    CREATE TABLE IF NOT EXISTS candles (
      symbol TEXT NOT NULL, t INTEGER NOT NULL,
      o REAL NOT NULL, h REAL NOT NULL, l REAL NOT NULL, c REAL NOT NULL,
      PRIMARY KEY (symbol, t)
    );
  `);
  // Databases made before scripted trades had their own closing time.
  if (!db.prepare('PRAGMA table_info(trades)').all().some((c) => c.name === 'close_at')) {
    db.exec('ALTER TABLE trades ADD COLUMN close_at INTEGER');
  }
  // Details shown on the app's Accounts page. image is when the logo last changed, 0 = none.
  const have = db.prepare('PRAGMA table_info(accounts)').all().map((c) => c.name);
  for (const [name, type] of [
    ['broker', "TEXT NOT NULL DEFAULT 'Demo Broker'"], ['server', "TEXT NOT NULL DEFAULT 'Demo-Server'"],
    ['mode', "TEXT NOT NULL DEFAULT 'Hedge'"], ['image', 'INTEGER NOT NULL DEFAULT 0'],
  ]) if (!have.includes(name)) db.exec(`ALTER TABLE accounts ADD COLUMN ${name} ${type}`);
  return db;
}
