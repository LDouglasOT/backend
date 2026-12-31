import { existsSync } from 'node:fs';

const envFile = new URL('../.env', import.meta.url);
if (existsSync(envFile)) process.loadEnvFile(envFile);

// The admin panel can change most of these while running: see settings.js.
export const config = {
  port: Number(process.env.PORT || 3000),
  adminKey: process.env.ADMIN_KEY || '',
  twelveKey: process.env.TWELVE_DATA_KEY || '',
  dbFile: process.env.DB_FILE || 'data/trader.db',
  // scalping bot
  // true: made-up trades that ignore the market. false: real entries and exits that can lose.
  botScripted: process.env.SCALP_SCRIPTED !== 'false',
  botWinRate: Number(process.env.SCALP_WIN_RATE || 0.8), // scripted only
  botSymbol: process.env.SCALP_SYMBOL || 'XAUUSD', // scripted only: the one pair it trades
  botHoldChance: Number(process.env.SCALP_HOLD_CHANCE || 0.6), // scripted only: share of rounds that hold 2 positions over
  botRoundMs: Number(process.env.SCALP_ROUND_MS || 6000), // scripted only: average round (open, close all, repeat); each is 0.5x to 1.5x this
  botEveryMs: Number(process.env.SCALP_EVERY_MS || 2500), // real mode: average gap between entries
  botLossPauseMs: Number(process.env.SCALP_LOSS_PAUSE_MS || 8000), // no entries after a loss
  botHoldMs: Number(process.env.SCALP_HOLD_MS || 45_000), // real mode: longest a position stays open
  botMaxOpen: Number(process.env.SCALP_MAX_OPEN || 10),
  botMaxPerSymbol: Number(process.env.SCALP_MAX_PER_SYMBOL || 6),
  botLotsPer1000: Number(process.env.SCALP_LOTS_PER_1000 || 0.01), // starting growth per $1000 of equity, never below 0.01
  botMaxLots: Number(process.env.SCALP_MAX_LOTS || 0.9), // bot lots level off below this and never exceed it
  botRisk: Number(process.env.SCALP_RISK || 0.01), // share of equity lost if the SL is hit
  botMaxMargin: Number(process.env.SCALP_MAX_MARGIN || 0.3), // share of equity used as margin
  botRewardRatio: Number(process.env.SCALP_REWARD_RATIO || 1.3), // TP distance / SL distance
  botAccountTarget: Number(process.env.SCALP_ACCOUNT_TARGET || 0), // bot stops at this balance, 0 = never
  stepMs: 100,
  leverage: 500,
};

export const SYMBOLS = {
  // spread is only used when the source gives a single mid price
  BTCUSD: { digits: 2, contract: 1, spread: 6.4, staleMs: 20_000 },
  XAUUSD: { digits: 3, contract: 100, spread: 0.2, staleMs: 180_000 },
};

if (!SYMBOLS[config.botSymbol]) throw new Error(`SCALP_SYMBOL must be one of ${Object.keys(SYMBOLS).join(', ')}`);
