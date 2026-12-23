// strategy.mjs — pure helpers for the predicted-stocks-week-01 paper bot.
// No I/O, no network, no credentials: everything here is deterministic and
// unit-testable from test.mjs.

import { createHash } from 'node:crypto';

export const SLUG = 'predicted-stocks-week-01';

// NYSE sessions in the competition window, expressed in minutes after
// midnight America/New_York wall-clock time. 2026-12-24 is the Christmas
// Eve early close (13:00 ET = 780), the rest are regular 09:30-16:00 days.
export const SESSIONS = Object.freeze({
  '2026-12-23': Object.freeze({ openMin: 570, closeMin: 960 }),
  '2026-12-24': Object.freeze({ openMin: 570, closeMin: 780 }),
  '2026-12-28': Object.freeze({ openMin: 570, closeMin: 960 }),
  '2026-12-29': Object.freeze({ openMin: 570, closeMin: 960 }),
  '2026-12-30': Object.freeze({ openMin: 570, closeMin: 960 }),
});

// Diversified ETF basket; weights sum to 1.00.
export const BASKET = Object.freeze([
  Object.freeze({ symbol: 'SPY', weight: 0.30 }),
  Object.freeze({ symbol: 'QQQ', weight: 0.25 }),
  Object.freeze({ symbol: 'IWM', weight: 0.15 }),
  Object.freeze({ symbol: 'DIA', weight: 0.10 }),
  Object.freeze({ symbol: 'XLK', weight: 0.10 }),
  Object.freeze({ symbol: 'XLF', weight: 0.10 }),
]);

export const LIMITS = Object.freeze({
  maxGrossFrac: 0.34,      // hard ceiling on gross exposure (fraction of equity)
  strongFrac: 0.32,        // target gross fraction on a strong tape
  positiveFrac: 0.22,      // target gross fraction on a positive tape
  flatFrac: 0.08,          // target gross fraction on a flat tape
  probeFrac: 0.015,        // tiny probe while the fill gate is unmet
  tranche1Share: 0.6,      // first tranche share of the target
  stopDayFrac: -0.0030,    // daily stop: flatten at -0.30% day PnL
  lockDayFrac: 0.0045,     // daily profit lock: flatten at +0.45% day PnL
  maxBuysPerDay: 30,       // buy-order cap per ET day (sells never capped)
  maxBuysTotal: 90,        // buy-order cap across the whole window
  flattenLeadMin: 15,      // start flattening this many minutes before close
  probeHoldMin: 35,        // hold a probe this long before re-checking tape
  windowLockEquity: 100150, // equity at/above which the window is locked
  gateFills: 12,           // cumulative fills needed for the score gate
  staleFeedMin: 10,        // Yahoo bar older than this => tape unknown
});

// Wall-clock parts in America/New_York for a Date (defaults to now).
// Returns { date: 'YYYY-MM-DD', minutes: <minutes after ET midnight>,
//           seconds: <0-59> }.
const etFormatter = new Intl.DateTimeFormat('en-US', {
  timeZone: 'America/New_York',
  year: 'numeric',
  month: '2-digit',
  day: '2-digit',
  hour: '2-digit',
  minute: '2-digit',
  second: '2-digit',
  hourCycle: 'h23',
});

export function etParts(date = new Date()) {
  const parts = {};
  for (const part of etFormatter.formatToParts(date)) {
    if (part.type !== 'literal') parts[part.type] = part.value;
  }
  const hour = Number(parts.hour) % 24; // guard against a stray "24"
  return {
    date: `${parts.year}-${parts.month}-${parts.day}`,
    minutes: hour * 60 + Number(parts.minute),
    seconds: Number(parts.second),
  };
}

// Classify the intraday tape from SPY/QQQ returns since the open.
// Order matters: strong first, then positive, then falling, else flat.
export function classifyTape(spyRet, qqqRet) {
  if (!Number.isFinite(spyRet) || !Number.isFinite(qqqRet)) return 'unknown';
  if (spyRet > 0.0012 && qqqRet > 0.0012) return 'strong';
  if (spyRet > 0.0003 && qqqRet > -0.0002) return 'positive';
  if (spyRet < -0.0008 || qqqRet < -0.0012) return 'falling';
  return 'flat';
}

// Target gross fraction of equity for a tape class. Falling/unknown tapes
// only ever get the probe size (and the bot further gates even that on the
// fill count via shouldProbe).
export function targetFracFor(tape) {
  switch (tape) {
    case 'strong': return LIMITS.strongFrac;
    case 'positive': return LIMITS.positiveFrac;
    case 'flat': return LIMITS.flatFrac;
    case 'falling':
    case 'unknown':
    default: return LIMITS.probeFrac;
  }
}

// Split a gross USD amount across the basket. Notionals are rounded to
// cents and legs below $50 are dropped (too small to be worth an order).
export function basketOrders(grossUsd) {
  if (!Number.isFinite(grossUsd) || grossUsd <= 0) return [];
  const orders = [];
  for (const leg of BASKET) {
    const notional = Math.round(grossUsd * leg.weight * 100) / 100;
    if (notional >= 50) orders.push({ symbol: leg.symbol, notional });
  }
  return orders;
}

// Competition order tag: mf1.<commit8>.<n>. commit8 must be exactly 8
// lowercase hex chars and n a positive integer, otherwise this throws so a
// malformed tag can never reach the API (an untagged order does not count
// toward the >=80% tagged requirement).
export function orderTag(commit8, n) {
  if (typeof commit8 !== 'string' || !/^[0-9a-f]{8}$/.test(commit8)) {
    throw new Error(`orderTag: commit8 must be 8 lowercase hex chars, got ${JSON.stringify(commit8)}`);
  }
  if (!Number.isInteger(n) || n < 1) {
    throw new Error(`orderTag: n must be an integer >= 1, got ${JSON.stringify(n)}`);
  }
  return `mf1.${commit8}.${n}`;
}

// RFC 4648 base32, lowercase, no padding.
const BASE32_ALPHABET = 'abcdefghijklmnopqrstuvwxyz234567';

export function base32Lower(buf) {
  const bytes = Buffer.isBuffer(buf) ? buf : Buffer.from(buf);
  let out = '';
  let bits = 0;
  let value = 0;
  for (const byte of bytes) {
    value = (value << 8) | byte;
    bits += 8;
    while (bits >= 5) {
      out += BASE32_ALPHABET[(value >>> (bits - 5)) & 31];
      bits -= 5;
    }
  }
  if (bits > 0) {
    out += BASE32_ALPHABET[(value << (5 - bits)) & 31];
  }
  return out;
}

// Deterministic bind nonce tying slug + account + agent together.
export function bindNonce(slug, accountId, agentId) {
  const digest = createHash('sha256')
    .update(`makefun predicted bind v1\n${slug}\n${accountId}\n${agentId}`)
    .digest();
  return `mf1:${base32Lower(digest).slice(0, 40)}`;
}

// Extract the first chart result from a Yahoo chart payload, or null.
function chartResult(chartJson) {
  const result = chartJson?.chart?.result;
  if (!Array.isArray(result) || result.length === 0) return null;
  return result[0] ?? null;
}

// Return since the open from Yahoo 5m closes: last valid / first valid - 1.
// Null when fewer than two valid (finite, positive) closes are present.
export function returnSinceOpen(chartJson) {
  const closes = chartResult(chartJson)?.indicators?.quote?.[0]?.close;
  if (!Array.isArray(closes)) return null;
  const valid = closes.filter((c) => Number.isFinite(c) && c > 0);
  if (valid.length < 2) return null;
  return valid[valid.length - 1] / valid[0] - 1;
}

// Age in minutes of the last Yahoo bar (timestamps are epoch seconds).
// Null when the payload carries no usable timestamp.
export function lastBarAgeMin(chartJson, nowMs = Date.now()) {
  const stamps = chartResult(chartJson)?.timestamp;
  if (!Array.isArray(stamps) || stamps.length === 0) return null;
  let last = null;
  for (const ts of stamps) {
    if (Number.isFinite(ts) && (last === null || ts > last)) last = ts;
  }
  if (last === null) return null;
  return (nowMs / 1000 - last) / 60;
}

// A probe (buying into a falling/unknown tape) is only justified while the
// cumulative fill gate is still unmet. Once 12 fills are banked, weak tapes
// mean staying in cash.
export function shouldProbe(cumulativeFills) {
  return Number.isFinite(cumulativeFills) && cumulativeFills < LIMITS.gateFills;
}

// Window lock: equity target reached AND fill gate met. From that point the
// bot flattens and places no further buys for the rest of the window, so a
// qualifying MPPM score cannot be given back.
export function windowLocked(equity, cumulativeFills) {
  return Number.isFinite(equity)
    && equity >= LIMITS.windowLockEquity
    && Number.isFinite(cumulativeFills)
    && cumulativeFills >= LIMITS.gateFills;
}
