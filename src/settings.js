import { config, SYMBOLS } from './config.js';

/**
 * Everything the admin panel can change while the server runs.
 * mode: only used by the 'scripted' or the 'real' bot. unit: 'share' shows as %, 'ms' as seconds.
 */
export const SETTINGS = [
  { key: 'botScripted', group: 'Mode', label: 'Scripted trades', type: 'bool', hint: 'On: made-up trades that ignore the market. Off: market fills that can lose.' },
  { key: 'botAccountTarget', group: 'Mode', label: 'Stop at balance', min: 0, max: 1e9, unit: '$', hint: 'The bot stops opening trades here. 0 means never.' },

  { key: 'botMaxLots', group: 'Lot size', label: 'Maximum lots per trade', min: 0.01, max: 100, unit: 'lots', hint: 'Growth slows as lots near this size.' },
  { key: 'botLotsPer1000', group: 'Lot size', label: 'Lots per $1,000', min: 0.0001, max: 10, unit: 'lots', hint: 'Lower grows more slowly. Never below 0.01 lots.' },

  { key: 'botMaxOpen', group: 'Limits', label: 'Maximum open trades', min: 1, max: 50, integer: true, hint: 'Per account.' },
  { key: 'botMaxMargin', group: 'Limits', label: 'Equity used as margin', min: 0.01, max: 1, unit: 'share' },
  { key: 'botRewardRatio', group: 'Limits', label: 'Target / stop distance', min: 0.1, max: 20, unit: '×' },
  { key: 'leverage', group: 'Limits', label: 'Leverage', min: 1, max: 2000, integer: true, unit: '1:', hint: 'Applies to manual trades and open positions too.' },

  { key: 'botWinRate', group: 'Scripted bot', mode: 'scripted', label: 'Win rate', min: 0, max: 1, unit: 'share' },
  { key: 'botSymbol', group: 'Scripted bot', mode: 'scripted', label: 'Pair', type: 'choice', options: Object.keys(SYMBOLS) },
  { key: 'botRoundMs', group: 'Scripted bot', mode: 'scripted', label: 'Average round length', min: 1000, max: 3_600_000, integer: true, unit: 'ms', hint: 'Each round lasts between half and 1.5 times this.' },
  { key: 'botHoldChance', group: 'Scripted bot', mode: 'scripted', label: 'Rounds that hold 2 trades over', min: 0, max: 1, unit: 'share' },

  { key: 'botRisk', group: 'Real bot', mode: 'real', label: 'Risk per trade', min: 0.0001, max: 1, unit: 'share', hint: 'Share of equity lost if the stop is hit.' },
  { key: 'botEveryMs', group: 'Real bot', mode: 'real', label: 'Average gap between entries', min: 100, max: 3_600_000, integer: true, unit: 'ms' },
  { key: 'botLossPauseMs', group: 'Real bot', mode: 'real', label: 'Pause after a loss', min: 0, max: 3_600_000, integer: true, unit: 'ms' },
  { key: 'botHoldMs', group: 'Real bot', mode: 'real', label: 'Longest hold', min: 1000, max: 86_400_000, integer: true, unit: 'ms' },
  { key: 'botMaxPerSymbol', group: 'Real bot', mode: 'real', label: 'Maximum open trades per pair', min: 1, max: 50, integer: true },
];
const byKey = new Map(SETTINGS.map((s) => [s.key, s]));

function check(key, value) {
  const s = byKey.get(key);
  if (!s) throw new Error(`unknown setting: ${key}`);
  if (s.type === 'bool') {
    if (typeof value !== 'boolean') throw new Error(`${s.label} must be on or off`);
  } else if (s.type === 'choice') {
    if (!s.options.includes(value)) throw new Error(`${s.label} must be one of ${s.options.join(', ')}`);
  } else if (typeof value !== 'number' || !(value >= s.min && value <= s.max)) {
    const [scale, unit] = { share: [100, '%'], ms: [1 / 1000, ' s'] }[s.unit] ?? [1, ''];
    throw new Error(`${s.label} must be between ${s.min * scale}${unit} and ${s.max * scale}${unit}`);
  } else if (s.integer && !Number.isInteger(value)) {
    throw new Error(`${s.label} must be a whole number${s.unit === 'ms' ? ' of milliseconds' : ''}`);
  }
}

/** Values saved from the panel win over .env, and are applied to the shared config object. */
export function settingsStore(db) {
  const defaults = Object.fromEntries(SETTINGS.map((s) => [s.key, config[s.key]]));
  for (const { key, value } of db.prepare('SELECT key, value FROM settings').all()) {
    try {
      const v = JSON.parse(value);
      check(key, v);
      config[key] = v;
    } catch (e) {
      console.warn(`saved setting ignored: ${e.message}`);
    }
  }
  const save = db.prepare(
    'INSERT INTO settings (key, value) VALUES (?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value');

  return {
    list: () => SETTINGS.map((s) => ({ ...s, value: config[s.key], default: defaults[s.key] })),
    /** All or nothing: one bad value rejects the whole change. */
    update(values) {
      const entries = Object.entries(values ?? {});
      for (const [key, value] of entries) check(key, value);
      db.exec('BEGIN');
      try {
        for (const [key, value] of entries) save.run(key, JSON.stringify(value));
        db.exec('COMMIT');
      } catch (e) {
        db.exec('ROLLBACK');
        throw e;
      }
      Object.assign(config, Object.fromEntries(entries));
    },
    reset() {
      db.exec('DELETE FROM settings');
      Object.assign(config, defaults);
    },
  };
}
