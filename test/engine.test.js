import test from 'node:test';
import assert from 'node:assert/strict';
import { openDb } from '../src/db.js';
import { candleStore, aggregate } from '../src/candles.js';
import { Engine } from '../src/engine.js';
import { config } from '../src/config.js';

function setup() {
  let clock = Date.parse('2026-12-29T12:00:00Z');
  const db = openDb(':memory:');
  const engine = new Engine(db, candleStore(db), () => clock);
  const a = engine.createAccount({ name: 'T', number: '1', balance: 10000, bot: false });
  const price = (bid, symbol = 'XAUUSD') => engine.push(symbol, { bid, ask: bid + 0.2, at: clock });
  return { engine, id: a.id, price, wait: (ms) => (clock += ms) };
}

test('profit includes the spread and lands in history', () => {
  const { engine, id, price } = setup();
  price(3600);
  const t = engine.order(id, { symbol: 'XAUUSD', side: 'buy', lots: 0.1 });
  price(3602);
  assert.equal(engine.close(id, t), 18);
  assert.equal(engine.state(id).balance, 10018);
  assert.equal(engine.history(id).summary.profit, 18);
});

test('SL closes a losing sell; pending orders fill', () => {
  const { engine, id, price } = setup();
  price(3600);
  engine.order(id, { symbol: 'XAUUSD', side: 'sell', lots: 0.01, sl: 3601 });
  engine.order(id, { symbol: 'XAUUSD', type: 'Buy Stop', lots: 0.01, price: 3601 });
  price(3601.5);
  engine.step();
  assert.equal(engine.history(id).items[0].reason, 'sl');
  assert.equal(engine.state(id).positions.length, 1);
});

test('rejects stale prices, bad stops and oversize orders', () => {
  const { engine, id, price, wait } = setup();
  price(3600);
  assert.throws(() => engine.order(id, { symbol: 'XAUUSD', side: 'buy', lots: 0.01, sl: 3700 }), /SL/);
  assert.throws(() => engine.order(id, { symbol: 'XAUUSD', side: 'buy', lots: 100 }), /money/);
  wait(600_000);
  assert.throws(() => engine.order(id, { symbol: 'XAUUSD', side: 'buy', lots: 0.01 }), /closed/);
});

function botSetup(t, scripted = false) {
  const old = config.botScripted;
  config.botScripted = scripted;
  t.after(() => { config.botScripted = old; });
  const ctx = setup();
  const { engine, id, price, wait } = ctx;
  engine.random = () => 0.5;
  engine.db.prepare('UPDATE accounts SET balance = 1000 WHERE id = ?').run(id);
  engine.setBot(id, true);
  const tick = (bid) => { price(bid); engine.step(); wait(100); };
  const bots = () => engine.state(id).positions.filter((t) => t.source === 'bot');
  return { ...ctx, tick, bots };
}

test('bot stays out of a flat market', (t) => {
  const { tick, bots } = botSetup(t);
  for (let i = 0; i < 200; i++) tick(3600);
  assert.equal(bots().length, 0);
});

test('bot enters one small position at a time, at the market price', (ctx) => {
  const { engine, id, tick, bots } = botSetup(ctx);
  let before = 0;
  for (let i = 0; i < 150; i++) {
    tick(3600 + i * 0.01);
    const open = bots();
    assert.ok(open.length - before <= 1);
    if (open.length > before) assert.equal(open.at(-1).open_price, engine.quotes.get('XAUUSD').ask);
    before = open.length;
  }
  const open = bots();
  assert.ok(open.length >= 2 && open.length <= config.botMaxPerSymbol);
  for (const t of open) {
    assert.equal(t.side, 'buy');
    assert.ok(t.lots <= engine.account(id).bot_lots);
    assert.ok((t.open_price - t.sl) * t.lots * 100 <= 1000 * config.botRisk + 0.01);
  }
  for (let i = 1; i < open.length; i++) {
    assert.ok(open[i].opened_at - open[i - 1].opened_at >= config.botEveryMs * 0.5);
  }
});

test('bot takes real losses and pauses after them', (ctx) => {
  const { engine, id, tick, bots } = botSetup(ctx);
  let bid = 3600;
  while (!bots().length) tick(bid += 0.01);
  tick(bid - 5);
  const [t] = engine.history(id).items;
  assert.equal(t.reason, 'sl');
  assert.ok(t.profit < 0);
  assert.equal(engine.state(id).balance, 1000 + t.profit);
  for (let i = 0; i < config.botLossPauseMs / 100 - 2; i++) tick(bid - 5 - i * 0.02);
  assert.equal(bots().length, 0);
});

test('scripted rounds ignore the market and win 90%', (ctx) => {
  const { engine, id, tick, bots } = botSetup(ctx, true);
  let seed = 1;
  engine.random = () => (seed = (seed * 16807) % 2147483647) / 2147483647;
  let flat = 0;
  let red = 0;
  let shown = 0;
  for (let i = 0; i < 1200; i++) {
    tick(3600 + (i % 2 ? 5 : -5)); // violent market
    const open = bots();
    assert.ok(open.length <= config.botMaxOpen);
    if (!open.length) flat++;
    shown += open.length;
    red += open.filter((t) => t.profit < 0).length;
  }
  assert.ok(flat > 0); // rounds without held positions end empty
  assert.ok(red / shown < 0.2);
  const { items } = engine.history(id);
  assert.ok(items.length > 60);
  assert.ok(items.every((t) => t.reason === 'scripted'));
  const wins = items.filter((t) => t.profit > 0).length / items.length;
  assert.ok(Math.abs(wins - 0.9) < 0.02, `win rate ${wins}`);
});

test('scripted rounds trade one pair and hold 2 positions until new ones are added', (ctx) => {
  const { engine, id, price, wait, bots } = botSetup(ctx, true);
  engine.random = () => 0.5; // every round has the average length
  const oldChance = config.botHoldChance;
  ctx.after(() => { config.botHoldChance = oldChance; });
  const run = (shareOfRound) => {
    for (let i = 0; i < (config.botRoundMs * shareOfRound) / 100; i++) {
      price(3600);
      price(90000, 'BTCUSD');
      engine.step();
      wait(100);
    }
  };
  config.botHoldChance = 1;
  run(0.8);
  const before = bots().length;
  assert.ok(before >= 8);
  run(0.15);
  const held = bots().map((t) => t.id);
  assert.equal(held.length, 2);
  config.botHoldChance = 0;
  run(0.65); // next round, after its entries
  const mixed = bots().map((t) => t.id);
  assert.ok(held.every((t) => mixed.includes(t)));
  assert.ok(mixed.length > 5 && mixed.length <= config.botMaxOpen);
  run(0.15);
  const rest = bots().map((t) => t.id);
  assert.ok(rest.length > 0 && !rest.some((t) => held.includes(t)));
  run(0.2);
  assert.equal(bots().length, 0);
  assert.ok(engine.history(id).items.every((t) => t.symbol === config.botSymbol));
});

test('scripted sides are mixed but not predictable', (ctx) => {
  const { engine, id, tick, bots } = botSetup(ctx, true);
  let seed = 7;
  engine.random = () => (seed = (seed * 16807) % 2147483647) / 2147483647;
  const sides = Array.from({ length: 5000 }, () => engine.scriptedSide(id));
  const share = (list) => list.filter(Boolean).length / list.length;
  const buys = share(sides.map((s) => s === 'buy'));
  assert.ok(buys > 0.4 && buys < 0.6, `buys ${buys}`);
  // Neither one trade nor a streak gives away the next side.
  for (const n of [1, 2, 3]) {
    const repeats = [];
    for (let i = n; i < sides.length; i++) {
      if (new Set(sides.slice(i - n, i)).size === 1) repeats.push(sides[i] === sides[i - 1]);
    }
    assert.ok(share(repeats) > 0.4 && share(repeats) < 0.65, `after ${n}: ${share(repeats)}`);
  }
  // Both sides can be open together, each with its target on the right side.
  let mixed = 0;
  for (let i = 0; i < 200; i++) {
    tick(3600);
    const open = bots();
    if (new Set(open.map((t) => t.side)).size === 2) mixed++;
    for (const t of open) assert.equal(t.tp > t.open_price, t.side === 'buy');
  }
  assert.ok(mixed > 0);
});

test('scripted rounds and closing times are irregular', (ctx) => {
  const { engine, id, price, wait } = botSetup(ctx, true);
  let seed = 11;
  engine.random = () => (seed = (seed * 16807) % 2147483647) / 2147483647;
  const rounds = new Set();
  for (let i = 0; i < 3000; i++) {
    price(3600);
    engine.step();
    rounds.add(engine.rounds.get(id));
    wait(100);
  }
  const list = [...rounds];
  const lengths = list.map((r) => r.length / config.botRoundMs);
  assert.ok(lengths.every((l) => l >= 0.5 && l <= 1.5));
  assert.ok(Math.min(...lengths) < 0.7 && Math.max(...lengths) > 1.3);
  const average = lengths.reduce((a, b) => a + b) / lengths.length;
  assert.ok(average > 0.85 && average < 1.15, `average ${average}`);
  list.slice(1).forEach((r, i) => assert.equal(r.start, list[i].start + list[i].length)); // no gaps
  const trades = engine.db.prepare("SELECT * FROM trades WHERE status = 'closed'").all();
  assert.ok(trades.length > 200);
  assert.ok(trades.every((t) => t.close_at > t.opened_at && t.closed_at - t.close_at < 200));
  // Most trades close on their own rather than in one batch.
  assert.ok(new Set(trades.map((t) => t.closed_at)).size > trades.length * 0.5);
});

test('lots are mixed within a round, close together and never above 0.9', (ctx) => {
  for (const balance of [500, 20000, 330000, 1e9]) {
    const { engine, id, tick } = botSetup(ctx, true);
    engine.db.prepare('UPDATE accounts SET balance = ?, bot_lots = 0.001 WHERE id = ?').run(balance, id);
    let seed = 5;
    engine.random = () => (seed = (seed * 16807) % 2147483647) / 2147483647;
    const rounds = new Map();
    let last = 0;
    for (let i = 0; i < 400; i++) {
      tick(3600);
      const added = engine.db.prepare('SELECT id, lots FROM trades WHERE id > ? ORDER BY id').all(last);
      for (const t of added) {
        const r = engine.rounds.get(id);
        rounds.set(r, [...(rounds.get(r) ?? []), t.lots]);
        last = t.id;
      }
    }
    assert.ok(rounds.size >= 3);
    for (const [r, lots] of rounds) {
      assert.ok(Math.min(...lots) >= 0.01 && Math.max(...lots) <= 0.9);
      const gap = Math.max(...lots) - Math.min(...lots);
      assert.ok(gap <= Math.max(0.02, r.lots * 0.2 + 0.01) + 1e-9, `gap ${gap} at ${r.lots}`);
    }
    assert.ok([...rounds.values()].some((lots) => new Set(lots).size > 1), `mixed at ${balance}`);
  }
});

test('scripted trades still close when the feed stops', (ctx) => {
  const { engine, tick, wait, bots } = botSetup(ctx, true);
  tick(3600);
  assert.equal(bots().length, 1);
  wait(600_000);
  engine.step();
  assert.equal(bots().length, 0);
});

test('bot lots start at 0.01, grow slowly and never exceed 0.9', (ctx) => {
  for (const [balance, lots] of [
    [25, 0.01], [1000, 0.01], [5005, 0.04], [20000, 0.16], [90000, 0.45], [330000, 0.7], [1e6, 0.82], [1e12, 0.89],
  ]) {
    const { engine, id, tick, bots } = botSetup(ctx, true);
    engine.db.prepare('UPDATE accounts SET balance = ?, bot_lots = 0.001 WHERE id = ?').run(balance, id);
    tick(3600);
    assert.equal(bots().length, 1);
    assert.equal(engine.rounds.get(id).lots, lots);
    assert.ok(Math.abs(bots()[0].lots - lots) <= Math.max(0.01, lots * 0.1) + 0.0051);
    assert.ok(bots()[0].lots >= 0.01 && bots()[0].lots <= 0.9);
  }
});

test('a large account botLots is still held to the maximum', (ctx) => {
  const { engine, id, tick, bots } = botSetup(ctx, true);
  engine.db.prepare('UPDATE accounts SET balance = 1000000, bot_lots = 5 WHERE id = ?').run(id);
  tick(3600);
  assert.equal(bots()[0].lots, config.botMaxLots);
});

test('aggregates candles', () => {
  const rows = [{ t: 0, o: 1, h: 3, l: 1, c: 2 }, { t: 60, o: 2, h: 5, l: 0, c: 4 }];
  assert.deepEqual(aggregate(rows, 5), [{ t: 0, o: 1, h: 5, l: 0, c: 4 }]);
});
