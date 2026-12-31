import test from 'node:test';
import assert from 'node:assert/strict';
import { openDb } from '../src/db.js';
import { candleStore } from '../src/candles.js';
import { Engine } from '../src/engine.js';
import { config } from '../src/config.js';
import { SETTINGS, settingsStore } from '../src/settings.js';

function setup() {
  const db = openDb(':memory:');
  const engine = new Engine(db, candleStore(db));
  const { id } = engine.createAccount({ name: 'T', number: '1', balance: 1000, bot: false });
  engine.push('XAUUSD', { bid: 3600, ask: 3600.2, at: Date.now() });
  return { db, engine, id };
}

test('setting a balance keeps trades and records the difference', () => {
  const { engine, id } = setup();
  engine.close(id, engine.order(id, { symbol: 'XAUUSD', side: 'buy', lots: 0.1 })); // -2
  engine.setBalance(id, 1500);
  engine.setBalance(id, 25);
  const { items, summary } = engine.history(id);
  assert.equal(items.length, 1);
  assert.equal(summary.balance, 25);
  assert.equal(cents(summary.deposit - summary.withdrawal + summary.profit), 25);
  for (const bad of [-1, NaN, '25', null, undefined]) assert.throws(() => engine.setBalance(id, bad), /balance/);
  assert.equal(engine.state(id).balance, 25);
});
const cents = (n) => Math.round(n * 100) / 100;

test('starting fresh clears only that account', () => {
  const { engine, id } = setup();
  const other = engine.createAccount({ name: 'O', number: '2', balance: 1000, bot: false }).id;
  for (const a of [id, other]) {
    engine.close(a, engine.order(a, { symbol: 'XAUUSD', side: 'buy', lots: 0.1 }));
    engine.order(a, { symbol: 'XAUUSD', side: 'buy', lots: 0.1 });
  }
  assert.throws(() => engine.resetAccount(id, -5), /balance/);
  assert.equal(engine.history(id).items.length, 1);
  engine.resetAccount(id, 25);
  assert.equal(engine.state(id).equity, 25);
  assert.equal(engine.state(id).positions.length, 0);
  assert.deepEqual([engine.history(id).items.length, engine.history(id).summary.deposit], [0, 25]);
  assert.equal(engine.history(other).items.length, 1);
  assert.equal(engine.state(other).positions.length, 1);
});

test('editing an account', () => {
  const { engine, id } = setup();
  engine.updateAccount(id, { name: ' New ', botLots: 0.05, bot: true });
  const a = engine.account(id);
  assert.deepEqual([a.name, a.bot_lots, a.bot], ['New', 0.05, 1]);
  assert.throws(() => engine.updateAccount(id, { name: ' ' }), /name/);
  assert.throws(() => engine.updateAccount(id, { botLots: 0 }), /lot/);
  assert.throws(() => engine.updateAccount(id, { bot: 'no' }), /bot/);
});

test('settings apply at once, survive a restart and can be reset', (t) => {
  const old = { ...config };
  t.after(() => Object.assign(config, old));
  const { db } = setup();
  const store = settingsStore(db);
  store.update({ botMaxLots: 0.5, botScripted: false, botSymbol: 'BTCUSD' });
  assert.equal(config.botMaxLots, 0.5);
  Object.assign(config, old); // what a restart does
  const again = settingsStore(db);
  assert.deepEqual([config.botMaxLots, config.botScripted, config.botSymbol], [0.5, false, 'BTCUSD']);
  again.reset();
  assert.deepEqual({ ...config }, old);
});

test('a bad setting rejects the whole change', () => {
  const { db } = setup();
  const store = settingsStore(db);
  const old = { ...config };
  for (const bad of [{ botWinRate: 1.5 }, { botWinRate: null }, { botWinRate: '0.5' }, { botMaxOpen: 2.5 },
    { botScripted: 'false' }, { botSymbol: 'EURUSD' }, { adminKey: 'x' }]) {
    assert.throws(() => store.update({ botMaxLots: 0.5, ...bad }));
  }
  assert.deepEqual({ ...config }, old);
  assert.equal(db.prepare('SELECT count(*) n FROM settings').get().n, 0);
  for (const s of SETTINGS) store.update({ [s.key]: config[s.key] }); // every default is valid
});

test('stopping the bot closes every open trade', () => {
  let clock = Date.now();
  const db = openDb(':memory:');
  const engine = new Engine(db, candleStore(db), () => clock);
  const { id } = engine.createAccount({ name: 'T', number: '1', balance: 10000, bot: true });
  const other = engine.createAccount({ name: 'O', number: '2', balance: 10000, bot: false }).id;
  const price = (symbol, bid) => engine.push(symbol, { bid, ask: bid + 0.2, at: clock });
  const order = (a, symbol) => engine.order(a, { symbol, side: 'buy', lots: 0.01 });
  price('BTCUSD', 90000);
  order(id, 'BTCUSD');
  clock += 60_000; // BTCUSD goes stale
  for (let i = 0; i < 20; i++) { price('XAUUSD', 3600); engine.step(); clock += 100; }
  order(id, 'XAUUSD');
  order(other, 'XAUUSD');
  const open = engine.state(id).positions.length;
  assert.ok(open >= 3); // bot trades plus both manual ones
  assert.deepEqual(engine.setBot(id, false), { closed: open - 1, waiting: 1 });
  assert.equal(engine.state(id).positions.length, 1);
  assert.equal(engine.state(other).positions.length, 1);
  assert.ok(engine.history(id).items.every((t) => t.closed_at !== clock || t.reason === 'stopped'));

  price('BTCUSD', 90010);
  for (let i = 0; i < 100; i++) { price('XAUUSD', 3600); engine.step(); clock += 100; }
  assert.equal(engine.state(id).positions.length, 0); // closed once live, and nothing new opened
  assert.equal(engine.history(id).items[0].reason, 'stopped');

  order(id, 'XAUUSD');
  assert.deepEqual(engine.setBot(id, false), { closed: 0, waiting: 0 }); // already stopped: leaves new trades alone
  assert.equal(engine.state(id).positions.length, 1);
  engine.setBot(id, true);
  for (let i = 0; i < 20; i++) { price('XAUUSD', 3600); engine.step(); clock += 100; }
  assert.ok(engine.state(id).positions.some((t) => t.source === 'bot'));
});

test('editing the details and image shown in the app', () => {
  const { engine, id } = setup();
  engine.createAccount({ name: 'O', number: '2', balance: 0, bot: false });
  assert.deepEqual([engine.account(id).broker, engine.account(id).server, engine.account(id).image], ['Demo Broker', 'Demo-Server', 0]);
  const png = Buffer.from('89504e470d0a1a0a00', 'hex').toString('base64');
  engine.updateAccount(id, { number: ' 77 ', broker: 'B', server: 'S', mode: 'Netting', image: png });
  const a = engine.account(id);
  assert.deepEqual([a.name, a.number, a.broker, a.server, a.mode], ['T', '77', 'B', 'S', 'Netting']);
  assert.ok(a.image > 0);
  assert.equal(engine.image(id).type, 'image/png');
  for (const bad of [{ number: '2' }, { broker: '' }, { server: 5 }, { name: 'x'.repeat(41) }, { mode: 'Real' },
    { image: Buffer.from('<svg/>').toString('base64') }]) {
    assert.throws(() => engine.updateAccount(id, { name: 'changed', ...bad }));
  }
  assert.deepEqual(engine.account(id), a);
  engine.updateAccount(id, { name: 'Kept' });
  assert.ok(engine.image(id));
  engine.updateAccount(id, { image: null });
  assert.deepEqual([engine.image(id), engine.account(id).image], [undefined, 0]);
});
