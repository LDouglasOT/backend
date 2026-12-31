import { createServer } from 'node:http';
import { timingSafeEqual } from 'node:crypto';
import express from 'express';
import { Server } from 'socket.io';
import { config } from './config.js';
import { openDb } from './db.js';
import { candleStore } from './candles.js';
import { Engine } from './engine.js';
import { startFeeds } from './feeds.js';
import { settingsStore } from './settings.js';

const db = openDb(config.dbFile);
const settings = settingsStore(db);
const candles = candleStore(db);
const engine = new Engine(db, candles);

if (!engine.accounts().length) {
  engine.createAccount({ name: 'New Hope 🏜️', number: '10000001', balance: 25 });
  engine.createAccount({ name: 'Practice account', number: '10000002', balance: 5000, bot: false });
}

// ---------- HTTP (used by the admin panel in ../client) ----------
const app = express();
app.use(express.json({ limit: '1mb' })); // room for an account image
app.get('/health', (_req, res) => res.json({ ok: true, quotes: engine.quoteList() }));
// Public like the rest of the account data the app shows. Changes come with a new ?v=.
app.get('/account-images/:id', (req, res) => {
  const image = engine.image(Number(req.params.id));
  if (!image) return res.status(404).end();
  res.set({ 'Cache-Control': 'max-age=86400', 'X-Content-Type-Options': 'nosniff' });
  res.type(image.type).send(Buffer.from(image.data));
});

const admin = (req, res, next) => {
  const given = Buffer.from(req.get('x-admin-key') ?? '');
  const want = Buffer.from(config.adminKey);
  if (!want.length || given.length !== want.length || !timingSafeEqual(given, want)) {
    return res.status(401).json({ error: 'bad admin key' });
  }
  next();
};
const handle = (fn) => (req, res) => {
  try {
    res.json(fn(req));
  } catch (e) {
    res.status(400).json({ error: e.message });
  }
};
app.get('/admin/accounts', admin, handle(() => engine.accounts()));
app.post('/admin/accounts', admin, handle((req) => engine.createAccount(req.body ?? {})));
app.post('/admin/accounts/:id/bot', admin, handle((req) => {
  if (typeof req.body?.on !== 'boolean') throw new Error('on must be true or false');
  return engine.setBot(Number(req.params.id), req.body.on);
}));
app.patch('/admin/accounts/:id', admin, handle((req) => {
  engine.updateAccount(Number(req.params.id), req.body ?? {});
  return { ok: true };
}));
app.post('/admin/accounts/:id/balance', admin, handle((req) => {
  engine.setBalance(Number(req.params.id), req.body?.balance);
  return { ok: true };
}));
app.post('/admin/accounts/:id/reset', admin, handle((req) => {
  engine.resetAccount(Number(req.params.id), req.body?.balance);
  return { ok: true };
}));
app.post('/admin/accounts/:id/close', admin, handle((req) => ({ closed: engine.closeMany(Number(req.params.id), false) })));
app.get('/admin/overview', admin, handle(() => ({ accounts: engine.overview(), quotes: engine.quoteList() })));
app.get('/admin/settings', admin, handle(() => settings.list()));
app.patch('/admin/settings', admin, handle((req) => {
  settings.update(req.body);
  return settings.list();
}));
app.delete('/admin/settings', admin, handle(() => {
  settings.reset();
  return settings.list();
}));

// ---------- Socket.IO ----------
// Note: there is no user login. Anyone who can reach this port can trade the demo accounts.
const http = createServer(app);
const io = new Server(http);
const room = (id) => `account:${id}`;

io.on('connection', (socket) => {
  const join = (id) => {
    engine.account(id);
    if (socket.data.accountId) socket.leave(room(socket.data.accountId));
    socket.data.accountId = id;
    socket.join(room(id));
    socket.emit('quotes', engine.quoteList());
    socket.emit('state', engine.state(id));
    socket.emit('history', engine.history(id));
  };
  socket.emit('accounts', engine.accounts());
  const wanted = Number(socket.handshake.auth?.accountId);
  const all = engine.accounts();
  join(all.some((a) => a.id === wanted) ? wanted : all[0].id);

  // Every request answers through the ack: {ok, data} or {ok: false, error}.
  const on = (event, fn) => socket.on(event, async (body, ack) => {
    const reply = typeof ack === 'function' ? ack : () => {};
    try {
      reply({ ok: true, data: (await fn(body ?? {}, socket.data.accountId)) ?? null });
    } catch (e) {
      reply({ ok: false, error: e.message });
    }
  });
  on('switch', ({ accountId }) => join(Number(accountId)));
  on('order', (body, id) => engine.order(id, body));
  on('close', ({ id: trade }, id) => engine.close(id, Number(trade)));
  on('closeMany', ({ losingOnly }, id) => engine.closeMany(id, !!losingOnly));
  on('cancel', ({ id: trade }, id) => engine.cancel(id, Number(trade)));
  on('candles', ({ symbol, minutes }) => {
    if (symbol !== 'BTCUSD' && symbol !== 'XAUUSD') throw new Error('unknown symbol');
    return candles.history(symbol, Number(minutes));
  });
});

engine.on('accounts', () => io.emit('accounts', engine.accounts()));
// Scalping closes trades in bursts, so history is sent at most twice a second.
const dirty = new Set();
engine.on('history', (id) => dirty.add(id));
setInterval(() => {
  if (!dirty.size) return;
  for (const id of dirty) io.to(room(id)).emit('history', engine.history(id));
  dirty.clear();
  io.emit('accounts', engine.accounts());
}, 500);
engine.on('account', (id) => io.to(room(id)).emit('state', engine.state(id)));

// Send new prices as they arrive, at most every 100 ms.
let pushTimer = null;
const pushQuotes = () => {
  pushTimer ??= setTimeout(() => {
    pushTimer = null;
    io.emit('quotes', engine.quoteList());
  }, 100);
};

// Also resend once a second so a closed or stalled market shows as not live.
setInterval(pushQuotes, 1000);
setInterval(() => {
  try {
    engine.step();
    for (const a of engine.accounts()) io.to(room(a.id)).emit('state', engine.state(a.id));
  } catch (e) {
    console.error('engine:', e);
  }
}, config.stepMs);

startFeeds((symbol, quote) => {
  engine.push(symbol, quote);
  pushQuotes();
});
http.listen(config.port, () => console.log(`Demo trader server on :${config.port}`));