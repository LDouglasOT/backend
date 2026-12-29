export const config = {
  port: Number(process.env.PORT || 3000),
  adminKey: process.env.ADMIN_KEY || '',
  twelveKey: process.env.TWELVE_DATA_KEY || '',
  dbFile: process.env.DB_FILE || 'data/trader.db',
  // scalping bot
  botEveryMs: Number(process.env.SCALP_EVERY_MS || 1000),
  botMaxOpen: Number(process.env.SCALP_MAX_OPEN || 20),
  botHoldMs: Number(process.env.SCALP_HOLD_MS || 600),
  botBurstSize: Number(process.env.SCALP_BURST_SIZE || 8),
  botWinRate: Number(process.env.SCALP_WIN_RATE || 0.8),
  botBurstDelayMs: Number(process.env.SCALP_BURST_DELAY_MS || 100),
  botBurstAllocation: Number(process.env.SCALP_BURST_ALLOCATION || 0.5),
  botAccountTarget: Number(process.env.SCALP_ACCOUNT_TARGET || 5000),
  botMaxPositionMargin: Number(process.env.SCALP_MAX_POSITION_MARGIN || 3),
  botTargetProfit: Number(process.env.SCALP_TARGET_PROFIT || 3),
  stepMs: 100,
  leverage: 500,
};

export const SYMBOLS = {
  // spread is only used when the source gives a single mid price
  BTCUSD: { digits: 2, contract: 1, spread: 6.4, staleMs: 20_000 },
  XAUUSD: { digits: 3, contract: 100, spread: 0.2, staleMs: 180_000 },
};