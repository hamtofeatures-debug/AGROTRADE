const B = `http://localhost:${process.env.PORT || 3111}/api`;
const ADMIN_PHRASE = process.env.AGRO_ADMIN_PHRASE.trim().split(/\s+/).slice(0, 12);

const j = async (path, method = 'GET', body, token) => {
  const res = await fetch(B + path, { method, headers: { 'Content-Type': 'application/json', ...(token ? { Authorization: `Bearer ${token}` } : {}) }, body: body ? JSON.stringify(body) : undefined });
  const json = await res.json();
  if (!res.ok) return { error: json.error, status: res.status, ...json };
  return json;
};

async function loginAs(username, phrase) {
  const ch = await j('/auth/challenge', 'POST', { username });
  if (!ch.challengeId) throw new Error('challenge failed: ' + JSON.stringify(ch));
  const words = ch.positions.map((p) => phrase[p - 1]);
  const r = await j('/auth/login', 'POST', { username, challengeId: ch.challengeId, words });
  if (r.error) throw new Error('login failed: ' + r.error);
  return r.token;
}

// --- config: countries and currencies ---
const cfg = await j('/config');
if (!cfg.countries?.some((c) => c.code === 'UG' && c.currency === 'UGX')) throw new Error('config must list Uganda/UGX');
if (!cfg.countries?.some((c) => c.code === 'KE' && c.currency === 'KES')) throw new Error('config must list Kenya/KES');
console.log('config ok:', cfg.countries.length, 'countries,', Object.keys(cfg.timezones).length, 'timezones');

// --- registration: country + location verification ---
const reg = await j('/auth/register', 'POST', { username: 'joseph', country: 'UG', tz: 'Africa/Kampala' });
if (reg.error) throw new Error('register: ' + reg.error);
if (!Array.isArray(reg.phrase) || reg.phrase.length !== 12) throw new Error('phrase must have 12 words');
if (reg.currency !== 'UGX' || reg.locStatus !== 'verified') throw new Error('UG registration should be UGX + verified, got ' + reg.currency + '/' + reg.locStatus);
const USER_PHRASE = reg.phrase;
console.log('registered; phrase issued once:', reg.phrase.join(' '), '... currency:', reg.currency, 'loc:', reg.locStatus, 'via', reg.locSource);

// location mismatch is blocked until overridden
{
  const mis = await j('/auth/register', 'POST', { username: 'mismatchuser', country: 'UG', tz: 'America/New_York' });
  if (!mis.detectedCode || mis.detectedCode !== 'US') throw new Error('mismatch should return detected country, got ' + JSON.stringify(mis));
  const ov = await j('/auth/register', 'POST', { username: 'mismatchuser', country: 'UG', tz: 'America/New_York', override: true });
  if (ov.error || ov.locStatus !== 'overridden') throw new Error('override registration failed: ' + JSON.stringify(ov));
  console.log('location mismatch blocked, then override allowed:', ov.currency, ov.locStatus);
  const gps = await j('/auth/register', 'POST', { username: 'gpsuser', country: 'KE', lat: -1.29, lon: 36.82, tz: 'Africa/Nairobi' });
  if (gps.error || gps.currency !== 'KES' || gps.locStatus !== 'verified') throw new Error('GPS-verified KES registration failed: ' + JSON.stringify(gps));
  console.log('GPS verification ok:', gps.currency, gps.locStatus, 'via', gps.locSource);
}

// /me carries currency
{
  const t0 = await loginAs('joseph', USER_PHRASE);
  const me = await j('/me', 'GET', null, t0);
  if (me.user.currency !== 'UGX' || me.user.country !== 'UG') throw new Error('me must carry country/currency');
}
console.log('me carries country/currency ok');

// wrong words must fail
{
  const ch = await j('/auth/challenge', 'POST', { username: 'joseph' });
  const bad = await j('/auth/login', 'POST', { username: 'joseph', challengeId: ch.challengeId, words: ch.positions.map(() => 'wrong') });
  if (!bad.error) throw new Error('wrong words must not log in');
  console.log('wrong words rejected:', bad.error);
}

// correct sampled words log in
let T = await loginAs('joseph', USER_PHRASE);
console.log('phrase login ok');
const A = await loginAs('admin', ADMIN_PHRASE);
console.log('admin phrase login ok');

let m = await j('/markets');
console.log('markets:', m.markets.map((x) => `${x.id}=${x.priceUgx} theta=${x.thetaUgx}`).join(', '));

// deposit flow
await j('/deposits', 'POST', { amountUgx: 5_000_000, network: 'mtn', txId: 'CP7G1X9K2Q' }, T);
const dlist = await j('/admin/deposits', 'GET', null, A);
const dep = dlist.deposits.find((d) => d.status === 'pending');
await j(`/admin/deposits/${dep.id}/review`, 'POST', { approve: true }, A);
console.log('deposit approved, balance =', (await j('/me', 'GET', null, T)).user.balance);

// trading vs house
const px = m.markets.find((x) => x.id === 'MAIZE-BEANS').priceUgx;
const pos = await j('/positions', 'POST', { pair: 'MAIZE-BEANS', side: 'long', notionalUgx: 2_000_000, leverage: 2, stopLoss: px * 0.9, takeProfit: px * 1.2 }, T);
console.log('market order vs house:', pos.position.side, 'qty', pos.position.qtyBase, '@', pos.position.entryUgx, 'UGX');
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

// --- withdrawal requires phrase words ---
const wdPrep = await j('/withdrawals/prepare', 'POST', { amountUgx: 100_000, phone: '256771234567' }, T);
if (wdPrep.error) throw new Error('withdraw prepare: ' + wdPrep.error);
console.log('withdrawal challenge issued for words', wdPrep.positions.join(', '));
const wdBad = await j('/withdrawals/confirm', 'POST', { txnId: wdPrep.txnId, words: wdPrep.positions.map(() => 'nope') }, T);
if (!wdBad.error) throw new Error('withdrawal with wrong words must fail');
console.log('wrong-words withdrawal rejected:', wdBad.error);
const wdPrep2 = await j('/withdrawals/prepare', 'POST', { amountUgx: 100_000, phone: '256771234567' }, T);
const wdOk = await j('/withdrawals/confirm', 'POST', { txnId: wdPrep2.txnId, words: wdPrep2.positions.map((p) => USER_PHRASE[p - 1]) }, T);
if (wdOk.error) throw new Error('withdraw confirm: ' + wdOk.error);
console.log('withdrawal confirmed with phrase, status:', wdOk.withdrawal.status);

const wlist = await j('/admin/withdrawals', 'GET', null, A);
const wdP = wlist.withdrawals.find((w) => w.status === 'pending');
await j(`/admin/withdrawals/${wdP.id}/review`, 'POST', { approve: true }, A);
console.log('operator paid & approved:', (await j('/me', 'GET', null, T)).user.txs.find((t) => t.type === 'withdraw')?.note);

const wt = await j('/admin/watchtower', 'GET', null, A);
console.log('watchtower: treasury', wt.treasury.balanceUgx, '| house equity', wt.bots.capitalUgx, '| house pnl', wt.bots.pnlUgx, '| stats', JSON.stringify(wt.stats));

console.log('pause:', (await j('/admin/pause', 'POST', { paused: true }, A)).paused);
console.log('trade while paused ->', (await j('/positions', 'POST', { pair: 'MAIZE-BEANS', side: 'long', notionalUgx: 10_000, leverage: 1 }, T)).error);
console.log('unpause:', (await j('/admin/pause', 'POST', { paused: false }, A)).paused);
console.log('non-admin blocked ->', (await j('/admin/watchtower', 'GET', null, T)).error);

// demand & supply rules
const before = (await j('/markets')).markets.find((x) => x.id === 'MAIZE-BEANS');
for (let i = 0; i < 5; i++) await j('/positions', 'POST', { pair: 'MAIZE-BEANS', side: 'long', notionalUgx: 200_000, leverage: 1 }, T);
const after = (await j('/markets')).markets.find((x) => x.id === 'MAIZE-BEANS');
console.log(`demand rule: mid ${before.priceUgx} -> ${after.priceUgx} (theta ${before.thetaUgx} -> ${after.thetaUgx})`);
if (!(after.thetaUgx > before.thetaUgx)) throw new Error('buying must raise theta');
for (let i = 0; i < 6; i++) await j('/positions', 'POST', { pair: 'MAIZE-BEANS', side: 'short', notionalUgx: 200_000, leverage: 1 }, T);
const afterSell = (await j('/markets')).markets.find((x) => x.id === 'MAIZE-BEANS');
console.log(`supply rule: mid ${after.priceUgx} -> ${afterSell.priceUgx} (theta ${after.thetaUgx} -> ${afterSell.thetaUgx})`);
if (!(afterSell.thetaUgx < after.thetaUgx)) throw new Error('selling must lower theta');

await new Promise((r) => setTimeout(r, 6500));
m = await j('/markets');
console.log('after ticks:', m.markets.map((x) => `${x.id}=${x.priceUgx} candles:${x.candles.length}`).join(', '));
const me = await j('/me', 'GET', null, T);
console.log('user: balance', me.user.balance, '| positions', me.user.positions.length, '| pending', me.user.pendingOrders.length, '| alerts', me.alerts.map((a) => a.status).join(','));
const trade = me.user.positions.find((p) => p.tag === 'trade');
const close = await j(`/positions/${trade.id}/close`, 'POST', null, T);
console.log('closed trade vs house, pnl', close.result.pnl, 'equity', close.result.equity);

// relogin with a fresh challenge to prove repeatability
T = await loginAs('joseph', USER_PHRASE);
console.log('re-login with fresh sample ok');
console.log('ALL SMOKE TESTS PASSED');
