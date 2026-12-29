import { config, SYMBOLS } from './config.js';

/** BTC-USD over Coinbase's public WebSocket (no key). */
function btc(push) {
  const ws = new WebSocket('wss://ws-feed.exchange.coinbase.com');
  let watchdog;
  const alive = () => {
    clearTimeout(watchdog);
    watchdog = setTimeout(() => ws.close(), 30_000);
  };
  ws.onopen = () => {
    alive();
    ws.send(JSON.stringify({ type: 'subscribe', product_ids: ['BTC-USD'], channels: ['ticker', 'heartbeat'] }));
  };
  ws.onmessage = ({ data }) => {
    alive();
    const m = JSON.parse(data);
    if (m.type !== 'ticker') return;
    push('BTCUSD', {
      bid: +m.best_bid, ask: +m.best_ask,
      open: +m.open_24h, high: +m.high_24h, low: +m.low_24h,
      at: Date.now(),
    });
  };
  ws.onerror = () => {};
  ws.onclose = () => {
    clearTimeout(watchdog);
    console.warn('BTC feed closed, reconnecting');
    setTimeout(() => btc(push), 3000);
  };
}

/** Spot gold by polling. The sources give a mid price, so the spread is added here. */
function gold(push) {
  // Twelve Data's free plan is 800 calls a day, so it is used for history only
  // and the live price comes from gold-api.com.
  const half = SYMBOLS.XAUUSD.spread / 2;
  const poll = async () => {
    try {
      const res = await fetch('https://api.gold-api.com/price/XAU', { signal: AbortSignal.timeout(8000) });
      if (!res.ok) throw new Error(`HTTP ${res.status}`);
      const { price, updatedAt } = await res.json();
      if (!(price > 0)) throw new Error('bad price');
      // updatedAt stops moving when the gold market is closed.
      push('XAUUSD', { bid: price - half, ask: price + half, at: Date.parse(updatedAt) || Date.now() });
    } catch (e) {
      console.warn(`gold feed: ${e.message}`);
    }
    setTimeout(poll, 1000);
  };
  poll();
}


export function startFeeds(push) {
  btc(push);
  gold(push);
  if (!config.twelveKey) console.log('No TWELVE_DATA_KEY: gold chart history starts from now.');
}