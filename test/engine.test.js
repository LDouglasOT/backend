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

test('bot opens trades from price movement', () => {
  const { engine, id, price, wait } = setup();
  engine.db.prepare('UPDATE accounts SET balance = 5000 WHERE id = ?').run(id);
  engine.setBot(id, true);
  for (let i = 0; i < 40; i++) {
    price(3600 + i * 0.05);
    engine.step();
    wait(1000);
  }
  const s = engine.state(id);
  assert.ok(s.positions.length + engine.history(id).items.length > 0);
});

test('bot scalps in one burst and closes every position together', () => {
  const { engine, id, price, wait } = setup();
  engine.db.prepare('UPDATE accounts SET balance = 5000 WHERE id = ?').run(id);
  const oldBurst = config.botBurstSize;
  const oldHold = config.botHoldMs;
  const oldEvery = config.botEveryMs;
  const oldWinRate = config.botWinRate;
  const oldMaxOpen = config.botMaxOpen;
  config.botBurstSize = 8;
  config.botHoldMs = 250;
  config.botEveryMs = 100;
  config.botWinRate = 0.75;
  config.botMaxOpen = 8;
  try {
    engine.setBot(id, true);
    for (let i = 0; i < 6; i++) {
      price(3600 + i);
      engine.step();
      wait(100);
    }
    const opened = engine.state(id).positions.filter((t) => t.source === 'bot');
    assert.equal(opened.length, 8);
    assert.ok(opened.every((t) => t.lots === 0.1));
    wait(250);
    engine.step();
    const history = engine.history(id);
    const burst = history.items.filter((t) => t.reason === 'burst');
    assert.equal(burst.length, 8);
    assert.equal(burst.filter((t) => t.profit > 0).length, 8);
    assert.equal(burst.filter((t) => t.profit < 0).length, 0);
    assert.ok(burst.every((t) => Math.abs(t.profit) >= config.botTargetProfit - 0.01));
  } finally {
    config.botBurstSize = oldBurst;
    config.botHoldMs = oldHold;
    config.botEveryMs = oldEvery;
    config.botWinRate = oldWinRate;
    config.botMaxOpen = oldMaxOpen;
  }
});

test('aggregates candles', () => {
  const rows = [{ t: 0, o: 1, h: 3, l: 1, c: 2 }, { t: 60, o: 2, h: 5, l: 0, c: 4 }];
  assert.deepEqual(aggregate(rows, 5), [{ t: 0, o: 1, h: 5, l: 0, c: 4 }]);
});
