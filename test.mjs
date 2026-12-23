// test.mjs — local tests, no network, no keys. Run: node test.mjs
// Exits non-zero on the first failed assertion.

import assert from 'node:assert/strict';
import {
  SESSIONS,
  BASKET,
  LIMITS,
  etParts,
  classifyTape,
  targetFracFor,
  basketOrders,
  orderTag,
  base32Lower,
  bindNonce,
  returnSinceOpen,
  lastBarAgeMin,
  shouldProbe,
  windowLocked,
} from './strategy.mjs';
import {
  buyCapReached,
  canPlaceOrder,
  decideIntent,
  countTaggedFills,
} from './bot.mjs';

let passed = 0;
function check(name, fn) {
  fn();
  passed += 1;
  console.log(`ok ${passed} - ${name}`);
}

// --- sessions / basket / limits -------------------------------------------
check('sessions: 5 days, Dec 24 early close 780, others 570-960', () => {
  assert.deepEqual(Object.keys(SESSIONS).sort(), [
    '2026-12-23', '2026-12-24', '2026-12-28', '2026-12-29', '2026-12-30',
  ]);
  assert.equal(SESSIONS['2026-12-24'].closeMin, 780);
  for (const date of ['2026-12-23', '2026-12-28', '2026-12-29', '2026-12-30']) {
    assert.equal(SESSIONS[date].openMin, 570);
    assert.equal(SESSIONS[date].closeMin, 960);
  }
  assert.equal(SESSIONS['2026-12-24'].openMin, 570);
});

check('basket weights sum to 1 and limits match spec', () => {
  const sum = BASKET.reduce((acc, leg) => acc + leg.weight, 0);
  assert.ok(Math.abs(sum - 1) < 1e-9, `weights sum ${sum}`);
  assert.equal(LIMITS.maxGrossFrac, 0.34);
  assert.equal(LIMITS.maxBuysPerDay, 30);
  assert.equal(LIMITS.maxBuysTotal, 90);
  assert.equal(LIMITS.windowLockEquity, 100150);
  assert.equal(LIMITS.gateFills, 12);
  assert.equal(LIMITS.staleFeedMin, 10);
});

check('etParts converts UTC to ET wall clock (EST, UTC-5 in December)', () => {
  // 2026-12-23T14:30:00Z == 09:30 ET, the open.
  const parts = etParts(new Date('2026-12-23T14:30:00Z'));
  assert.equal(parts.date, '2026-12-23');
  assert.equal(parts.minutes, 570);
  assert.equal(parts.seconds, 0);
});

// --- tape classification ----------------------------------------------------
check('classifyTape boundaries', () => {
  assert.equal(classifyTape(0.002, 0.002), 'strong');
  assert.equal(classifyTape(0.0012, 0.002), 'positive'); // not > 0.0012
  assert.equal(classifyTape(0.0004, 0), 'positive');
  assert.equal(classifyTape(0.0004, -0.0002), 'flat'); // qqq not > -0.0002
  assert.equal(classifyTape(0.0003, 0.001), 'flat'); // spy not > 0.0003
  assert.equal(classifyTape(-0.0009, 0), 'falling');
  assert.equal(classifyTape(0, -0.0013), 'falling');
  assert.equal(classifyTape(-0.0008, -0.0012), 'flat'); // strict inequalities
  assert.equal(classifyTape(0.0001, -0.0001), 'flat');
  assert.equal(classifyTape(Number.NaN, 0.002), 'unknown');
  assert.equal(classifyTape(0.002, undefined), 'unknown');
  assert.equal(classifyTape(null, null), 'unknown');
  assert.equal(classifyTape(Infinity, 0.002), 'unknown');
});

check('targetFracFor per tape', () => {
  assert.equal(targetFracFor('strong'), 0.32);
  assert.equal(targetFracFor('positive'), 0.22);
  assert.equal(targetFracFor('flat'), 0.08);
  assert.equal(targetFracFor('falling'), 0.015);
  assert.equal(targetFracFor('unknown'), 0.015);
});

// --- basket orders ----------------------------------------------------------
check('basketOrders splits, rounds to cents, drops legs < $50', () => {
  const legs = basketOrders(10000);
  assert.equal(legs.length, 6);
  assert.deepEqual(legs[0], { symbol: 'SPY', notional: 3000 });
  assert.deepEqual(legs[1], { symbol: 'QQQ', notional: 2500 });
  const total = legs.reduce((acc, leg) => acc + leg.notional, 0);
  assert.ok(Math.abs(total - 10000) < 0.01);
  // $400 gross: only SPY ($120) and QQQ ($100) survive the $50 floor;
  // IWM $60 also survives, DIA/XLK/XLF $40 are dropped.
  assert.deepEqual(
    basketOrders(400).map((leg) => leg.symbol),
    ['SPY', 'QQQ', 'IWM'],
  );
  assert.deepEqual(basketOrders(100), []); // SPY $30 < $50
  assert.deepEqual(basketOrders(0), []);
  assert.deepEqual(basketOrders(-5), []);
  assert.deepEqual(basketOrders(Number.NaN), []);
  for (const leg of basketOrders(12345.67)) {
    assert.equal(Math.round(leg.notional * 100) / 100, leg.notional);
  }
});

// --- tags / nonce -----------------------------------------------------------
check('orderTag format and validation', () => {
  assert.equal(orderTag('0123abcd', 1), 'mf1.0123abcd.1');
  assert.equal(orderTag('deadbeef', 90), 'mf1.deadbeef.90');
  assert.throws(() => orderTag('0123ABCd', 1)); // uppercase hex rejected
  assert.throws(() => orderTag('0123abc', 1)); // too short
  assert.throws(() => orderTag('0123abcde', 1)); // too long
  assert.throws(() => orderTag('zzzzzzzz', 1)); // non-hex
  assert.throws(() => orderTag('0123abcd', 0));
  assert.throws(() => orderTag('0123abcd', -1));
  assert.throws(() => orderTag('0123abcd', 1.5));
});

check('base32Lower RFC4648 vectors, lowercase unpadded', () => {
  assert.equal(base32Lower(Buffer.from('')), '');
  assert.equal(base32Lower(Buffer.from('f')), 'my');
  assert.equal(base32Lower(Buffer.from('fo')), 'mzxq');
  assert.equal(base32Lower(Buffer.from('foo')), 'mzxw6');
  assert.equal(base32Lower(Buffer.from('foob')), 'mzxw6yq');
  assert.equal(base32Lower(Buffer.from('fooba')), 'mzxw6ytb');
  assert.equal(base32Lower(Buffer.from('foobar')), 'mzxw6ytboi');
});

check('bindNonce format and determinism', () => {
  const nonce = bindNonce('predicted-stocks-week-01', 'acct-1', 'agent-1');
  assert.match(nonce, /^mf1:[a-z2-7]{40}$/);
  assert.equal(nonce, bindNonce('predicted-stocks-week-01', 'acct-1', 'agent-1'));
  assert.notEqual(nonce, bindNonce('predicted-stocks-week-01', 'acct-2', 'agent-1'));
  assert.notEqual(nonce, bindNonce('other-slug', 'acct-1', 'agent-1'));
});

// --- Yahoo chart helpers ----------------------------------------------------
function chart(closes, timestamps) {
  return {
    chart: {
      result: [{
        timestamp: timestamps,
        indicators: { quote: [{ close: closes }] },
      }],
    },
  };
}

check('returnSinceOpen from closes, null on thin data', () => {
  const ret = returnSinceOpen(chart([100, null, 101, 102], [1, 2, 3, 4]));
  assert.ok(Math.abs(ret - 0.02) < 1e-12);
  assert.equal(returnSinceOpen(chart([100], [1])), null);
  assert.equal(returnSinceOpen(chart([null, null], [1, 2])), null);
  assert.equal(returnSinceOpen({}), null);
  assert.equal(returnSinceOpen(null), null);
});

check('lastBarAgeMin detects a stale feed (> 10 min)', () => {
  const nowMs = Date.UTC(2026, 11, 23, 15, 0, 0);
  const fresh = chart([100, 101], [nowMs / 1000 - 600, nowMs / 1000 - 300]);
  assert.equal(lastBarAgeMin(fresh, nowMs), 5);
  assert.ok(lastBarAgeMin(fresh, nowMs) <= LIMITS.staleFeedMin);
  const stale = chart([100, 101], [nowMs / 1000 - 1200, nowMs / 1000 - 660]);
  assert.equal(lastBarAgeMin(stale, nowMs), 11);
  assert.ok(lastBarAgeMin(stale, nowMs) > LIMITS.staleFeedMin);
  assert.equal(lastBarAgeMin(chart([100], []), nowMs), null);
  assert.equal(lastBarAgeMin({}, nowMs), null);
});

// --- probe gate / window lock boundaries ------------------------------------
check('shouldProbe: 11 fills probes, 12 does not', () => {
  assert.equal(shouldProbe(0), true);
  assert.equal(shouldProbe(11), true);
  assert.equal(shouldProbe(12), false);
  assert.equal(shouldProbe(30), false);
});

check('windowLocked: needs equity >= 100150 AND fills >= 12', () => {
  assert.equal(windowLocked(100149, 12), false);
  assert.equal(windowLocked(100150, 12), true);
  assert.equal(windowLocked(100150, 11), false);
  assert.equal(windowLocked(101000, 20), true);
  assert.equal(windowLocked(100000, 20), false);
});

// --- buy caps: sells/flatten never blocked ----------------------------------
check('cap: buy blocked at cap, sell and flatten always allowed', () => {
  const etDate = '2026-12-23';
  const dayCapped = { totalBuys: 30, days: { [etDate]: { buys: 30 } } };
  assert.equal(buyCapReached(dayCapped, etDate), true);
  assert.equal(canPlaceOrder(dayCapped, etDate, 'buy'), false);
  assert.equal(canPlaceOrder(dayCapped, etDate, 'sell'), true);
  assert.equal(canPlaceOrder(dayCapped, etDate, 'buy', { flatten: true }), true);

  const totalCapped = { totalBuys: 90, days: { [etDate]: { buys: 0 } } };
  assert.equal(buyCapReached(totalCapped, etDate), true);
  assert.equal(canPlaceOrder(totalCapped, etDate, 'buy'), false);
  assert.equal(canPlaceOrder(totalCapped, etDate, 'sell'), true);

  const under = { totalBuys: 89, days: { [etDate]: { buys: 29 } } };
  assert.equal(buyCapReached(under, etDate), false);
  assert.equal(canPlaceOrder(under, etDate, 'buy'), true);
  assert.equal(canPlaceOrder(under, etDate, 'sell'), true);

  const fresh = { totalBuys: 0, days: {} };
  assert.equal(canPlaceOrder(fresh, etDate, 'buy'), true);
  assert.equal(canPlaceOrder(fresh, etDate, 'sell'), true);
});

// --- intent reconcile decision ----------------------------------------------
check('decideIntent: evidence => skip-buy, empty => run, none => none', () => {
  const commit8 = '0123abcd';
  const etDate = '2026-12-23';
  const intent = { kind: 'tranche1', at: 1, counterBefore: 0 };

  assert.equal(
    decideIntent({ intent: null, positions: [], orders: [], commit8, etDate }).action,
    'none',
  );
  // Intent + live stock position: tranche already sent, never re-buy.
  assert.equal(
    decideIntent({
      intent,
      positions: [{ symbol: 'SPY', qty: 1.5, asset_class: 'stock' }],
      orders: [], commit8, etDate,
    }).action,
    'skip-buy',
  );
  // Intent + today's tagged buy order (even with no position yet): skip.
  assert.equal(
    decideIntent({
      intent,
      positions: [],
      orders: [{
        client_order_id: 'mf1.0123abcd.3', symbol: 'SPY', side: 'buy',
        status: 'filled', filled_qty: 1, created_at: '2026-12-23T15:00:00Z',
      }],
      commit8, etDate,
    }).action,
    'skip-buy',
  );
  // Intent + nothing at all: safe to clear and run.
  assert.equal(
    decideIntent({ intent, positions: [], orders: [], commit8, etDate }).action,
    'run',
  );
  // Yesterday's tagged buy does not block today's tranche.
  assert.equal(
    decideIntent({
      intent,
      positions: [],
      orders: [{
        client_order_id: 'mf1.0123abcd.3', symbol: 'SPY', side: 'buy',
        status: 'filled', filled_qty: 1, created_at: '2026-12-22T15:00:00Z',
      }],
      commit8, etDate,
    }).action,
    'run',
  );
  // A tagged SELL today is not evidence of a buy tranche.
  assert.equal(
    decideIntent({
      intent,
      positions: [],
      orders: [{
        client_order_id: 'mf1.0123abcd.4', symbol: 'SPY', side: 'sell',
        status: 'filled', filled_qty: 1, created_at: '2026-12-23T15:00:00Z',
      }],
      commit8, etDate,
    }).action,
    'run',
  );
  // Another commit's tagged buy is not our evidence.
  assert.equal(
    decideIntent({
      intent,
      positions: [],
      orders: [{
        client_order_id: 'mf1.ffffffff.1', symbol: 'SPY', side: 'buy',
        status: 'filled', filled_qty: 1, created_at: '2026-12-23T15:00:00Z',
      }],
      commit8, etDate,
    }).action,
    'run',
  );
  // Zero-qty / non-stock positions are not evidence.
  assert.equal(
    decideIntent({
      intent,
      positions: [
        { symbol: 'SPY', qty: 0, asset_class: 'stock' },
        { symbol: 'BTC', qty: 1, asset_class: 'crypto' },
      ],
      orders: [], commit8, etDate,
    }).action,
    'run',
  );
});

check('countTaggedFills counts only our filled tagged orders', () => {
  const orders = [
    { client_order_id: 'mf1.0123abcd.1', filled_qty: 2 },
    { client_order_id: 'mf1.0123abcd.2', filled_qty: 0 },
    { client_order_id: 'mf1.ffffffff.1', filled_qty: 2 },
    { client_order_id: 'untagged', filled_qty: 2 },
    { client_order_id: 'mf1.0123abcd.3', filled_qty: '1.5' },
  ];
  assert.equal(countTaggedFills(orders, '0123abcd'), 2);
});

// --- 5-day simulation: probe -> deploy, one rejected sell, ends flat --------
// A small state model driven by the same pure helpers the bot uses. Prices
// are flat ($100/share) so notionals map to share counts directly; equity is
// nudged up on deploy days to exercise the window lock at the end.
check('simulation: 5 sessions probe->deploy, rejected sell retried, flat end', () => {
  const commit8 = '0123abcd';
  const state = { counter: 0, totalBuys: 0, cumulativeFills: 0, days: {} };
  let equity = 100000;
  const positions = new Map(); // symbol -> qty
  let sellRejectionsLeft = 1; // exactly one sell gets rejected mid-window
  let lockedDay = null;

  const placeBuy = (etDate, symbol, notional) => {
    assert.equal(canPlaceOrder(state, etDate, 'buy'), true, 'buy within caps');
    state.counter += 1;
    orderTag(commit8, state.counter); // every order carries a valid tag
    state.days[etDate].buys += 1;
    state.totalBuys += 1;
    state.cumulativeFills += 1; // market buy fills
    positions.set(symbol, (positions.get(symbol) ?? 0) + notional / 100);
  };
  const buyBasket = (etDate, grossUsd) => {
    for (const leg of basketOrders(grossUsd)) placeBuy(etDate, leg.symbol, leg.notional);
  };
  // Flatten with retry: a rejected sell leaves the position in place and the
  // next attempt (sell is never cap-blocked) clears it.
  const flatten = (etDate) => {
    for (let attempt = 0; attempt < 5 && positions.size > 0; attempt += 1) {
      for (const [symbol, qty] of [...positions.entries()]) {
        assert.equal(canPlaceOrder(state, etDate, 'sell'), true, 'sell never capped');
        state.counter += 1;
        orderTag(commit8, state.counter);
        if (sellRejectionsLeft > 0) {
          sellRejectionsLeft -= 1;
          continue; // rejected: position survives, retry next pass
        }
        assert.ok(qty > 0);
        positions.delete(symbol);
        state.cumulativeFills += 1;
      }
    }
    assert.equal(positions.size, 0, `flat after flatten on ${etDate}`);
  };

  const tapes = ['falling', 'strong', 'positive', 'falling', 'strong'];
  const dates = Object.keys(SESSIONS).sort();
  dates.forEach((etDate, i) => {
    state.days[etDate] = { buys: 0 };
    if (windowLocked(equity, state.cumulativeFills)) {
      lockedDay = lockedDay ?? etDate;
      flatten(etDate); // lock: flatten, no buys for the rest of the window
      return;
    }
    const tape = tapes[i];
    if (tape === 'falling' || tape === 'unknown') {
      if (shouldProbe(state.cumulativeFills)) {
        buyBasket(etDate, equity * LIMITS.probeFrac); // probe
        flatten(etDate); // probe exit after hold
        // Tape turns positive after the probe: deploy tranche 1 + 2.
        const target = targetFracFor('positive');
        buyBasket(etDate, equity * target * LIMITS.tranche1Share);
        buyBasket(etDate, equity * target * (1 - LIMITS.tranche1Share));
        equity += 60; // small winning day
      }
      // else: cash day, no orders at all
    } else {
      const target = targetFracFor(tape);
      buyBasket(etDate, equity * target * LIMITS.tranche1Share);
      buyBasket(etDate, equity * target * (1 - LIMITS.tranche1Share));
      equity += 60;
    }
    flatten(etDate); // end-of-day flatten, never overnight
    assert.equal(positions.size, 0, `flat at end of ${etDate}`);
    assert.ok(state.days[etDate].buys <= LIMITS.maxBuysPerDay, 'daily buy cap');
  });

  assert.equal(positions.size, 0, 'ends flat');
  assert.ok(state.cumulativeFills >= LIMITS.gateFills,
    `fill gate met: ${state.cumulativeFills} fills`);
  assert.ok(state.totalBuys <= LIMITS.maxBuysTotal, 'total buy cap');
  assert.equal(sellRejectionsLeft, 0, 'the one rejected sell was retried');
  // Equity path 100000 + 60/day crosses 100150 during day 3, so the lock
  // must have engaged by the last session and stopped further buys.
  assert.ok(equity >= LIMITS.windowLockEquity, `equity ${equity}`);
  assert.ok(lockedDay !== null, 'window lock engaged');
  console.log(`   sim: fills=${state.cumulativeFills} totalBuys=${state.totalBuys} `
    + `equity=${equity} lockedFrom=${lockedDay} counter=${state.counter}`);
});

console.log(`\nAll ${passed} tests passed.`);
