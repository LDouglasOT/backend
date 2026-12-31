import { EventEmitter } from 'node:events';
import { config, SYMBOLS } from './config.js';

const cents = (n) => Math.round(n * 100) / 100;
const lotSize = (n) => Math.round(n * 1000) / 1000;
const PENDING = ['Buy Limit', 'Sell Limit', 'Buy Stop', 'Sell Stop'];

// Price samples (one per step) in the bot's fast and slow averages.
const FAST = 10;
const SLOW = 60;
// Scripted rounds last 0.5x to 1.5x config.botRoundMs. The rest are shares of the round's own length:
// entries, then the trades close one by one around a random point, then a gap.
// Some rounds hold 2 positions, which close in the next round after its entries.
const ENTRY_END = 0.55;
const ROUND_CLOSE = [0.7, 0.92];
const CLOSE_SPREAD = 0.07; // each trade closes up to this much before or after that point
const HELD_CLOSE = [0.58, 0.8];
const LOT_SPREAD = 0.1; // lots vary by up to 10% around the round's size, and by at least one 0.01 step
const HOLD_SLOTS = 6; // held positions are picked from the first entries of a round
// Scripted bot trades have a target but no stop; real bot trades always have both.
const isScripted = (t) => t.source === 'bot' && t.sl == null && t.tp != null;
const mean = (list) => list.reduce((s, n) => s + n, 0) / list.length;

const ACCOUNT_MODES = ['Hedge', 'Netting']; // only a label: positions always hedge

function readImage(base64) {
  const data = Buffer.from(String(base64), 'base64');
  if (data.length > 700_000) throw new Error('image is too large');
  if (data.subarray(0, 8).toString('hex') === '89504e470d0a1a0a') return { type: 'image/png', data };
  if (data.subarray(0, 3).toString('hex') === 'ffd8ff') return { type: 'image/jpeg', data };
  throw new Error('image must be a PNG or JPEG');
}

export class Engine extends EventEmitter {
  constructor(db, candles, now = Date.now, random = Math.random) {
    super();
    this.db = db;
    this.candles = candles;
    this.now = now;
    this.random = random;
    this.quotes = new Map();
    this.ticks = new Map(); // recent mids per symbol, for the bot
    this.rounds = new Map(); // account id -> the current scripted round
    this.leans = new Map(); // account id -> how the scripted bot leans, and for how many more trades
    this.nextBot = new Map(); // account id -> earliest time of the next bot entry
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

  /**
   * Starts or stops the bot. Stopping closes every open trade, manual ones too. Trades whose
   * market is closed are marked to close with the next live price: see exits().
   */
  setBot(id, on) {
    const stopping = !on && !!this.account(id).bot;
    this.db.prepare('UPDATE accounts SET bot = ? WHERE id = ?').run(on ? 1 : 0, id);
    let closed = 0;
    let waiting = 0;
    if (stopping) {
      this.rounds.delete(id);
      closed = this.closeMany(id, false, 'stopped');
      waiting = Number(this.db.prepare("UPDATE trades SET close_at = ? WHERE account_id = ? AND status = 'open'")
        .run(this.now(), id).changes);
    }
    this.emit('accounts');
    this.emit('account', id);
    return { closed, waiting };
  }

  /** Changes only the given fields. image is a base64 PNG or JPEG, or null to remove it. */
  updateAccount(id, { botLots, bot, image, ...rest }) {
    const a = this.account(id);
    const next = { name: a.name, number: a.number, broker: a.broker, server: a.server };
    for (const key of Object.keys(next)) {
      if (rest[key] === undefined) continue;
      const text = typeof rest[key] === 'string' ? rest[key].trim() : '';
      if (!text) throw new Error(`${key} is required`);
      if (text.length > 40) throw new Error(`${key} can have at most 40 characters`);
      next[key] = text;
    }
    const mode = rest.mode ?? a.mode;
    if (!ACCOUNT_MODES.includes(mode)) throw new Error(`mode must be one of ${ACCOUNT_MODES.join(', ')}`);
    if (this.db.prepare('SELECT 1 FROM accounts WHERE number = ? AND id <> ?').get(next.number, id)) {
      throw new Error('another account already has this number');
    }
    if (botLots !== undefined && !(typeof botLots === 'number' && botLots >= 0.001 && botLots <= 100)) {
      throw new Error('minimum lots must be between 0.001 and 100');
    }
    if (bot !== undefined && typeof bot !== 'boolean') throw new Error('bot must be on or off');
    const picture = image == null ? null : readImage(image);
    this.db.exec('BEGIN');
    try {
      this.db.prepare('UPDATE accounts SET name = ?, number = ?, broker = ?, server = ?, mode = ?, bot_lots = ? WHERE id = ?')
        .run(next.name, next.number, next.broker, next.server, mode, botLots ?? a.bot_lots, id);
      if (image !== undefined) {
        this.db.prepare('DELETE FROM account_images WHERE account_id = ?').run(id);
        if (picture) {
          this.db.prepare('INSERT INTO account_images (account_id, type, data) VALUES (?, ?, ?)').run(id, picture.type, picture.data);
        }
        this.db.prepare('UPDATE accounts SET image = ? WHERE id = ?').run(picture ? this.now() : 0, id);
      }
      this.db.exec('COMMIT');
    } catch (e) {
      this.db.exec('ROLLBACK');
      throw e;
    }
    if (bot !== undefined) this.setBot(id, bot);
    this.emit('accounts');
    this.emit('account', id);
  }

  image(id) {
    return this.db.prepare('SELECT type, data FROM account_images WHERE account_id = ?').get(id);
  }

  /** Changes the balance and keeps the trades. The difference is booked as a deposit or withdrawal. */
  setBalance(id, balance) {
    this.changeBalance(id, balance, false);
  }

  /** Deletes the account's trades and starts again from one deposit. */
  resetAccount(id, balance) {
    this.changeBalance(id, balance, true);
    this.rounds.delete(id);
    this.leans.delete(id);
    this.nextBot.delete(id);
  }

  changeBalance(id, balance, clear) {
    const a = this.account(id);
    if (typeof balance !== 'number' || !(balance >= 0 && balance <= 1e12)) throw new Error('invalid balance');
    balance = cents(balance);
    const change = clear ? balance : cents(balance - a.balance);
    this.db.exec('BEGIN');
    try {
      if (clear) {
        this.db.prepare('DELETE FROM trades WHERE account_id = ?').run(id);
        this.db.prepare('DELETE FROM ledger WHERE account_id = ?').run(id);
      }
      this.db.prepare('UPDATE accounts SET balance = ? WHERE id = ?').run(balance, id);
      if (change) {
        this.db.prepare('INSERT INTO ledger (account_id, type, amount, at) VALUES (?, ?, ?, ?)')
          .run(id, change > 0 ? 'deposit' : 'withdrawal', Math.abs(change), this.now());
      }
      this.db.exec('COMMIT');
    } catch (e) {
      this.db.exec('ROLLBACK');
      throw e;
    }
    this.emit('accounts');
    this.emit('account', id);
    this.emit('history', id);
  }

  /** One line per account for the admin panel. */
  overview() {
    const closed = this.db.prepare(
      "SELECT count(*) n, coalesce(sum(profit), 0) profit FROM trades WHERE account_id = ? AND status = 'closed'");
    return this.accounts().map((a) => {
      const s = this.state(a.id);
      const c = closed.get(a.id);
      return {
        id: a.id, name: a.name, number: a.number, bot: !!a.bot, botLots: a.bot_lots,
        broker: a.broker, server: a.server, mode: a.mode, image: a.image,
        balance: s.balance, equity: s.equity, floating: s.floating, margin: s.margin,
        open: s.positions.length, openLots: lotSize(s.positions.reduce((sum, p) => sum + p.lots, 0)),
        closed: c.n, closedProfit: cents(c.profit),
      };
    });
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
    if (isScripted(t)) return this.scriptedPrice(t);
    const q = this.quotes.get(t.symbol);
    if (!q) return t.open_price;
    return t.side === 'buy' ? q.bid : q.ask;
  }

  between([min, max]) {
    return min + (max - min) * this.random();
  }

  /** The account's current round, with the entries (by order) that it holds into the next one. */
  scriptedRound(accountId) {
    const now = this.now();
    const prev = this.rounds.get(accountId);
    const prevEnd = prev ? prev.start + prev.length : 0;
    if (prev && now < prevEnd) return prev;
    const length = () => config.botRoundMs * this.between([0.5, 1.5]);
    // Follow straight on from the last round, unless the bot was off or stopped for a while.
    const follows = prev && now < prevEnd + prev.next;
    const held = [];
    if (this.random() < config.botHoldChance) {
      const first = Math.floor(this.random() * HOLD_SLOTS);
      held.push(first, (first + 1 + Math.floor(this.random() * (HOLD_SLOTS - 1))) % HOLD_SLOTS);
    }
    const r = {
      start: follows ? prevEnd : now,
      length: follows ? prev.next : length(),
      next: length(), // known ahead so held trades can close inside the next round
      close: this.between(ROUND_CLOSE),
      held, entries: 0,
    };
    this.rounds.set(accountId, r);
    return r;
  }

  /** Closing time for the next entry of a round. */
  scriptedClose(r) {
    if (r.held.includes(r.entries++)) return Math.round(r.start + r.length + r.next * this.between(HELD_CLOSE));
    return Math.round(r.start + r.length * (r.close + this.between([-CLOSE_SPREAD, CLOSE_SPREAD])));
  }

  /** When a scripted trade closes. */
  scriptedEnd(t) {
    if (t.close_at != null) return t.close_at;
    return t.opened_at + config.botRoundMs / 2; // trades from before closing times were saved
  }

  /** Made-up price: moves from the entry to a win or loss, independent of the market. */
  scriptedPrice(t) {
    const end = this.scriptedEnd(t);
    const p = Math.min(1, Math.max(0, (this.now() - t.opened_at) / Math.max(1, end - t.opened_at)));
    const wobble = 0.2 * Math.sin(this.now() / 300 + t.id) * p * (1 - p);
    // Spreads losers evenly over trade ids, e.g. exactly 1 in 10 at a 0.9 win rate.
    const lossRate = Math.round((1 - config.botWinRate) * 1e4) / 1e4;
    const loses = Math.floor((t.id + 1) * lossRate) > Math.floor(t.id * lossRate);
    const share = (0.15 + 0.85 * p + wobble) * (loses ? -0.7 : 1);
    return Number((t.open_price + (t.tp - t.open_price) * share).toFixed(SYMBOLS[t.symbol].digits));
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
  order(accountId, { symbol, side, type = 'Market', lots, price, sl = null, tp = null }, source = 'manual') {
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
      price = side === 'buy' ? q.ask : q.bid;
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
    if (!isScripted(t) && !this.live(t.symbol)) throw new Error('market closed');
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
    if (t.source === 'bot' && !isScripted(t) && profit < 0) {
      const resume = this.now() + config.botLossPauseMs;
      this.nextBot.set(accountId, Math.max(this.nextBot.get(accountId) ?? 0, resume));
    }
    this.emit('account', accountId);
    this.emit('history', accountId);
    return profit;
  }

  closeMany(accountId, losingOnly, reason = 'manual') {
    let closed = 0;
    for (const t of this.rows(accountId, 'open')) {
      if ((!isScripted(t) && !this.live(t.symbol)) || (losingOnly && this.profit(t) >= 0)) continue;
      this.close(accountId, t.id, reason);
      closed++;
    }
    return closed;
  }

  // ---------- called every config.stepMs ----------
  step() {
    for (const [symbol, q] of this.quotes) {
      if (!this.live(symbol)) continue;
      const list = this.ticks.get(symbol) ?? [];
      list.push((q.bid + q.ask) / 2);
      if (list.length > SLOW) list.shift();
      this.ticks.set(symbol, list);
    }
    for (const a of this.accounts()) {
      this.triggerOrders(a.id);
      this.exits(a.id);
      this.stopOut(a.id);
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
      if (isScripted(t)) {
        // Not tied to the feed, so a stalled market can't leave these open.
        if (this.now() >= this.scriptedEnd(t)) this.close(accountId, t.id, 'scripted');
        continue;
      }
      if (!this.live(t.symbol)) continue;
      if (t.close_at != null && this.now() >= t.close_at) {
        this.close(accountId, t.id, 'stopped');
        continue;
      }
      const price = this.price(t);
      const dir = t.side === 'buy' ? 1 : -1;
      if (t.sl != null && (price - t.sl) * dir <= 0) this.close(accountId, t.id, 'sl');
      else if (t.tp != null && (price - t.tp) * dir >= 0) this.close(accountId, t.id, 'tp');
      else if (t.source === 'bot' && this.now() - t.opened_at >= config.botHoldMs) this.close(accountId, t.id, 'time');
    }
  }

  stopOut(accountId) {
    let s = this.state(accountId);
    while (s.margin > 0 && s.equity < s.margin * 0.5) {
      const worst = s.positions
        .filter((p) => this.live(p.symbol))
        .sort((a, b) => a.profit - b.profit)[0];
      if (!worst) return;
      this.close(accountId, worst.id, 'stopout');
      s = this.state(accountId);
    }
  }

  /** Short-term momentum: 'buy', 'sell' or null when the market is too quiet. */
  signal(symbol) {
    const list = this.ticks.get(symbol) ?? [];
    if (list.length < SLOW) return null;
    const q = this.quotes.get(symbol);
    const gap = mean(list.slice(-FAST)) - mean(list);
    const threshold = Math.max((q.ask - q.bid) * 0.25, q.bid * 0.00001);
    if (Math.abs(gap) < threshold) return null;
    return gap > 0 ? 'buy' : 'sell';
  }

  /**
   * Side of the next scripted trade. The bot leans towards buying or selling by a random
   * amount for a random number of trades, so streaks and switches follow no fixed pattern.
   */
  scriptedSide(accountId) {
    let lean = this.leans.get(accountId);
    if (!lean?.left) {
      lean = { buy: 0.25 + 0.5 * this.random(), left: 2 + Math.floor(this.random() * 14) };
      this.leans.set(accountId, lean);
    }
    lean.left--;
    return this.random() < lean.buy ? 'buy' : 'sell';
  }

  /** Random size near base, in 0.01 steps within min and max. 0 when nothing that close fits. */
  mixedLots(base, min, max) {
    const steps = Math.max(1, Math.round((base * LOT_SPREAD) / 0.01));
    const down = Math.min(steps, Math.floor((base - min) / 0.01 + 1e-6));
    const up = Math.min(steps, Math.floor((max - base) / 0.01 + 1e-6));
    if (up < -down) return 0;
    return lotSize(base + (Math.floor(this.random() * (up + down + 1)) - down) * 0.01);
  }

  /** Stop distance: wide enough to survive the spread and the recent price range. */
  stopDistance(symbol) {
    const q = this.quotes.get(symbol);
    const list = this.ticks.get(symbol);
    const range = Math.max(...list) - Math.min(...list);
    return Math.max((q.ask - q.bid) * 3, range, q.bid * 0.00015);
  }

  /**
   * With config.botScripted, trades run in rounds at made-up prices (see scriptedPrice)
   * on config.botSymbol. Each round closes at about the same time, except for 2 positions that some rounds
   * hold until the next round has added its entries. Otherwise this is a real momentum scalper.
   *
   * Opens at most one position per call, sized by equity, at the
   * live bid/ask. in real mode exits() closes it on SL, TP or the time limit, so it can lose.
   */
  bot(account) {
    if (this.now() < (this.nextBot.get(account.id) ?? 0)) return;
    const round = config.botScripted ? this.scriptedRound(account.id) : null;
    if (round && this.now() > round.start + round.length * ENTRY_END) return;
    const s = this.state(account.id);
    if (config.botAccountTarget > 0 && s.balance >= config.botAccountTarget) return;
    const open = s.positions.filter((t) => t.source === 'bot');
    if (open.length >= config.botMaxOpen) return;

    const symbols = config.botScripted ? [config.botSymbol] : Object.keys(SYMBOLS);
    const maxPerSymbol = config.botScripted ? config.botMaxOpen : config.botMaxPerSymbol;
    const setups = symbols.flatMap((symbol) => {
      if (!this.live(symbol)) return [];
      const same = open.filter((t) => t.symbol === symbol);
      const side = config.botScripted
        ? this.scriptedSide(account.id)
        : this.signal(symbol);
      if (!side || same.length >= maxPerSymbol) return [];
      // The real bot adds to a move, but never hedges against an open position.
      if (!config.botScripted && same.some((t) => t.side !== side)) return [];
      return [{ symbol, side }];
    });
    if (!setups.length) return;
    const { symbol, side } = setups[Math.floor(this.random() * setups.length)];

    const { bid, ask } = this.quotes.get(symbol);
    const { contract, digits } = SYMBOLS[symbol];
    const entry = side === 'buy' ? ask : bid;
    const dir = side === 'buy' ? 1 : -1;
    const stop = this.stopDistance(symbol);
    const marginLeft = s.equity * config.botMaxMargin - s.margin;
    const maxLots = (marginLeft * config.leverage) / (entry * contract);
    const minLots = Math.min(Math.max(0.01, account.bot_lots), config.botMaxLots);
    // Grows with equity, but ever more slowly as it nears botMaxLots.
    const linear = (s.equity / 1000) * config.botLotsPer1000;
    let lots = (linear * config.botMaxLots) / (linear + config.botMaxLots);
    if (!config.botScripted) lots = Math.min(lots, (s.equity * config.botRisk) / (stop * contract));
    // Whole 0.01 steps; the small offset keeps e.g. 0.29 from flooring to 0.28.
    lots = Math.max(minLots, Math.floor(Math.min(lots, maxLots, config.botMaxLots) * 100 + 1e-6) / 100);

    const every = round ? (round.length * ENTRY_END) / config.botMaxOpen : config.botEveryMs;
    // Uneven gaps between entries: 0.5x to 1.5x the average.
    this.nextBot.set(account.id, this.now() + every * (0.5 + this.random()));
    if (round) {
      round.lots ??= lots; // one size per round, so its trades stay close together
      lots = this.mixedLots(round.lots, minLots, Math.min(maxLots, config.botMaxLots));
    }
    if (!lots || lots > maxLots) return;
    try {
      const id = this.order(account.id, {
        symbol, side, lots,
        sl: config.botScripted ? null : Number((entry - dir * stop).toFixed(digits)),
        tp: Number((entry + dir * stop * config.botRewardRatio).toFixed(digits)),
      }, 'bot');
      if (round) this.db.prepare('UPDATE trades SET close_at = ? WHERE id = ?').run(this.scriptedClose(round), id);
    } catch (e) {
      if (e.message !== 'not enough money') console.warn(`bot: ${e.message}`);
    }
  }
}
