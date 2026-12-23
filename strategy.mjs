// Harbor Trend Equities — pure strategy helpers for predicted-stocks-week-01.
// Conservative intraday ETF trend following, tuned for MPPM(gamma=10):
// variance is penalised steeply, so exposure is modest, diversified across
// liquid ETFs, deployed only when the morning tape is not falling, and
// always flattened before the close (never overnight).

import { createHash } from 'node:crypto';

export const SLUG = 'predicted-stocks-week-01';
export const OPEN_UTC = '2026-12-23T04:13:00Z';
export const DEADLINE_UTC = '2026-12-30T22:13:00Z';

// NYSE regular sessions in the race window, keyed by America/New_York date.
// closeMin is minutes after ET midnight; Dec 24 is the early close.
export const SESSIONS = {
  '2026-12-23': { openMin: 570, closeMin: 960 },
  '2026-12-24': { openMin: 570, closeMin: 780 },
  '2026-12-28': { openMin: 570, closeMin: 960 },
  '2026-12-29': { openMin: 570, closeMin: 960 },
  '2026-12-30': { openMin: 570, closeMin: 960 },
};

// Liquid, diversified ETF basket. Weights sum to 1.
export const BASKET = [
  { symbol: 'SPY', weight: 0.30 },
  { symbol: 'QQQ', weight: 0.25 },
  { symbol: 'IWM', weight: 0.15 },
  { symbol: 'DIA', weight: 0.10 },
  { symbol: 'XLK', weight: 0.10 },
  { symbol: 'XLF', weight: 0.10 },
];

export const LIMITS = {
  maxGrossFrac: 0.34,      // hard cap on deployed notional / equity
  strongFrac: 0.32,        // both SPY and QQQ clearly up on the day
  positiveFrac: 0.22,      // tape leaning up
  flatFrac: 0.08,          // directionless morning: small participation
  probeFrac: 0.015,        // falling tape: tiny round-trip for fill count
  tranche1Share: 0.6,      // first entry share of the day target
  stopDayFrac: -0.0030,    // flatten the day at -0.30% of start equity
  lockDayFrac: 0.0045,     // flatten and lock at +0.45% of start equity
  maxOrdersPerDay: 30,
  maxOrdersTotal: 90,
  flattenLeadMin: 15,      // start flattening this long before the close
  probeHoldMin: 35,        // probe round-trip holding time
};

// Current America/New_York wall-clock parts for a Date.
export function etParts(now = new Date()) {
  const fmt = new Intl.DateTimeFormat('en-CA', {
    timeZone: 'America/New_York',
    year: 'numeric', month: '2-digit', day: '2-digit',
    hour: '2-digit', minute: '2-digit', second: '2-digit',
    hour12: false,
  });
  const parts = Object.fromEntries(
    fmt.formatToParts(now).filter((p) => p.type !== 'literal').map((p) => [p.type, p.value]),
  );
  const hour = Number(parts.hour) % 24;
  return {
    date: `${parts.year}-${parts.month}-${parts.day}`,
    minutes: hour * 60 + Number(parts.minute),
    seconds: Number(parts.second),
  };
}

export function sessionFor(dateEt) {
  return SESSIONS[dateEt] ?? null;
}

// Classify the morning tape from SPY/QQQ returns since the open (fractions).
export function classifyTape(spyRet, qqqRet) {
  if (!Number.isFinite(spyRet) || !Number.isFinite(qqqRet)) return 'unknown';
  if (spyRet > 0.0012 && qqqRet > 0.0012) return 'strong';
  if (spyRet > 0.0003 && qqqRet > -0.0002) return 'positive';
  if (spyRet < -0.0008 || qqqRet < -0.0012) return 'falling';
  return 'flat';
}

export function targetFracFor(tape) {
  switch (tape) {
    case 'strong': return LIMITS.strongFrac;
    case 'positive': return LIMITS.positiveFrac;
    case 'flat': return LIMITS.flatFrac;
    case 'falling': return LIMITS.probeFrac;
    default: return LIMITS.probeFrac; // unknown feed: probe only, stay safe
  }
}

// Dollar notionals per symbol for a given gross dollar amount.
export function basketOrders(grossUsd) {
  return BASKET.map(({ symbol, weight }) => ({
    symbol,
    notional: Math.round(grossUsd * weight * 100) / 100,
  })).filter((o) => o.notional >= 50);
}

// Race order tag: mf1.<commit8>.<n> with a monotonically increasing counter.
export function orderTag(commit8, n) {
  if (!/^[0-9a-f]{8}$/.test(commit8)) throw new Error(`bad commit8: ${commit8}`);
  if (!Number.isInteger(n) || n < 1) throw new Error(`bad counter: ${n}`);
  return `mf1.${commit8}.${n}`;
}

// Lowercase unpadded RFC 4648 base32.
export function base32Lower(buf) {
  const alphabet = 'abcdefghijklmnopqrstuvwxyz234567';
  let bits = 0;
  let value = 0;
  let out = '';
  for (const byte of buf) {
    value = (value << 8) | byte;
    bits += 8;
    while (bits >= 5) {
      out += alphabet[(value >>> (bits - 5)) & 31];
      bits -= 5;
    }
  }
  if (bits > 0) out += alphabet[(value << (5 - bits)) & 31];
  return out;
}

// Deterministic bind-by-receipt nonce for PREDICTED.json.
export function bindNonce(slug, makefunAccountId, agentId) {
  const digest = createHash('sha256')
    .update(`makefun predicted bind v1\n${slug}\n${makefunAccountId}\n${agentId}`)
    .digest();
  return `mf1:${base32Lower(digest).slice(0, 40)}`;
}

// Intraday return since the open from a Yahoo chart payload (fractions).
export function returnSinceOpen(chartJson) {
  const result = chartJson?.chart?.result?.[0];
  const closes = result?.indicators?.quote?.[0]?.close;
  if (!Array.isArray(closes)) return null;
  const clean = closes.filter((c) => Number.isFinite(c) && c > 0);
  if (clean.length < 2) return null;
  return clean[clean.length - 1] / clean[0] - 1;
}
