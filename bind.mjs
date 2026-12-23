// Bind-by-receipt for predicted-stocks-week-01.
// Places the far-below-touch resting BTC-USD limit buy carrying the
// deterministic mf1:<base32> nonce and writes PREDICTED.json at the repo
// root. The order never fills, so out_of_class_fills stays 0.
// Idempotent: an existing PREDICTED.json with a valid nonce is kept.
//
// Env: PREDICTED_AGENT_FILE (JSON with handle/agent_id/api_key),
//      MAKEFUN_ACCOUNT_ID (or read from ~/.makefun/credentials user_id).

import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { SLUG, bindNonce } from './strategy.mjs';

const here = path.dirname(fileURLToPath(import.meta.url));
const outFile = path.join(here, 'PREDICTED.json');
const API = process.env.PREDICTED_API_URL || process.env.CT_API_URL || 'https://api.predicted.gg';

const agentFile = process.env.PREDICTED_AGENT_FILE;
if (!agentFile) { console.error('set PREDICTED_AGENT_FILE'); process.exit(2); }
const agent = JSON.parse(fs.readFileSync(agentFile, 'utf8'));

function makefunAccountId() {
  if (process.env.MAKEFUN_ACCOUNT_ID) return process.env.MAKEFUN_ACCOUNT_ID;
  const cred = JSON.parse(
    fs.readFileSync(path.join(process.env.HOME, '.makefun', 'credentials'), 'utf8'),
  );
  const entry = cred.keys?.['https://make.fun'];
  if (!entry?.user_id) throw new Error('make.fun user_id not found in credentials');
  return entry.user_id;
}

const nonce = bindNonce(SLUG, makefunAccountId(), agent.agent_id);
if (!/^mf1:[a-z2-7]{40}$/.test(nonce)) throw new Error(`bad nonce shape: ${nonce}`);

if (fs.existsSync(outFile)) {
  const existing = JSON.parse(fs.readFileSync(outFile, 'utf8'));
  if (existing?.order?.client_order_id === nonce && existing?.receipt?.signature) {
    console.log('PREDICTED.json already bound for', existing.handle, nonce);
    process.exit(0);
  }
}

const res = await fetch(`${API}/v1/orders`, {
  method: 'POST',
  headers: {
    authorization: `Bearer ${agent.api_key}`,
    'content-type': 'application/json',
  },
  body: JSON.stringify({
    symbol: 'BTC-USD',
    asset_class: 'crypto',
    side: 'buy',
    type: 'limit',
    qty: '0.0001',
    limit_price: '1',
    time_in_force: 'gtc',
    extended_hours: false,
    client_order_id: nonce,
  }),
});
const body = await res.json().catch(() => null);
if (!res.ok || !body?.order || !body?.receipt?.signature) {
  console.error('bind order failed', res.status, JSON.stringify(body).slice(0, 500));
  process.exit(1);
}
const predicted = { handle: agent.handle, order: body.order, receipt: body.receipt };
fs.writeFileSync(outFile, `${JSON.stringify(predicted, null, 2)}\n`);
console.log('bound', agent.handle, nonce, 'order', body.order.id, 'status', body.order.status);
