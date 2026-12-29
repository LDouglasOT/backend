import { config } from './config.js';

const WEEK = 604800;
const MONDAY = 345600; // 1970-01-05

/** Start (epoch seconds, UTC) of the candle containing t. */
export function bucket(t, minutes) {
  if (minutes === 43200) {
    const d = new Date(t * 1000);
    return Date.UTC(d.getUTCFullYear(), d.getUTCMonth(), 1) / 1000;
  }
  if (minutes === 10080) return Math.floor((t - MONDAY) / WEEK) * WEEK + MONDAY;
  return Math.floor(t / (minutes * 60)) * minutes * 60;
}

/** rows must be sorted oldest first. */
export function aggregate(rows, minutes) {
  const out = [];
  for (const r of rows) {
    const t = bucket(r.t, minutes);
    const last = out.at(-1);
    if (last?.t === t) {
      last.h = Math.max(last.h, r.h);
      last.l = Math.min(last.l, r.l);
      last.c = r.c;
    } else out.push({ t, o: r.o, h: r.h, l: r.l, c: r.c });
  }
  return out;
}

async function getJson(url) {
  const res = await fetch(url, {
    headers: { 'User-Agent': 'demo-trader' },
    signal: AbortSignal.timeout(8000),
  });
  if (!res.ok) throw new Error(`HTTP ${res.status}`);
  return res.json();
}

async function coinbase(minutes) {
  const g = [86400, 21600, 3600, 900, 300, 60].find((s) => (minutes * 60) % s === 0);
  const rows = await getJson(`https://api.exchange.coinbase.com/products/BTC-USD/candles?granularity=${g}`);
  // [time, low, high, open, close, volume], newest first
  return rows.map(([t, l, h, o, c]) => ({ t, o, h, l, c })).reverse();
}

const INTERVALS = { 1: '1min', 5: '5min', 15: '15min', 30: '30min', 60: '1h', 240: '4h', 1440: '1day', 10080: '1week', 43200: '1month' };

async function twelve(minutes) {
  if (!config.twelveKey) return [];
  const data = await getJson(
    `https://api.twelvedata.com/time_series?symbol=XAU/USD&interval=${INTERVALS[minutes]}` +
    `&outputsize=400&timezone=UTC&apikey=${config.twelveKey}`);
  if (!data.values) throw new Error(data.message || 'no data');
  return data.values.map((v) => ({
    t: Date.parse(`${v.datetime.replace(' ', 'T')}Z`) / 1000,
    o: +v.open, h: +v.high, l: +v.low, c: +v.close,
  })).reverse();
}

export function candleStore(db) {
  const upsert = db.prepare(`
    INSERT INTO candles (symbol, t, o, h, l, c) VALUES (?, ?, ?, ?, ?, ?)
    ON CONFLICT(symbol, t) DO UPDATE SET
      h = max(h, excluded.h), l = min(l, excluded.l), c = excluded.c`);
  const recent = db.prepare('SELECT t, o, h, l, c FROM candles WHERE symbol = ? ORDER BY t DESC LIMIT 20000');
  const cache = new Map();

  return {
    record(symbol, price, ms = Date.now()) {
      upsert.run(symbol, bucket(ms / 1000, 1), price, price, price, price);
    },
    async history(symbol, minutes) {
      if (!INTERVALS[minutes]) throw new Error('unknown timeframe');
      const key = `${symbol}:${minutes}`;
      let hit = cache.get(key);
      if (!hit || Date.now() - hit.at > 60_000) {
        let rows = [];
        try {
          rows = symbol === 'BTCUSD' ? await coinbase(minutes) : await twelve(minutes);
        } catch (e) {
          console.warn(`candle history ${key}: ${e.message}`);
        }
        hit = { at: Date.now(), rows };
        cache.set(key, hit);
      }
      // Remote history first, then our own recorded ticks on top.
      const merged = new Map(aggregate(hit.rows, minutes).map((c) => [c.t, c]));
      for (const c of aggregate(recent.all(symbol).reverse(), minutes)) {
        const r = merged.get(c.t);
        merged.set(c.t, r ? { t: c.t, o: r.o, h: Math.max(r.h, c.h), l: Math.min(r.l, c.l), c: c.c } : c);
      }
      return [...merged.values()].sort((a, b) => a.t - b.t).slice(-400);
    },
  };
}
