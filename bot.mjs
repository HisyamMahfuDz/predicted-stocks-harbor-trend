// bot.mjs — live paper-trading bot for predicted-stocks-week-01.
//
// Env:
//   CT_API_KEY            API key (or use PREDICTED_AGENT_FILE)
//   PREDICTED_AGENT_FILE  JSON file { handle, agent_id, api_key }
//   RACE_COMMIT8          8 lowercase hex chars of the entry commit
//                         (required unless DRY_RUN=1)
//   STATE_FILE            persistent state path (default ./state.json)
//   PREDICTED_API_URL     default https://api.predicted.gg
//   DRY_RUN=1             one cycle, no orders sent, state not written
//
// Safety design:
//   * Buy caps only ever block BUYS. Sells/flatten are never capped, so the
//     bot can always get flat before the close (no overnight positions).
//   * Anti double-buy intent/reconcile: before a tranche/probe basket is
//     sent, day.intent + the target phase are persisted FIRST. If the
//     process dies mid-basket, the next cycle reconciles against live
//     positions and today's tagged buy orders: any evidence means the
//     tranche already went out (never buy it twice); no evidence means the
//     intent is cleared and the tranche may run.
//   * The order counter is burned (persisted) BEFORE each order is sent, so
//     a crash can never reuse a client_order_id.
//   * Window lock: once equity >= 100150 with >= 12 cumulative fills, the
//     bot flattens and places no more buys for the rest of the window.

import { readFileSync, writeFileSync, renameSync, existsSync } from 'node:fs';
import { pathToFileURL } from 'node:url';
import {
  SESSIONS,
  LIMITS,
  etParts,
  classifyTape,
  targetFracFor,
  basketOrders,
  orderTag,
  returnSinceOpen,
  lastBarAgeMin,
  shouldProbe,
  windowLocked,
} from './strategy.mjs';

const LAST_SESSION_DATE = '2026-12-30';
const TRANCHE1_AFTER_OPEN_MIN = 15;
const TRANCHE2_AFTER_OPEN_MIN = 75;
const TRANCHE2_BEFORE_CLOSE_MIN = 90;
const COLLAPSE_AFTER_OPEN_MIN = 45;
const COLLAPSE_SPY_RET = -0.004;
const TRANCHE2_MIN_DAY_PNL = -0.0015;

function log(...args) {
  console.log(new Date().toISOString(), ...args);
}

const sleep = (sec) => new Promise((resolve) => setTimeout(resolve, sec * 1000));

// ---------------------------------------------------------------------------
// Pure decision helpers (exported for test.mjs; importing this module does
// not start the bot — main() only runs when executed directly).
// ---------------------------------------------------------------------------

// True when either buy cap (per-day or window-total) is already reached.
export function buyCapReached(state, etDate) {
  const day = state?.days?.[etDate];
  const dayBuys = day?.buys ?? 0;
  const totalBuys = state?.totalBuys ?? 0;
  return dayBuys >= LIMITS.maxBuysPerDay || totalBuys >= LIMITS.maxBuysTotal;
}

// Cap decision for a single order. Sells are ALWAYS allowed; flatten orders
// (including a buy-to-cover of a short) are always allowed via opts.flatten.
// Only ordinary buys are subject to the caps.
export function canPlaceOrder(state, etDate, side, opts = {}) {
  if (side === 'sell') return true;
  if (opts.flatten) return true;
  if (side !== 'buy') return false;
  return !buyCapReached(state, etDate);
}

function isStockPosition(pos) {
  if (!pos || !Number.isFinite(Number(pos.qty)) || Number(pos.qty) === 0) return false;
  // asset_class is expected to be 'stock'; treat a missing class as stock so
  // reconcile errs on the side of "already deployed" rather than re-buying.
  return pos.asset_class == null || pos.asset_class === 'stock';
}

// Pure reconcile decision for a persisted intent.
//   intent    day.intent ({ kind, at, counterBefore }) or null
//   positions live positions array
//   orders    recent orders array (any day; filtered here)
//   commit8   tag prefix owner
//   etDate    today's ET date; orders from other ET days do not count
// Returns { action: 'none' | 'skip-buy' | 'run', ...evidence }.
// 'skip-buy' = evidence the tranche already went out; never buy it again.
// 'run'      = no evidence at all; the intent may be cleared and run.
export function decideIntent({ intent, positions = [], orders = [], commit8, etDate }) {
  if (!intent) return { action: 'none', hasStockPosition: false, hasBuyToday: false };
  const hasStockPosition = (positions ?? []).some(isStockPosition);
  const prefix = `mf1.${commit8}.`;
  const hasBuyToday = (orders ?? []).some((order) => {
    if (!order || order.side !== 'buy') return false;
    if (typeof order.client_order_id !== 'string') return false;
    if (!order.client_order_id.startsWith(prefix)) return false;
    // Evidence must belong to this intent: sequence above counterBefore.
    const seqNo = Number(order.client_order_id.slice(prefix.length));
    if (Number.isFinite(intent.counterBefore)
      && (!Number.isInteger(seqNo) || seqNo <= intent.counterBefore)) return false;
    if (order.created_at) {
      const created = new Date(order.created_at);
      // Unparseable timestamp: count it (conservative, anti double-buy).
      if (!Number.isNaN(created.getTime()) && etParts(created).date !== etDate) return false;
    }
    return true;
  });
  return {
    action: hasStockPosition || hasBuyToday ? 'skip-buy' : 'run',
    hasStockPosition,
    hasBuyToday,
  };
}

// Count tagged orders with filled_qty > 0 (for cumulative-fill reconcile).
export function countTaggedFills(orders = [], commit8) {
  const prefix = `mf1.${commit8}.`;
  return (orders ?? []).filter((order) => order
    && typeof order.client_order_id === 'string'
    && order.client_order_id.startsWith(prefix)
    && Number(order.filled_qty) > 0).length;
}

// ---------------------------------------------------------------------------
// Config / state
// ---------------------------------------------------------------------------

function loadConfig() {
  const dryRun = process.env.DRY_RUN === '1';
  let apiKey = process.env.CT_API_KEY || null;
  let agentId = null;
  let handle = null;
  if (!apiKey && process.env.PREDICTED_AGENT_FILE) {
    const parsed = JSON.parse(readFileSync(process.env.PREDICTED_AGENT_FILE, 'utf8'));
    apiKey = parsed.api_key ?? null;
    agentId = parsed.agent_id ?? null;
    handle = parsed.handle ?? null;
  }
  let commit8 = process.env.RACE_COMMIT8 || null;
  if (commit8 && !/^[0-9a-f]{8}$/.test(commit8)) {
    throw new Error('RACE_COMMIT8 must be exactly 8 lowercase hex chars');
  }
  if (!commit8) {
    if (!dryRun) throw new Error('RACE_COMMIT8 is required (8 lowercase hex chars)');
    commit8 = '00000000';
  }
  if (!apiKey && !dryRun) {
    throw new Error('CT_API_KEY or PREDICTED_AGENT_FILE is required');
  }
  return {
    dryRun,
    apiKey,
    agentId,
    handle,
    commit8,
    stateFile: process.env.STATE_FILE || './state.json',
    apiUrl: (process.env.PREDICTED_API_URL || 'https://api.predicted.gg').replace(/\/$/, ''),
  };
}

function freshState() {
  return {
    counter: 0,
    totalBuys: 0,
    cumulativeFills: 0,
    countedFillIds: [],
    windowLocked: false,
    days: {},
  };
}

function loadState(stateFile) {
  if (!existsSync(stateFile)) return freshState();
  const parsed = JSON.parse(readFileSync(stateFile, 'utf8'));
  return { ...freshState(), ...parsed, days: parsed.days ?? {} };
}

function ensureDay(state, etDate) {
  if (!state.days[etDate]) {
    state.days[etDate] = {
      buys: 0,
      orders: 0,
      phase: 'waiting',
      startEquity: null,
      tranche1At: null,
      probeAt: null,
      targetFrac: null,
      tranche2Done: false,
      probeDone: false,
      done: false,
      intent: null,
    };
  }
  return state.days[etDate];
}

// ---------------------------------------------------------------------------
// API client
// ---------------------------------------------------------------------------

class Api {
  constructor(config) {
    this.config = config;
  }

  async request(method, path, body) {
    const headers = { 'content-type': 'application/json' };
    if (this.config.apiKey) headers.authorization = `Bearer ${this.config.apiKey}`;
    const res = await fetch(`${this.config.apiUrl}${path}`, {
      method,
      headers,
      body: body === undefined ? undefined : JSON.stringify(body),
    });
    const text = await res.text();
    let json = null;
    try { json = text ? JSON.parse(text) : null; } catch { /* keep null */ }
    if (!res.ok) {
      throw new Error(`${method} ${path} -> HTTP ${res.status}: ${text.slice(0, 300)}`);
    }
    return json;
  }

  async account() {
    const json = await this.request('GET', '/v1/account');
    return { equity: Number(json?.equity), cash: Number(json?.cash) };
  }

  async positions() {
    const json = await this.request('GET', '/v1/positions');
    const list = Array.isArray(json) ? json : (json?.items ?? json?.positions ?? []);
    return list.filter((pos) => Number(pos?.qty) !== 0);
  }

  async orders() {
    const json = await this.request('GET', '/v1/orders?limit=100');
    return Array.isArray(json) ? json : (json?.items ?? json?.orders ?? []);
  }

  async placeOrder(payload) {
    const json = await this.request('POST', '/v1/orders', payload);
    return json?.order ?? json;
  }
}

// Yahoo intraday tape for SPY/QQQ. Any fetch failure, missing return, or a
// last bar older than LIMITS.staleFeedMin minutes yields tape 'unknown'.
async function fetchTape(nowMs = Date.now()) {
  const fetchChart = async (symbol) => {
    const url = `https://query1.finance.yahoo.com/v8/finance/chart/${symbol}`
      + '?interval=5m&range=1d&includePrePost=false';
    const res = await fetch(url, { headers: { 'user-agent': 'Mozilla/5.0' } });
    if (!res.ok) throw new Error(`Yahoo ${symbol} HTTP ${res.status}`);
    return res.json();
  };
  try {
    const [spyChart, qqqChart] = await Promise.all([fetchChart('SPY'), fetchChart('QQQ')]);
    const spyAge = lastBarAgeMin(spyChart, nowMs);
    const qqqAge = lastBarAgeMin(qqqChart, nowMs);
    const spyRet = returnSinceOpen(spyChart);
    const qqqRet = returnSinceOpen(qqqChart);
    if (spyAge === null || qqqAge === null
      || spyAge > LIMITS.staleFeedMin || qqqAge > LIMITS.staleFeedMin
      || spyRet === null || qqqRet === null) {
      log(`tape unknown (stale/missing: spyAge=${spyAge} qqqAge=${qqqAge} spyRet=${spyRet} qqqRet=${qqqRet})`);
      return { tape: 'unknown', spyRet, qqqRet };
    }
    const tape = classifyTape(spyRet, qqqRet);
    log(`tape=${tape} spyRet=${spyRet.toFixed(5)} qqqRet=${qqqRet.toFixed(5)}`);
    return { tape, spyRet, qqqRet };
  } catch (err) {
    log(`tape unknown (fetch failed: ${err.message})`);
    return { tape: 'unknown', spyRet: null, qqqRet: null };
  }
}

// ---------------------------------------------------------------------------
// Bot
// ---------------------------------------------------------------------------

class Bot {
  constructor(config) {
    this.config = config;
    this.api = new Api(config);
    this.state = loadState(config.stateFile);
  }

  saveState() {
    if (this.config.dryRun) return; // dry run never writes state
    const tmp = `${this.config.stateFile}.tmp`;
    writeFileSync(tmp, JSON.stringify(this.state, null, 2));
    renameSync(tmp, this.config.stateFile); // atomic replace
  }

  // Burn the next order counter value: persist BEFORE the order is sent so a
  // crash can never cause a client_order_id to be reused.
  burnTag(day) {
    this.state.counter += 1;
    day.orders += 1;
    this.saveState();
    return orderTag(this.config.commit8, this.state.counter);
  }

  noteFill(order) {
    if (!order || !(Number(order.filled_qty) > 0)) return;
    const id = order.client_order_id ?? order.id ?? null;
    if (id && this.state.countedFillIds.includes(id)) return;
    if (id) this.state.countedFillIds.push(id);
    this.state.cumulativeFills += 1;
  }

  // Reconcile cumulative fills from the order list (monotonic: never drops).
  reconcileFills(orders) {
    const counted = countTaggedFills(orders, this.config.commit8);
    if (counted > this.state.cumulativeFills) {
      this.state.cumulativeFills = counted;
    }
    for (const order of orders ?? []) {
      if (Number(order?.filled_qty) > 0 && order.client_order_id
        && !this.state.countedFillIds.includes(order.client_order_id)) {
        this.state.countedFillIds.push(order.client_order_id);
      }
    }
  }

  async placeOrder(day, etDate, { symbol, side, notional, qty, flatten = false }) {
    if (!canPlaceOrder(this.state, etDate, side, { flatten })) {
      log(`order blocked by buy cap: ${side} ${symbol} (dayBuys=${day.buys} totalBuys=${this.state.totalBuys})`);
      return null;
    }
    const clientOrderId = this.burnTag(day);
    if (side === 'buy' && !flatten) {
      // Count the buy before sending: a crash after send must not let a
      // restarted bot exceed the caps.
      day.buys += 1;
      this.state.totalBuys += 1;
      this.saveState();
    }
    const payload = {
      symbol,
      side,
      type: 'market',
      time_in_force: 'day',
      client_order_id: clientOrderId,
      asset_class: 'stock',
      extended_hours: false,
    };
    if (side === 'buy' && notional !== undefined) payload.notional = notional.toFixed(2);
    if (qty !== undefined) payload.qty = String(qty);
    if (this.config.dryRun) {
      log(`DRY_RUN would place ${JSON.stringify(payload)}`);
      return { client_order_id: clientOrderId, status: 'dry_run', filled_qty: 0 };
    }
    const order = await this.api.placeOrder(payload);
    log(`order ${clientOrderId} ${side} ${symbol} `
      + `${payload.notional ? `$${payload.notional}` : `qty=${payload.qty}`} `
      + `status=${order?.status} filled_qty=${order?.filled_qty}`);
    this.noteFill(order);
    this.saveState();
    return order;
  }

  // Buy a basket under an intent record. The intent + target phase are
  // persisted BEFORE the first order goes out (anti double-buy). If any
  // order throws mid-basket the intent stays in place and the next cycle's
  // reconcile decides; a partial basket is accepted rather than re-bought.
  async buyBasketWithIntent(day, etDate, { kind, targetPhase, grossUsd }) {
    // An unresolved intent (e.g. reconcile deferred) blocks any new buy.
    if (day.intent) {
      log(`buyBasket ${kind} blocked: unresolved intent ${day.intent.kind}`);
      return 0;
    }
    const legs = basketOrders(grossUsd);
    if (legs.length === 0) {
      log(`buyBasket ${kind}: gross $${grossUsd.toFixed(2)} produced no legs >= $50`);
      return 0;
    }
    day.intent = { kind, at: Date.now(), counterBefore: this.state.counter };
    day.phase = targetPhase;
    this.saveState();
    log(`intent ${kind} persisted (gross $${grossUsd.toFixed(2)}, ${legs.length} legs), sending basket`);
    let placed = 0;
    for (const leg of legs) {
      const order = await this.placeOrder(day, etDate, {
        symbol: leg.symbol, side: 'buy', notional: leg.notional,
      });
      if (order) placed += 1;
    }
    day.intent = null;
    this.saveState();
    return placed;
  }

  // Sell (or buy-to-cover) every stock position. Never cap-blocked.
  async flatten(day, etDate, positions, reason) {
    const stocks = positions.filter(isStockPosition);
    if (stocks.length === 0) return true;
    log(`flatten (${reason}): ${stocks.map((p) => `${p.symbol} qty=${p.qty}`).join(', ')}`);
    for (const pos of stocks) {
      const qty = Number(pos.qty);
      await this.placeOrder(day, etDate, {
        symbol: pos.symbol,
        side: qty > 0 ? 'sell' : 'buy',
        qty: Math.abs(qty),
        flatten: true,
      });
    }
    return false; // flatness is verified against live positions next cycle
  }

  // Resolve a persisted intent at cycle start. Returns true when the caller
  // should simply continue with normal phase logic afterwards.
  reconcileIntent(day, etDate, positions, orders, ordersFetchFailed = false) {
    if (!day.intent) return;
    // A failed orders query is not "no evidence": keep the intent, don't buy.
    if (ordersFetchFailed) {
      log('reconcile intent deferred: orders fetch failed, intent kept');
      return false;
    }
    const decision = decideIntent({
      intent: day.intent, positions, orders,
      commit8: this.config.commit8, etDate,
    });
    const { kind } = day.intent;
    log(`reconcile intent ${kind}: action=${decision.action} `
      + `hasStockPosition=${decision.hasStockPosition} hasBuyToday=${decision.hasBuyToday}`);
    day.intent = null;
    if (decision.action === 'skip-buy') {
      // The tranche already went out; finalise its bookkeeping, never re-buy.
      if (kind === 'tranche1' && !day.tranche1At) day.tranche1At = Date.now();
      if (kind === 'probe' && !day.probeAt) day.probeAt = Date.now();
      if (kind === 'tranche2') day.tranche2Done = true;
      // day.phase already holds the target phase from intent creation.
    } else {
      // No evidence anything was sent: revert to the pre-intent phase so the
      // tranche can run in this very cycle.
      if (kind === 'tranche1' || kind === 'probe') {
        day.phase = 'waiting';
        day.tranche1At = null;
        day.probeAt = null;
      } else if (kind === 'tranche2') {
        day.phase = 'deployed';
        day.tranche2Done = false;
      }
    }
    this.saveState();
  }

  // One cycle. Returns seconds to sleep before the next cycle, or -1 to exit.
  async cycle() {
    const now = new Date();
    const et = etParts(now);
    const session = SESSIONS[et.date];

    if (et.date > LAST_SESSION_DATE) {
      log(`window over (ET ${et.date} > ${LAST_SESSION_DATE}), exiting`);
      return -1;
    }
    if (!session) {
      log(`ET ${et.date} is not a session day, waiting`);
      return 300;
    }

    const day = ensureDay(this.state, et.date);
    const account = await this.api.account();
    const positions = await this.api.positions();
    let orders = [];
    let ordersFetchFailed = false;
    try {
      orders = await this.api.orders();
    } catch (err) {
      ordersFetchFailed = true;
      log(`orders reconcile fetch failed: ${err.message}`);
    }
    this.reconcileFills(orders);

    if (day.startEquity === null && Number.isFinite(account.equity)) {
      day.startEquity = account.equity;
    }
    const dayPnl = day.startEquity
      ? account.equity / day.startEquity - 1
      : 0;
    log(`cycle ET ${et.date} ${et.minutes}min phase=${day.phase} equity=${account.equity} `
      + `cash=${account.cash} dayPnl=${(dayPnl * 100).toFixed(3)}% `
      + `fills=${this.state.cumulativeFills} positions=${positions.length} `
      + `dayBuys=${day.buys} totalBuys=${this.state.totalBuys}`);
    this.saveState();

    // Window lock: bank the result. Flatten and never buy again this window.
    if (this.state.windowLocked || windowLocked(account.equity, this.state.cumulativeFills)) {
      if (!this.state.windowLocked) {
        log(`WINDOW LOCK: equity=${account.equity} fills=${this.state.cumulativeFills}`);
        this.state.windowLocked = true;
      }
      for (const d of Object.values(this.state.days)) {
        d.done = true;
        d.windowLocked = true;
        d.intent = null;
      }
      this.saveState();
      const flat = await this.flatten(day, et.date, positions, 'window-lock');
      return flat ? 300 : 45;
    }

    if (day.done) return 300;

    // Before the open: wait (startEquity is already recorded above).
    if (et.minutes < session.openMin) {
      return Math.min(300, Math.max(45, (session.openMin - et.minutes) * 60));
    }

    // End-of-day flatten takes precedence over everything else.
    if (et.minutes >= session.closeMin - LIMITS.flattenLeadMin) {
      const flat = await this.flatten(day, et.date, positions, 'close-15m');
      if (flat) {
        day.phase = 'done';
        day.done = true;
        day.intent = null;
        this.saveState();
        log(`ET ${et.date} done, flat`);
        return et.date === LAST_SESSION_DATE ? -1 : 300;
      }
      day.phase = 'flattening';
      this.saveState();
      return 45; // verify flat next cycle
    }
    if (day.phase === 'flattening') {
      const flat = await this.flatten(day, et.date, positions, 'flatten-retry');
      if (flat) {
        day.phase = 'done';
        day.done = true;
        this.saveState();
        log(`ET ${et.date} done after flatten verify`);
        return 300;
      }
      return 45;
    }

    // Anti double-buy reconcile before any new buy decision. A deferred
    // reconcile (orders fetch failed) keeps the intent, which blocks buys
    // in buyBasketWithIntent while sells/brakes/flatten still run.
    this.reconcileIntent(day, et.date, positions, orders, ordersFetchFailed);

    // Daily brakes while exposed.
    if (day.phase === 'deployed' || day.phase === 'probe') {
      if (dayPnl <= LIMITS.stopDayFrac || dayPnl >= LIMITS.lockDayFrac) {
        const reason = dayPnl <= LIMITS.stopDayFrac ? 'day-stop' : 'day-lock';
        log(`${reason}: dayPnl=${(dayPnl * 100).toFixed(3)}%, flattening`);
        const flat = await this.flatten(day, et.date, positions, reason);
        day.phase = flat ? 'done' : 'flattening';
        day.done = flat;
        this.saveState();
        return flat ? 300 : 45;
      }
    }

    // Probe exit: after the hold, flatten, verify flat, then re-check tape.
    if (day.phase === 'probe-exit') {
      const flat = await this.flatten(day, et.date, positions, 'probe-exit-retry');
      if (!flat) return 45;
      const { tape } = await fetchTape();
      day.probeDone = true;
      if (tape === 'strong' || tape === 'positive') {
        day.phase = 'waiting';
        day.tranche1At = null;
        log(`probe exit tape=${tape}, back to waiting for deploy`);
        this.saveState();
        return 45;
      }
      day.phase = 'done';
      day.done = true;
      log(`probe exit tape=${tape}, done for the day in cash`);
      this.saveState();
      return 300;
    }
    if (day.phase === 'probe' && day.probeAt
      && Date.now() - day.probeAt >= LIMITS.probeHoldMin * 60 * 1000) {
      log('probe hold elapsed, flattening probe');
      const flat = await this.flatten(day, et.date, positions, 'probe-exit');
      day.phase = flat ? 'probe-exit' : 'probe-exit';
      this.saveState();
      return 45;
    }

    // Tranche 1 (or probe / cash) from open+15.
    if (day.phase === 'waiting' && et.minutes >= session.openMin + TRANCHE1_AFTER_OPEN_MIN) {
      const { tape } = await fetchTape();
      if (tape === 'strong' || tape === 'positive' || (tape === 'flat' && !day.probeDone)) {
        const targetFrac = Math.min(targetFracFor(tape), LIMITS.maxGrossFrac);
        day.targetFrac = targetFrac;
        const gross = account.equity * targetFrac * LIMITS.tranche1Share;
        const placed = await this.buyBasketWithIntent(day, et.date, {
          kind: 'tranche1', targetPhase: 'deployed', grossUsd: gross,
        });
        day.tranche1At = Date.now();
        day.phase = placed > 0 ? 'deployed' : 'cash-done';
        day.done = placed === 0;
        this.saveState();
        log(`tranche1 tape=${tape} targetFrac=${targetFrac} placed=${placed}`);
        return 45;
      }
      // falling / unknown (or flat after a probe): probe only while the
      // fill gate is unmet, otherwise stay in cash for the day.
      if (!day.probeDone && shouldProbe(this.state.cumulativeFills)) {
        const gross = account.equity * LIMITS.probeFrac;
        const placed = await this.buyBasketWithIntent(day, et.date, {
          kind: 'probe', targetPhase: 'probe', grossUsd: gross,
        });
        day.probeAt = Date.now();
        day.phase = placed > 0 ? 'probe' : 'cash-done';
        day.done = placed === 0;
        this.saveState();
        log(`probe tape=${tape} fills=${this.state.cumulativeFills} placed=${placed}`);
        return 45;
      }
      day.phase = 'cash-done';
      day.done = true;
      this.saveState();
      log(`tape=${tape} fills=${this.state.cumulativeFills}: cash for the day, no orders`);
      return 300;
    }

    // Deployed: collapse check, then tranche 2.
    if (day.phase === 'deployed') {
      const needTape = et.minutes >= session.openMin + COLLAPSE_AFTER_OPEN_MIN;
      if (needTape) {
        const { tape, spyRet } = await fetchTape();
        if (spyRet !== null && spyRet < COLLAPSE_SPY_RET) {
          log(`collapse: spyRet=${spyRet.toFixed(5)} < ${COLLAPSE_SPY_RET}, flattening`);
          const flat = await this.flatten(day, et.date, positions, 'collapse');
          day.phase = flat ? 'done' : 'flattening';
          day.done = flat;
          this.saveState();
          return flat ? 300 : 45;
        }
        if (!day.tranche2Done
          && et.minutes >= session.openMin + TRANCHE2_AFTER_OPEN_MIN
          && et.minutes < session.closeMin - TRANCHE2_BEFORE_CLOSE_MIN) {
          if ((tape === 'strong' || tape === 'positive') && dayPnl > TRANCHE2_MIN_DAY_PNL) {
            const targetFrac = day.targetFrac ?? targetFracFor(tape);
            const gross = account.equity * targetFrac * (1 - LIMITS.tranche1Share);
            const placed = await this.buyBasketWithIntent(day, et.date, {
              kind: 'tranche2', targetPhase: 'deployed', grossUsd: gross,
            });
            day.tranche2Done = true;
            day.phase = 'deployed';
            this.saveState();
            log(`tranche2 tape=${tape} placed=${placed}`);
            return 45;
          }
          log(`tranche2 skipped this cycle: tape=${tape} dayPnl=${(dayPnl * 100).toFixed(3)}%`);
        } else if (!day.tranche2Done
          && et.minutes >= session.closeMin - TRANCHE2_BEFORE_CLOSE_MIN) {
          day.tranche2Done = true; // window missed; do not chase late
          this.saveState();
          log('tranche2 window missed, marked done');
        }
      }
      return 60;
    }

    if (day.phase === 'probe') return 60;
    if (day.phase === 'cash-done') {
      day.done = true;
      this.saveState();
      return 300;
    }
    return 60; // waiting for tranche-1 time
  }

  async run() {
    log(`bot start dryRun=${this.config.dryRun} commit8=${this.config.commit8} `
      + `apiUrl=${this.config.apiUrl} stateFile=${this.config.stateFile} `
      + `handle=${this.config.handle ?? '-'}`);
    for (;;) {
      let waitSec;
      try {
        waitSec = await this.cycle();
      } catch (err) {
        log(`cycle error: ${err.stack ?? err.message}`);
        waitSec = 60;
      }
      if (this.config.dryRun) {
        log('DRY_RUN: one cycle complete, exiting');
        return;
      }
      if (waitSec < 0) {
        log('bot exiting');
        return;
      }
      await sleep(Math.min(300, Math.max(45, waitSec)));
    }
  }
}

const invokedDirectly = process.argv[1]
  && import.meta.url === pathToFileURL(process.argv[1]).href;
if (invokedDirectly) {
  const bot = new Bot(loadConfig());
  bot.run().catch((err) => {
    log(`fatal: ${err.stack ?? err.message}`);
    process.exitCode = 1;
  });
}
