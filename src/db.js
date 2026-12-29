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
    CREATE TABLE IF NOT EXISTS candles (
      symbol TEXT NOT NULL, t INTEGER NOT NULL,
      o REAL NOT NULL, h REAL NOT NULL, l REAL NOT NULL, c REAL NOT NULL,
      PRIMARY KEY (symbol, t)
    );
  `);
  return db;
}
