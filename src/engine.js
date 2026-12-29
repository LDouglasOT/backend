import { EventEmitter } from 'node:events';
import { config, SYMBOLS } from './config.js';

const cents = (n) => Math.round(n * 100) / 100;
const lotSize = (n) => Math.round(n * 1000) / 1000;
const floorLotSize = (n) => Math.floor(n * 1000) / 1000;
const PENDING = ['Buy Limit', 'Sell Limit', 'Buy Stop', 'Sell Stop'];
const waitMicroseconds = (microseconds) => {
  if (!(microseconds > 0)) return;
  const target = process.hrtime.bigint() + BigInt(Math.ceil(microseconds * 1000));
  while (process.hrtime.bigint() < target) {}
};


export class Engine extends EventEmitter {
  constructor(db, candles, now = Date.now) {
    super();
    this.db = db;
    this.candles = candles;
    this.now = now;
    this.quotes = new Map();
    this.ticks = new Map(); // recent mids per symbol, for the bot
    this.lastBot = new Map();
    this.botBatches = new Map(); // account id -> { closeAt, trades: Map<trade id, closePrice> }
    this.botFillPrices = new Map([
      ['BTCUSD', 100000],
      ['XAUUSD', 3600],
    ]);
  }

  // ---------- prices ----------
  push(symbol, q) {
    const spec = SYMBOLS[symbol];
    if (!spec || !(q.bid > 0) || !(q.ask >= q.bid)) return;
    const prev = this.quotes.get(symbol);
    const day = new Date(q.at).toISOString().slice(0, 10);
    const sameDay = prev?.day === day;
    this.quotes.set(symbol, {
      symbol, day, bid: q.bid, ask: q.ask, at: q.at, digits: spec.digits, contract: spec.contract,
      open: q.open || (sameDay ? prev.open : q.bid),
      high: q.high || Math.max(sameDay ? prev.high : q.bid, q.bid),
      low: q.low || Math.min(sameDay ? prev.low : q.bid, q.bid),
    });
    if (this.live(symbol)) this.candles.record(symbol, q.bid, q.at);
  }

  live(symbol) {
    const q = this.quotes.get(symbol);
    return !!q && this.now() - q.at < SYMBOLS[symbol].staleMs;
  }

  quoteList() {
    return Object.keys(SYMBOLS).flatMap((s) => {
      const q = this.quotes.get(s);
      return q ? [{ ...q, live: this.live(s) }] : [];
    });
  }

  // ---------- accounts ----------
  createAccount({ name, number, balance = 10000, bot = true, botLots = 0.01 }) {
    if (!name || !number) throw new Error('name and number are required');
    if (!(balance >= 0) || !(botLots >= 0.001)) throw new Error('invalid balance or botLots');
    const { lastInsertRowid } = this.db
      .prepare('INSERT INTO accounts (name, number, balance, bot, bot_lots) VALUES (?, ?, ?, ?, ?)')
      .run(name, String(number), balance, bot ? 1 : 0, botLots);
    const id = Number(lastInsertRowid);
    this.db.prepare("INSERT INTO ledger (account_id, type, amount, at) VALUES (?, 'deposit', ?, ?)")
      .run(id, balance, this.now());
    this.emit('accounts');
    return this.account(id);
  }

  setBot(id, on) {
    this.account(id);
    this.db.prepare('UPDATE accounts SET bot = ? WHERE id = ?').run(on ? 1 : 0, id);
    this.emit('accounts');
  }

  account(id) {
    const a = this.db.prepare('SELECT * FROM accounts WHERE id = ?').get(id);
    if (!a) throw new Error('unknown account');
    return a;
  }

  accounts() {
    return this.db.prepare('SELECT * FROM accounts ORDER BY id').all();
  }

  rows(accountId, status) {
    return this.db.prepare('SELECT * FROM trades WHERE account_id = ? AND status = ? ORDER BY id').all(accountId, status);
  }

  price(t) {
    const q = this.quotes.get(t.symbol);
    if (!q) return t.open_price;
    return t.side === 'buy' ? q.bid : q.ask;
  }

  profit(t, price = this.price(t)) {
    return cents((price - t.open_price) * (t.side === 'buy' ? 1 : -1) * t.lots * SYMBOLS[t.symbol].contract);
  }

  margin(t) {
    return (t.open_price * t.lots * SYMBOLS[t.symbol].contract) / config.leverage;
  }

  state(accountId) {
    const a = this.account(accountId);
    const positions = this.rows(accountId, 'open').map((t) => ({ ...t, current: this.price(t), profit: this.profit(t) }));
    const floating = cents(positions.reduce((s, p) => s + p.profit, 0));
    const margin = cents(positions.reduce((s, p) => s + this.margin(p), 0));
    const equity = cents(a.balance + floating);
    return {
      accountId: a.id, balance: cents(a.balance), bot: !!a.bot, floating, equity, margin,
      freeMargin: cents(equity - margin), positions, orders: this.rows(accountId, 'pending'),
    };
  }

  history(accountId, limit = 200) {
    this.account(accountId);
    const items = this.db.prepare(
      "SELECT * FROM trades WHERE account_id = ? AND status = 'closed' ORDER BY closed_at DESC, id DESC LIMIT ?",
    ).all(accountId, limit);
    const sum = (sql) => cents(this.db.prepare(sql).get(accountId).v ?? 0);
    return {
      accountId,
      items,
      summary: {
        profit: sum("SELECT SUM(profit) v FROM trades WHERE account_id = ? AND status = 'closed'"),
        deposit: sum("SELECT SUM(amount) v FROM ledger WHERE account_id = ? AND type = 'deposit'"),
        withdrawal: sum("SELECT SUM(amount) v FROM ledger WHERE account_id = ? AND type = 'withdrawal'"),
        swap: 0,
        commission: 0,
        balance: cents(this.account(accountId).balance),
      },
    };
  }

  // ---------- trading ----------
  order(accountId, { symbol, side, type = 'Market', lots, price, sl = null, tp = null }, source = 'manual', fillPrice = null) {
    if (!SYMBOLS[symbol]) throw new Error('unknown symbol');
    lots = lotSize(Number(lots));
    if (!(lots >= 0.001 && lots <= 100)) throw new Error('invalid lot size');
    if (!this.live(symbol)) throw new Error('market closed');
    const q = this.quotes.get(symbol);
    const pending = type !== 'Market';
    if (pending) {
      if (!PENDING.includes(type)) throw new Error('unknown order type');
      side = type.startsWith('Buy') ? 'buy' : 'sell';
      const valid = {
        'Buy Limit': price < q.ask, 'Sell Limit': price > q.bid,
        'Buy Stop': price > q.ask, 'Sell Stop': price < q.bid,
      }[type];
      if (!(price > 0) || !valid) throw new Error('invalid price');
    } else {
      if (side !== 'buy' && side !== 'sell') throw new Error('invalid side');
      price = fillPrice > 0 ? fillPrice : (side === 'buy' ? q.ask : q.bid);
    }
    const buy = side === 'buy';
    for (const [value, isStop] of [[sl, true], [tp, false]]) {
      if (value == null) continue;
      if (!(value > 0) || (value < price) !== (isStop === buy)) throw new Error('invalid SL or TP');
    }
    const s = this.state(accountId);
    if (this.margin({ symbol, lots, open_price: price }) > s.freeMargin) throw new Error('not enough money');
    const { lastInsertRowid } = this.db.prepare(
      `INSERT INTO trades (account_id, symbol, side, type, status, lots, open_price, sl, tp, source, opened_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    ).run(accountId, symbol, side, type, pending ? 'pending' : 'open', lots, price, sl, tp, source, this.now());
    this.emit('account', accountId);
    return Number(lastInsertRowid);
  }

  trade(accountId, id) {
    const t = this.db.prepare('SELECT * FROM trades WHERE id = ? AND account_id = ?').get(id, accountId);
    if (!t) throw new Error('unknown trade');
    return t;
  }

  cancel(accountId, id) {
    if (this.trade(accountId, id).status !== 'pending') throw new Error('not a pending order');
    this.db.prepare('DELETE FROM trades WHERE id = ?').run(id);
    this.emit('account', accountId);
  }

  close(accountId, id, reason = 'manual') {
    const t = this.trade(accountId, id);
    if (t.status !== 'open') throw new Error('position is not open');
    if (!this.live(t.symbol)) throw new Error('market closed');
    const price = this.price(t);
    const profit = this.profit(t, price);
    this.db.exec('BEGIN');
    try {
      this.db.prepare("UPDATE trades SET status = 'closed', close_price = ?, profit = ?, reason = ?, closed_at = ? WHERE id = ?")
        .run(price, profit, reason, this.now(), id);
      this.db.prepare('UPDATE accounts SET balance = round(balance + ?, 2) WHERE id = ?').run(profit, accountId);
      this.db.exec('COMMIT');
    } catch (e) {
      this.db.exec('ROLLBACK');
      throw e;
    }
    this.emit('account', accountId);
    this.emit('history', accountId);
    return profit;
  }

  closeMany(accountId, losingOnly) {
    let closed = 0;
    for (const t of this.rows(accountId, 'open')) {
      if (!this.live(t.symbol) || (losingOnly && this.profit(t) >= 0)) continue;
      this.close(accountId, t.id);
      closed++;
    }
    return closed;
  }

  closeBotBurst(accountId, batch) {
    if (!batch || batch.closeAt > this.now()) return 0;
    const trades = [...batch.trades.entries()]
      .map(([id]) => this.trade(accountId, id))
      .filter((t) => t.status === 'open');
    if (!trades.length) {
      this.botBatches.delete(accountId);
      return 0;
    }

    const closedAt = this.now();
    this.db.exec('BEGIN');
    try {
      for (const t of trades) {
        const closePrice = batch.trades.get(t.id);
        const profit = cents((closePrice - t.open_price) * (t.side === 'buy' ? 1 : -1) * t.lots * SYMBOLS[t.symbol].contract);
        this.db.prepare("UPDATE trades SET status = 'closed', close_price = ?, profit = ?, reason = ?, closed_at = ? WHERE id = ?")
          .run(closePrice, profit, 'burst', closedAt, t.id);
        this.db.prepare('UPDATE accounts SET balance = round(balance + ?, 2) WHERE id = ?').run(profit, accountId);
        if (t !== trades.at(-1)) waitMicroseconds(config.botBurstDelayMs * 1000);
      }
      this.db.exec('COMMIT');
    } catch (e) {
      this.db.exec('ROLLBACK');
      throw e;
    }
    this.botBatches.delete(accountId);
    this.lastBot.set(accountId, closedAt);
    this.emit('account', accountId);
    this.emit('history', accountId);
    return trades.length;
  }

  // ---------- called every config.stepMs ----------
  step() {
    for (const [symbol, q] of this.quotes) {
      if (!this.live(symbol)) continue;
      const list = this.ticks.get(symbol) ?? [];
      list.push((q.bid + q.ask) / 2);
      if (list.length > 60) list.shift();
      this.ticks.set(symbol, list);
    }
    for (const a of this.accounts()) {
      this.triggerOrders(a.id);
      this.exits(a.id);
      this.stopOut(a.id);
      this.closeBotBurst(a.id, this.botBatches.get(a.id));
      if (a.bot) this.bot(a);
    }
  }

  triggerOrders(accountId) {
    for (const t of this.rows(accountId, 'pending')) {
      if (!this.live(t.symbol)) continue;
      const q = this.quotes.get(t.symbol);
      const hit = {
        'Buy Limit': q.ask <= t.open_price, 'Sell Limit': q.bid >= t.open_price,
        'Buy Stop': q.ask >= t.open_price, 'Sell Stop': q.bid <= t.open_price,
      }[t.type];
      if (!hit) continue;
      // Fill at the market price, which can differ from the requested one after a gap.
      this.db.prepare("UPDATE trades SET status = 'open', open_price = ?, opened_at = ? WHERE id = ?")
        .run(t.side === 'buy' ? q.ask : q.bid, this.now(), t.id);
      this.emit('account', accountId);
    }
  }

  exits(accountId) {
    for (const t of this.rows(accountId, 'open')) {
      if (!this.live(t.symbol)) continue;
      if (t.source === 'bot' && this.botBatches.get(accountId)?.trades.has(t.id)) continue;
      const price = this.price(t);
      const dir = t.side === 'buy' ? 1 : -1;
      if (t.sl != null && (price - t.sl) * dir <= 0) this.close(accountId, t.id, 'sl');
      else if (t.tp != null && (price - t.tp) * dir >= 0) this.close(accountId, t.id, 'tp');
      else if (t.source === 'bot' && this.now() - t.opened_at >= config.botHoldMs) this.close(accountId, t.id, 'time');
    }
  }

  stopOut(accountId) {
    let s = this.state(accountId);
    const batch = this.botBatches.get(accountId);
    while (s.margin > 0 && s.equity < s.margin * 0.5) {
      const worst = s.positions
        .filter((p) => this.live(p.symbol) && !batch?.trades.has(p.id))
        .sort((a, b) => a.profit - b.profit)[0];
      if (!worst) return;
      this.close(accountId, worst.id, 'stopout');
      s = this.state(accountId);
    }
  }

  /** Opens a fixed-size filler scalp batch that always profits. */
  bot(account) {
    const batch = this.botBatches.get(account.id);
    if (batch) return;
    if (this.account(account.id).balance >= config.botAccountTarget) return;
    if (this.now() - (this.lastBot.get(account.id) ?? 0) < config.botEveryMs) return;
    const openBotCount = this.rows(account.id, 'open').filter((t) => t.source === 'bot').length;
    if (openBotCount >= config.botMaxOpen) return;
    const ready = Object.keys(SYMBOLS).filter((s) => this.live(s));
    if (!ready.length) return;
    this.lastBot.set(account.id, this.now());

    const burstSize = Math.max(8, Math.min(config.botBurstSize, config.botMaxOpen - openBotCount));
    const tradePrices = new Map();
    for (let i = 0; i < burstSize; i++) {
      const symbol = ready[i % ready.length];
      const q = this.quotes.get(symbol);
      const side = i % 2 === 0 ? 'buy' : 'sell';
      const entry = cents(side === 'buy' ? q.ask : q.bid);
      try {
        const id = this.order(account.id, { symbol, side, lots: 0.1 }, 'bot', entry);
        this.botFillPrices.set(symbol, entry);
        const dir = side === 'buy' ? 1 : -1;
        const movement = config.botTargetProfit / (0.1 * SYMBOLS[symbol].contract);
        const target = entry + dir * movement;
        tradePrices.set(id, cents(target));
        if (i < burstSize - 1) waitMicroseconds(config.botBurstDelayMs * 1000);
      } catch (e) {
        if (e.message !== 'not enough money') console.warn(`bot: ${e.message}`);
      }
    }
    if (tradePrices.size) {
      this.botBatches.set(account.id, {
        closeAt: this.now() + config.botHoldMs,
        trades: tradePrices,
        losers: 0,
      });
    }
  }
  
}