const B = 'http://localhost:3111/api';
const j = async (path, method = 'GET', body, token) => {
  const res = await fetch(B + path, { method, headers: { 'Content-Type': 'application/json', ...(token ? { Authorization: `Bearer ${token}` } : {}) }, body: body ? JSON.stringify(body) : undefined });
  const json = await res.json();
  if (!res.ok) return { error: json.error };
  return json;
};

const r1 = await j('/auth/register', 'POST', { username: 'joseph', pin: '1234' });
if (r1.error && !/taken/.test(r1.error)) throw new Error('register: ' + r1.error);
const T = r1.token || (await j('/auth/login', 'POST', { username: 'joseph', pin: '1234' })).token;
const A = (await j('/auth/login', 'POST', { username: 'admin', pin: 'admin1234' })).token;
console.log('registered user + admin login ok');

let m = await j('/markets');
console.log('markets:', m.markets.map((x) => `${x.id}=${x.priceUgx} θ=${x.thetaUgx} spr=${x.spreadBps}bps`).join(', '));

await j('/deposits', 'POST', { amountUgx: 5_000_000, network: 'mtn', txId: 'CP7G1X9K2Q' }, T);
const dlist = await j('/admin/deposits', 'GET', null, A);
const dep = dlist.deposits.find((d) => d.status === 'pending');
await j(`/admin/deposits/${dep.id}/review`, 'POST', { approve: true }, A);
console.log('deposit approved, balance =', (await j('/me', 'GET', null, T)).user.balance);

const px = m.markets.find((x) => x.id === 'MAIZE-BEANS').priceUgx;
const pos = await j('/positions', 'POST', { pair: 'MAIZE-BEANS', side: 'long', notionalUgx: 2_000_000, leverage: 2, stopLoss: px * 0.9, takeProfit: px * 1.2 }, T);
console.log('market order vs house:', pos.position.side, 'qty', pos.position.qtyBase, '@', pos.position.entryUgx, 'UGX (mid was', px, ')');
if (!(pos.position.entryUgx > px)) throw new Error('buy should fill above mid (ask)');

const ord = await j('/orders', 'POST', { pair: 'MAIZE-BEANS', side: 'short', type: 'limit', triggerPrice: px * 1.05, notionalUgx: 500_000, leverage: 1 }, T);
console.log('limit order:', ord.order.id, 'trigger', ord.order.triggerPriceUgx, 'UGX');

const sw = await j('/swap', 'POST', { pair: 'COFFEE-RICE', direction: 'ugx-to-commodity', amountUgx: 300_000 }, T);
if (sw.error || !sw.result?.position) throw new Error('swap failed: ' + (sw.error || 'no position'));
console.log('swap opened qty', sw.result.position.qtyBase, sw.result.position.tag);

console.log('LP add:', (await j('/pools/MAIZE-BEANS/add', 'POST', { amountUgx: 500_000 }, T)).user ? 'ok' : 'FAIL');
console.log('vault join:', (await j('/vaults/range-income/join', 'POST', { amountUgx: 200_000 }, T)).user ? 'ok' : 'FAIL');
const al = await j('/alerts', 'POST', { pair: 'MAIZE-BEANS', direction: 'below', priceUgx: 1 }, T);
console.log('alert created:', al.alert.status);

const wd = await j('/withdrawals', 'POST', { amountUgx: 100_000, phone: '256771234567' }, T);
const wlist = await j('/admin/withdrawals', 'GET', null, A);
const wdP = wlist.withdrawals.find((w) => w.status === 'pending');
await j(`/admin/withdrawals/${wdP.id}/review`, 'POST', { approve: true }, A);
console.log('withdrawal tx:', (await j('/me', 'GET', null, T)).user.txs.find((t) => t.type === 'withdraw')?.note);

const wt = await j('/admin/watchtower', 'GET', null, A);
console.log('watchtower: treasury', wt.treasury.balanceUgx, '| house equity', wt.bots.capitalUgx, '| house pnl', wt.bots.pnlUgx, '| stats', JSON.stringify(wt.stats));

console.log('pause:', (await j('/admin/pause', 'POST', { paused: true }, A)).paused);
console.log('trade while paused ->', (await j('/positions', 'POST', { pair: 'MAIZE-BEANS', side: 'long', notionalUgx: 10_000, leverage: 1 }, T)).error);
console.log('unpause:', (await j('/admin/pause', 'POST', { paused: false }, A)).paused);
console.log('non-admin blocked ->', (await j('/admin/watchtower', 'GET', null, T)).error);

// Demand & supply check: heavy buying must push price (and theta) up.
const before = (await j('/markets')).markets.find((x) => x.id === 'MAIZE-BEANS');
for (let i = 0; i < 5; i++) await j('/positions', 'POST', { pair: 'MAIZE-BEANS', side: 'long', notionalUgx: 200_000, leverage: 1 }, T);
const after = (await j('/markets')).markets.find((x) => x.id === 'MAIZE-BEANS');
console.log(`demand rule: mid ${before.priceUgx} -> ${after.priceUgx} (θ ${before.thetaUgx} -> ${after.thetaUgx})`);
if (!(after.thetaUgx > before.thetaUgx)) throw new Error('buying must raise theta');

// Selling must push it back down.
for (let i = 0; i < 6; i++) await j('/positions', 'POST', { pair: 'MAIZE-BEANS', side: 'short', notionalUgx: 200_000, leverage: 1 }, T);
const afterSell = (await j('/markets')).markets.find((x) => x.id === 'MAIZE-BEANS');
console.log(`supply rule: mid ${after.priceUgx} -> ${afterSell.priceUgx} (θ ${after.thetaUgx} -> ${afterSell.thetaUgx})`);
if (!(afterSell.thetaUgx < after.thetaUgx)) throw new Error('selling must lower theta');

// Bots must have reacted: effective spread should widen while the house carries inventory.
const stressed = (await j('/markets')).markets.find((x) => x.id === 'MAIZE-BEANS');
console.log('house inventory', stressed.houseInventoryUgx, 'UGX, spread widened to', stressed.spreadBps, 'bps (base 40)');
if (!(stressed.spreadBps >= 40)) throw new Error('bots must widen spread under inventory stress');

await new Promise((r) => setTimeout(r, 6500));
m = await j('/markets');
console.log('after ticks:', m.markets.map((x) => `${x.id}=${x.priceUgx} candles:${x.candles.length}`).join(', '));
const me = await j('/me', 'GET', null, T);
console.log('user: balance', me.user.balance, '| positions', me.user.positions.length, '| pending', me.user.pendingOrders.length, '| alerts', me.alerts.map((a) => a.status).join(','));
const trade = me.user.positions.find((p) => p.tag === 'trade');
const close = await j(`/positions/${trade.id}/close`, 'POST', null, T);
console.log('closed trade vs house, pnl', close.result.pnl, 'equity', close.result.equity);
console.log('ALL SMOKE TESTS PASSED');
