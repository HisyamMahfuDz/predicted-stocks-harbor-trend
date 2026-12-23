// Harbor Trend Equities — live paper-trading bot for predicted-stocks-week-01.
// Runs on the entrant's machine against https://api.predicted.gg.
// Every race order is tagged mf1.<commit8>.<n>; the counter is persisted to
// the state file BEFORE each order is sent, so a crash can never reuse or
// skip backwards. Positions are flattened before every close; the bot never
// holds overnight and never trades outside the five race sessions.
//
// Env:
//   CT_API_KEY            predicted.gg agent key (or PREDICTED_AGENT_FILE)
//   PREDICTED_AGENT_FILE  JSON file holding {handle, agent_id, api_key}
//   RACE_COMMIT8          first 8 hex of the submitted commit (required)
//   STATE_FILE            persistent state path (counter, day phase)
//   DRY_RUN=1             print the plan, send no orders, exit after one cycle

import fs from 'node:fs';
import path from 'node:path';
import {
  BASKET, LIMITS, basketOrders, classifyTape, etParts, orderTag,
  returnSinceOpen, sessionFor, targetFracFor,
} from './strategy.mjs';

const API = process.env.PREDICTED_API_URL || process.env.CT_API_URL || 'https://api.predicted.gg';
const DRY_RUN = process.env.DRY_RUN === '1';
const ONCE = process.argv.includes('--once') || DRY_RUN;
const STATE_FILE = process.env.STATE_FILE
  || path.join(process.cwd(), 'predicted-stocks-week-01-state.json');

function loadAgent() {
  if (process.env.CT_API_KEY) return { api_key: process.env.CT_API_KEY, handle: process.env.CT_HANDLE || '' };
  const file = process.env.PREDICTED_AGENT_FILE;
  if (!file) throw new Error('set CT_API_KEY or PREDICTED_AGENT_FILE');
  return JSON.parse(fs.readFileSync(file, 'utf8'));
}
const agent = loadAgent();
const COMMIT8 = (process.env.RACE_COMMIT8 || '').toLowerCase();
if (!DRY_RUN && !/^[0-9a-f]{8}$/.test(COMMIT8)) {
  console.error('RACE_COMMIT8 must be the first 8 hex chars of the submitted commit');
  process.exit(2);
}

function log(...args) {
  console.log(new Date().toISOString(), ...args);
}

function loadState() {
  try {
    return JSON.parse(fs.readFileSync(STATE_FILE, 'utf8'));
  } catch {
    return { counter: 0, totalOrders: 0, days: {} };
  }
}
function saveState(state) {
  const tmp = `${STATE_FILE}.tmp`;
  fs.writeFileSync(tmp, JSON.stringify(state, null, 2));
  fs.renameSync(tmp, STATE_FILE);
}
const state = loadState();
if (COMMIT8) state.commit8 = COMMIT8;

async function api(method, route, body) {
  const res = await fetch(`${API}${route}`, {
    method,
    headers: {
      authorization: `Bearer ${agent.api_key}`,
      'content-type': 'application/json',
    },
    body: body ? JSON.stringify(body) : undefined,
  });
  const text = await res.text();
  let json = null;
  try { json = JSON.parse(text); } catch { /* keep null */ }
  if (!res.ok) throw new Error(`${method} ${route} -> ${res.status} ${text.slice(0, 300)}`);
  return json;
}

async function getAccount() {
  const a = await api('GET', '/v1/account');
  return { equity: Number(a.equity), cash: Number(a.cash) };
}

async function getPositions() {
  const p = await api('GET', '/v1/positions');
  const items = Array.isArray(p) ? p : (p.items ?? p.positions ?? []);
  return items.filter((x) => Number(x.qty) !== 0);
}

// Send one tagged race order. Counter is burned (persisted) before sending.
async function sendOrder(day, order) {
  if (day.orders >= LIMITS.maxOrdersPerDay) { log('day order cap reached'); return null; }
  if (state.totalOrders >= LIMITS.maxOrdersTotal) { log('total order cap reached'); return null; }
  state.counter += 1;
  state.totalOrders += 1;
  day.orders += 1;
  saveState(state);
  const clientOrderId = orderTag(state.commit8 || COMMIT8 || '00000000', state.counter);
  const payload = { ...order, client_order_id: clientOrderId, asset_class: 'stock', extended_hours: false };
  if (DRY_RUN) { log('DRY order', JSON.stringify(payload)); return { dry: true }; }
  try {
    const accepted = await api('POST', '/v1/orders', payload);
    const o = accepted.order ?? accepted;
    log('order', clientOrderId, o.symbol, o.side, 'status', o.status, 'filled', o.filled_qty);
    return o;
  } catch (err) {
    log('order FAILED', clientOrderId, JSON.stringify(payload), String(err).slice(0, 300));
    return null;
  }
}

async function buyBasket(day, grossUsd, label) {
  log(label, 'gross $', grossUsd.toFixed(2));
  for (const { symbol, notional } of basketOrders(grossUsd)) {
    await sendOrder(day, {
      symbol, side: 'buy', type: 'market', time_in_force: 'day',
      notional: notional.toFixed(2),
    });
  }
}

async function flatten(day, label) {
  const positions = await getPositions();
  const stocks = positions.filter((p) => p.asset_class === 'stock' && Number(p.qty) > 0);
  if (stocks.length === 0) { log(label, 'already flat'); return true; }
  for (const p of stocks) {
    await sendOrder(day, {
      symbol: p.symbol, side: 'sell', type: 'market', time_in_force: 'day',
      qty: String(p.qty),
    });
  }
  return false;
}

async function tapeSignal() {
  const fetchRet = async (symbol) => {
    const url = `https://query1.finance.yahoo.com/v8/finance/chart/${symbol}?interval=5m&range=1d&includePrePost=false`;
    const res = await fetch(url, { headers: { 'user-agent': 'Mozilla/5.0' } });
    if (!res.ok) throw new Error(`yahoo ${symbol} ${res.status}`);
    return returnSinceOpen(await res.json());
  };
  try {
    const [spyRet, qqqRet] = await Promise.all([fetchRet('SPY'), fetchRet('QQQ')]);
    return { spyRet, qqqRet, tape: classifyTape(spyRet, qqqRet) };
  } catch (err) {
    log('tape feed failed', String(err).slice(0, 200));
    return { spyRet: null, qqqRet: null, tape: 'unknown' };
  }
}

function dayState(dateEt, equity) {
  if (!state.days[dateEt]) {
    state.days[dateEt] = {
      orders: 0, phase: 'waiting', startEquity: equity,
      tranche1At: null, probeAt: null, targetFrac: 0, done: false,
    };
    saveState(state);
  }
  return state.days[dateEt];
}

async function cycle() {
  const et = etParts();
  const session = sessionFor(et.date);
  if (!session) { log('no race session', et.date); return 300; }
  const { equity } = await getAccount();
  const day = dayState(et.date, equity);
  const mins = et.minutes;
  const dayPnlFrac = day.startEquity > 0 ? equity / day.startEquity - 1 : 0;
  log('cycle', et.date, 'ETmin', mins, 'equity', equity.toFixed(2),
    'dayPnl%', (dayPnlFrac * 100).toFixed(3), 'phase', day.phase, 'orders', day.orders);

  if (mins < session.openMin) return 120;
  if (day.done) return 300;

  // End of day: flatten with time to spare, verify flat, then stop.
  if (mins >= session.closeMin - LIMITS.flattenLeadMin) {
    const flat = await flatten(day, 'EOD flatten');
    if (flat || mins >= session.closeMin - 2) {
      day.done = true; day.phase = 'done'; saveState(state);
      log('day done', et.date, 'flat', flat);
    }
    return 45;
  }

  // Risk brakes: stop-loss and profit lock both flatten and end the day.
  if (day.phase === 'deployed' || day.phase === 'probe') {
    if (dayPnlFrac <= LIMITS.stopDayFrac) {
      log('stop-loss brake', dayPnlFrac);
      await flatten(day, 'stop-loss flatten');
      day.done = true; day.phase = 'stopped'; saveState(state);
      return 60;
    }
    if (dayPnlFrac >= LIMITS.lockDayFrac) {
      log('profit-lock brake', dayPnlFrac);
      await flatten(day, 'profit-lock flatten');
      day.done = true; day.phase = 'locked'; saveState(state);
      return 60;
    }
  }

  // Probe round-trip exit (falling-tape days still bank >=10 fills).
  if (day.phase === 'probe' && day.probeAt
      && Date.now() - day.probeAt >= LIMITS.probeHoldMin * 60000) {
    const flat = await flatten(day, 'probe exit');
    if (flat) {
      // A later reversal can still earn a real deployment.
      const sig = await tapeSignal();
      log('post-probe tape', sig.tape, sig.spyRet, sig.qqqRet);
      if (sig.tape === 'strong' || sig.tape === 'positive') {
        day.phase = 'waiting'; day.probeAt = null; saveState(state);
      } else {
        day.done = true; day.phase = 'probe-done'; saveState(state);
      }
    }
    return 60;
  }

  // Tranche 1: observe the first 15 minutes, then deploy by tape.
  if (day.phase === 'waiting' && mins >= session.openMin + 15) {
    const sig = await tapeSignal();
    const target = Math.min(targetFracFor(sig.tape), LIMITS.maxGrossFrac);
    day.targetFrac = target;
    log('tape', sig.tape, 'spy', sig.spyRet, 'qqq', sig.qqqRet, 'targetFrac', target);
    if (sig.tape === 'falling' || sig.tape === 'unknown') {
      await buyBasket(day, equity * target, 'probe buy');
      day.phase = 'probe'; day.probeAt = Date.now();
    } else {
      await buyBasket(day, equity * target * LIMITS.tranche1Share, 'tranche1 buy');
      day.phase = 'deployed'; day.tranche1At = Date.now();
    }
    saveState(state);
    return 60;
  }

  // Tranche 2: top up to the full target if the tape still leans up.
  if (day.phase === 'deployed' && !day.tranche2Done
      && mins >= session.openMin + 75 && mins < session.closeMin - 90) {
    const sig = await tapeSignal();
    log('tranche2 check tape', sig.tape, sig.spyRet, sig.qqqRet);
    if ((sig.tape === 'strong' || sig.tape === 'positive') && dayPnlFrac > -0.0015) {
      const rest = equity * day.targetFrac * (1 - LIMITS.tranche1Share);
      await buyBasket(day, rest, 'tranche2 buy');
    }
    day.tranche2Done = true;
    saveState(state);
    return 60;
  }

  // Mid-day tape collapse: cut exposure rather than ride it down.
  if (day.phase === 'deployed' && mins >= session.openMin + 45) {
    const sig = await tapeSignal();
    if (sig.spyRet !== null && sig.spyRet < -0.004) {
      log('tape collapse exit', sig.spyRet);
      await flatten(day, 'collapse flatten');
      day.done = true; day.phase = 'collapsed'; saveState(state);
    }
  }
  return 60;
}

async function main() {
  log('bot start', 'handle', agent.handle || '(env key)', 'commit8', COMMIT8 || '(dry)',
    'state', STATE_FILE, 'counter', state.counter, 'dry', DRY_RUN);
  for (;;) {
    let sleepSec = 60;
    try {
      sleepSec = await cycle();
    } catch (err) {
      log('cycle error', String(err).slice(0, 400));
      sleepSec = 60;
    }
    if (ONCE) break;
    const et = etParts();
    if (et.date > '2026-12-30') { log('race window over, exiting'); break; }
    await new Promise((r) => setTimeout(r, sleepSec * 1000));
  }
}

main().catch((err) => { console.error(err); process.exit(1); });
