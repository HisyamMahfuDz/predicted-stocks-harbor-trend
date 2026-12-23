// Offline checks for Harbor Trend Equities. Run: node test.mjs
import assert from 'node:assert';
import {
  BASKET, LIMITS, SESSIONS, base32Lower, basketOrders, bindNonce,
  classifyTape, orderTag, returnSinceOpen, sessionFor, targetFracFor,
} from './strategy.mjs';

// Basket weights sum to 1 and stay in liquid ETFs.
const weightSum = BASKET.reduce((s, b) => s + b.weight, 0);
assert.ok(Math.abs(weightSum - 1) < 1e-9, 'weights sum to 1');
assert.equal(BASKET.length, 6);

// Sessions: five race days, Dec 24 early close, Dec 25 absent.
assert.equal(Object.keys(SESSIONS).length, 5);
assert.equal(sessionFor('2026-12-24').closeMin, 780);
assert.equal(sessionFor('2026-12-25'), null);
assert.equal(sessionFor('2026-12-30').closeMin, 960);

// Tape classification and sizing stay conservative for gamma=10.
assert.equal(classifyTape(0.003, 0.002), 'strong');
assert.equal(classifyTape(0.0006, 0.0001), 'positive');
assert.equal(classifyTape(-0.002, 0.0005), 'falling');
assert.equal(classifyTape(0.0001, -0.0001), 'flat');
assert.equal(classifyTape(null, 0.001), 'unknown');
assert.ok(targetFracFor('strong') <= LIMITS.maxGrossFrac);
assert.ok(targetFracFor('unknown') <= LIMITS.probeFrac);
assert.ok(LIMITS.maxGrossFrac <= 0.35, 'gross cap stays modest');

// Fill insurance: even a probe day round-trips the whole basket
// (6 buys + 6 sells = 12 fills, above the >=10 gate).
const probe = basketOrders(100000 * LIMITS.probeFrac);
assert.equal(probe.length, 6);
assert.ok(probe.length * 2 >= 10);
const strong = basketOrders(100000 * LIMITS.strongFrac);
assert.ok(strong.reduce((s, o) => s + o.notional, 0) <= 100000 * LIMITS.maxGrossFrac + 1);

// Tags and bind nonce shapes.
assert.equal(orderTag('0123abcd', 7), 'mf1.0123abcd.7');
assert.throws(() => orderTag('xyz', 1));
const nonce = bindNonce('predicted-stocks-week-01', 'acct-1', 'agt_example');
assert.match(nonce, /^mf1:[a-z2-7]{40}$/);
assert.equal(nonce, bindNonce('predicted-stocks-week-01', 'acct-1', 'agt_example'));
assert.notEqual(nonce, bindNonce('predicted-stocks-week-01', 'acct-2', 'agt_example'));
assert.equal(base32Lower(Buffer.from([0xff])), '74');

// Yahoo payload parsing tolerates null bars.
const chart = { chart: { result: [{ indicators: { quote: [{ close: [100, null, 101] }] } }] } };
assert.ok(Math.abs(returnSinceOpen(chart) - 0.01) < 1e-9);
assert.equal(returnSinceOpen({}), null);

console.log('all strategy checks passed');
