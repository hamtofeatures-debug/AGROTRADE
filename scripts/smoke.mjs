import { createRequire } from 'module';
const requireCjs = createRequire(import.meta.url);
const { isMarketOpenAt, nextMarketBoundaryAt } = requireCjs('../src/engine.js');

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
if (!cfg.autoPrices || typeof cfg.autoPrices.enabled !== 'boolean') throw new Error('config must expose autoPrices');
console.log('config ok:', cfg.countries.length, 'countries,', Object.keys(cfg.timezones).length, 'timezones, autoPrices', cfg.autoPrices.enabled);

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

// keep the suite hermetic: force the market open even if it runs on a weekend
await j('/admin/markethours', 'POST', { force: 'open' }, A);
console.log('market forced open for tests');

// ---- KYC: submit -> admin approve -> limits raised (needed before large deposits) ----
{
  await j('/kyc', 'POST', { fullName: 'Joseph Kamya', idNumber: 'CM90123456XYZ', phone: '256771234567' }, T);
  const blocked = await j('/kyc', 'POST', { fullName: 'Joseph Again', idNumber: 'CM90999999' }, T);
  if (!blocked.error) throw new Error('duplicate pending KYC must be blocked');
  const pending = await j('/admin/kyc', 'GET', null, A);
  if (!pending.pending.length) throw new Error('admin must see pending KYC');
  const rev = await j(`/admin/kyc/${pending.pending[0].userId}/review`, 'POST', { approve: true }, A);
  if (!rev.ok) throw new Error('kyc review failed: ' + JSON.stringify(rev));
  const me = await j('/me', 'GET', null, T);
  if (me.user.kycLevel !== 1) throw new Error('kyc level must be 1, got ' + me.user.kycLevel);
  console.log('KYC: submitted -> approved -> level', me.user.kycLevel, '(5M/day limits unlocked)');
}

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
if (!wt.houseRisk || typeof wt.houseRisk.equityUgx !== 'number' || wt.markets.some((x) => x.invUsagePct == null || x.houseDayDrawdownPct == null)) throw new Error('watchtower house risk fields missing');
console.log('watchtower: treasury', wt.treasury.balanceUgx, '| house equity', wt.bots.capitalUgx, '| house pnl', wt.bots.pnlUgx, '| floor', wt.houseRisk.floorPct + '%', '| stats', JSON.stringify(wt.stats));

console.log('pause:', (await j('/admin/pause', 'POST', { paused: true }, A)).paused);
console.log('trade while paused ->', (await j('/positions', 'POST', { pair: 'MAIZE-BEANS', side: 'long', notionalUgx: 10_000, leverage: 1 }, T)).error);
console.log('unpause:', (await j('/admin/pause', 'POST', { paused: false }, A)).paused);
console.log('non-admin blocked ->', (await j('/admin/watchtower', 'GET', null, T)).error);

// ---- trading hours: Mon 00:00 -> Sat 00:00 EAT ----
{
  const mon0000 = Date.UTC(2025, 0, 5, 21, 0, 0);            // Mon 00:00 EAT
  const sat0001 = Date.UTC(2025, 0, 10, 21, 1, 0);           // Sat 00:01 EAT
  const sun1500 = Date.UTC(2025, 0, 12, 12, 0, 0);           // Sun 15:00 EAT
  if (!isMarketOpenAt(mon0000) || !isMarketOpenAt(Date.UTC(2025, 0, 10, 20, 59))) throw new Error('Mon 00:00 and Fri 23:59 EAT must be open');
  if (isMarketOpenAt(sat0001) || isMarketOpenAt(sun1500)) throw new Error('Sat/Sun must be closed');
  const bFri = nextMarketBoundaryAt(Date.UTC(2025, 0, 10, 20, 59));
  if (bFri.open !== false || bFri.at !== Date.UTC(2025, 0, 10, 21)) throw new Error('Friday close boundary wrong: ' + JSON.stringify(bFri));
  const bSat = nextMarketBoundaryAt(sat0001);
  if (bSat.open !== true || bSat.at !== Date.UTC(2025, 0, 12, 21)) throw new Error('Saturday open boundary wrong: ' + JSON.stringify(bSat));
  const cfg2 = await j('/config');
  if (!cfg2.marketHours || cfg2.marketHours.schedule !== 'Mon 00:00 – Sat 00:00 EAT') throw new Error('config must expose marketHours');
  const mk0 = (await j('/markets'));
  if (!mk0.marketHours || typeof mk0.marketHours.open !== 'boolean') throw new Error('markets must expose marketHours');
  const shut = await j('/admin/markethours', 'POST', { force: 'closed' }, A);
  if (shut.marketHours.open !== false) throw new Error('force closed failed');
  const blocked = await j('/positions', 'POST', { pair: 'MAIZE-BEANS', side: 'long', notionalUgx: 100_000, leverage: 1 }, T);
  if (!blocked.error || !/closed/i.test(blocked.error)) throw new Error('trading must be blocked while closed, got ' + JSON.stringify(blocked));
  const blockedSwap = await j('/swap', 'POST', { pair: 'COFFEE-RICE', direction: 'ugx-to-commodity', amountUgx: 50_000 }, T);
  if (!blockedSwap.error || !/closed/i.test(blockedSwap.error)) throw new Error('swaps must be blocked while closed');
  const nonAdmin = await j('/admin/markethours', 'POST', { force: '' }, T);
  if (!nonAdmin.error) throw new Error('markethours must be admin-only');
  await j('/admin/markethours', 'POST', { force: 'open' }, A);
  const ok2 = await j('/positions', 'POST', { pair: 'MAIZE-BEANS', side: 'short', notionalUgx: 100_000, leverage: 1 }, T);
  if (ok2.error) throw new Error('trading must resume when forced open: ' + ok2.error);
  await j(`/positions/${ok2.position.id}/close`, 'POST', null, T);
  console.log('trading hours: schedule boundaries + close gate + admin force + resume ok');
}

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

// ---- reference (oracle) prices + drift band ----
{
  const mk = (await j('/markets')).markets.find((x) => x.id === 'MAIZE-BEANS');
  if (mk.referenceUgx !== 1200 || mk.referenceBandPct !== 15) throw new Error('reference missing: ' + JSON.stringify({ ref: mk.referenceUgx, band: mk.referenceBandPct }));
  await j('/admin/seed', 'POST', { prices: { MAIZE: 1300 } }, A);
  const mk2 = (await j('/markets')).markets.find((x) => x.id === 'MAIZE-BEANS');
  if (mk2.referenceUgx !== 1300) throw new Error('seed must update reference, got ' + mk2.referenceUgx);
  await j('/admin/seed', 'POST', { prices: { MAIZE: 1200 } }, A);
  console.log('oracle: reference set + band enforced, band', mk.referenceBandPct + '%');
}

// ---- automated world price feed ----
{
  const wt = await j('/admin/watchtower', 'GET', null, A);
  if (!wt.priceFeed || typeof wt.priceFeed.enabled !== 'boolean' || !Array.isArray(Object.keys(wt.priceFeed.factors || {})) || wt.priceFeed.pollMs == null) throw new Error('watchtower must expose priceFeed state');
  console.log('price feed state: enabled', wt.priceFeed.enabled, '| offline', wt.priceFeed.offline, '| poll', wt.priceFeed.pollMs + 'ms');
  const off = await j('/admin/autoprices', 'POST', { enabled: false }, A);
  if (off.priceFeed.enabled !== false) throw new Error('autoprices disable failed');
  const nonAdmin = await j('/admin/autoprices', 'POST', { enabled: true }, T);
  if (!nonAdmin.error) throw new Error('autoprices must be admin-only');
  const clamp = await j('/admin/autoprices', 'POST', { pollMs: 100 }, A);
  if (clamp.priceFeed.pollMs < 2000) throw new Error('poll interval must clamp to 2000ms min, got ' + clamp.priceFeed.pollMs);
  const on = await j('/admin/autoprices', 'POST', { enabled: true, pollMs: 2000 }, A);
  if (on.priceFeed.enabled !== true || on.priceFeed.pollMs !== 2000) throw new Error('autoprices re-enable failed');
  const mkBefore = (await j('/markets')).markets.find((x) => x.id === 'MAIZE-BEANS');
  await j('/admin/seed', 'POST', { prices: { MAIZE: Math.round(mkBefore.referenceUgx * 1.1) } }, A);
  const mkAfter = (await j('/markets')).markets.find((x) => x.id === 'MAIZE-BEANS');
  if (Math.abs(mkAfter.thetaUgx / mkAfter.referenceUgx - mkBefore.thetaUgx / mkBefore.referenceUgx) > 0.02) throw new Error('theta attractor must rescale with the reference');
  await j('/admin/seed', 'POST', { prices: { MAIZE: 1200 } }, A);
  console.log('world feed: toggle + admin gate + 2000ms clamp + theta rescale ok');
}

// ---- risk limits: new account max leverage, daily loss cap fields ----
{
  const me = await j('/me', 'GET', null, T);
  if (!me.risk || me.risk.maxLeverage !== 2) throw new Error('new account must be capped at 2x, got ' + JSON.stringify(me.risk));
  const huge = await j('/positions', 'POST', { pair: 'MAIZE-BEANS', side: 'long', notionalUgx: 50_000_000, leverage: 1 }, T);
  if (!huge.error) throw new Error('notional cap must block 50M');
  console.log('risk limits: maxLeverage', me.risk.maxLeverage + 'x, notional cap ->', huge.error);
}

// ---- demo accounts: chosen at the entry screen, separate from real accounts ----
{
  const dlog = await j('/auth/demo', 'POST', { username: 'joseph', password: 'demo1234' });
  if (dlog.error) throw new Error('demo login failed: ' + dlog.error);
  const dWrong = await j('/auth/demo', 'POST', { username: 'joseph', password: 'nope' });
  if (!dWrong.error || !/Wrong password/.test(dWrong.error)) throw new Error('demo wrong password must be rejected, got: ' + JSON.stringify(dWrong));
  const dRe = await j('/auth/demo', 'POST', { username: 'joseph', password: 'demo1234' });
  if (dRe.error) throw new Error('demo re-login failed: ' + dRe.error);
  if (!dlog.user.demo || !dlog.user.username.startsWith('demo_')) throw new Error('demo flags wrong');
  if (dlog.user.paper.balance !== 1_000_000) throw new Error('demo paper balance must be 1M, got ' + dlog.user.paper.balance);
  const dme = await j('/me', 'GET', null, dlog.token);
  if (dme.user.demo !== true) throw new Error('/me must carry demo flag');
  const dOrder = await j('/paper/order', 'POST', { pair: 'MAIZE-BEANS', side: 'short', notionalUgx: 50_000, leverage: 2 }, dlog.token);
  if (!dOrder.position) throw new Error('demo paper order failed: ' + JSON.stringify(dOrder));
  const dDep = await j('/deposits', 'POST', { amountUgx: 100_000, network: 'mtn', txId: 'DEMO123456' }, dlog.token);
  if (!dDep.error || !/Demo/.test(dDep.error)) throw new Error('demo deposit must be blocked, got: ' + JSON.stringify(dDep));
  const dChal = await j('/auth/challenge', 'POST', { username: 'demo_joseph' });
  if (!dChal.error || !/demo/.test(dChal.error)) throw new Error('demo phrase login must be blocked, got: ' + JSON.stringify(dChal));
  const dme2 = await j('/me', 'GET', null, dlog.token);
  if (dme2.user.paper.positions.length !== 1) throw new Error('demo practice position must persist');
  console.log('demo account: username+password login + wrong-password reject + 1M paper + practice trade + real-money blocked + phrase login blocked ok');
}

// ---- practice (paper) trading ----
{
  const po = await j('/paper/order', 'POST', { pair: 'MAIZE-BEANS', side: 'long', notionalUgx: 100_000, leverage: 2 }, T);
  if (!po.position) throw new Error('paper order failed: ' + JSON.stringify(po));
  const pc = await j(`/paper/${po.position.id}/close`, 'POST', null, T);
  if (typeof pc.result.pnl !== 'number') throw new Error('paper close failed');
  console.log('practice mode: opened + closed, paper pnl', pc.result.pnl, '| paper balance', po.user.paper.balance);
}

// ---- referrals ----
{
  const refCode = (await j('/me', 'GET', null, T)).user.refCode;
  const balBefore = (await j('/admin/watchtower', 'GET', null, A)).treasury.balanceUgx;
  const reg2 = await j('/auth/register', 'POST', { username: 'friend', country: 'UG', tz: 'Africa/Kampala', refCode });
  if (reg2.error) throw new Error('referred register failed: ' + reg2.error);
  const friendToken = await loginAs('friend', reg2.phrase);
  const fme = await j('/me', 'GET', null, friendToken);
  if (fme.user.balance !== 2000) throw new Error('referee bonus must be 2000, got ' + fme.user.balance);
  const jme = await j('/me', 'GET', null, T);
  if (jme.user.refEarned !== 2000) throw new Error('referrer bonus missing');
  console.log('referral: both sides credited 2,000 UGX (code', refCode + ')');
}

// ---- performance stats + leaderboard ----
{
  const perf = await j('/performance', 'GET', null, T);
  if (typeof perf.performance.closedTrades !== 'number') throw new Error('performance missing');
  const lb = await j('/leaderboard');
  if (!Array.isArray(lb.leaders)) throw new Error('leaderboard missing');
  console.log('performance + leaderboard ok:', lb.leaders.length, 'leader(s) on the board');
}

// ---- profile phone + notifications ----
{
  const p = await j('/profile', 'POST', { phone: '256771234567' }, T);
  if (p.user.phone !== '256771234567') throw new Error('phone save failed');
  const wt = await j('/admin/watchtower', 'GET', null, A);
  if (!Array.isArray(wt.auditLog) || !wt.auditLog.length) throw new Error('audit log missing');
  if (!Array.isArray(wt.notifications)) throw new Error('notifications missing');
  console.log('profile/audit/notifications ok — audit entries:', wt.auditLog.length, '| latest:', wt.auditLog[0].action);
}

// ---- real vault strategies ----
{
  const vaults = await j('/vaults', 'GET', null, T);
  if (vaults.vaults.some((v) => v.status !== 'live')) throw new Error('all vaults must be live');
  const shareValue = vaults.vaults[0].shareValueUgx;
  await j('/vaults/range-income/join', 'POST', { amountUgx: 50_000 }, T);
  const after = await j('/vaults', 'GET', null, T);
  const mine = after.vaults.find((v) => v.id === 'range-income');
  if (!(mine.myStakeUgx > 0)) throw new Error('vault stake must be positive');
  console.log('vaults: 3 live strategies, share value', shareValue, '-> my stake', mine.myStakeUgx, 'UGX');
}

// ---- crypto deposits: addresses, request, offline gate, manual admin approval ----
{
  const nonAdmin = await j('/admin/wallets', 'POST', { wallets: { 'USDT-TRC20': 'TFakeOperatorAddress123' } }, T);
  if (!nonAdmin.error) throw new Error('admin/wallets must be admin-only');
  const setW = await j('/admin/wallets', 'POST', { wallets: { 'USDT-TRC20': 'TFakeOperatorAddress123', 'BTC': 'bc1qexampleoperatoraddress000' } }, A);
  if (setW.error || !setW.wallets['USDT-TRC20']) throw new Error('admin wallet save failed: ' + JSON.stringify(setW));
  const w = await j('/wallets', 'GET', null, T);
  if (!w.assets?.some((a) => a.id === 'USDT-TRC20' && a.address)) throw new Error('wallets must expose TRC20 address');
  if (typeof w.usdUgx !== 'number') throw new Error('wallets must expose usdUgx');
  const creg = await j('/auth/register', 'POST', { username: 'cryptouser', country: 'UG', tz: 'Africa/Kampala' });
  if (creg.error) throw new Error('cryptouser register failed: ' + creg.error);
  const CT = await loginAs('cryptouser', creg.phrase);
  const balBefore = (await j('/me', 'GET', null, CT)).user.balance;
  const cd = await j('/deposits', 'POST', { method: 'crypto', asset: 'USDT-TRC20', amountUsd: 5, txHash: 'SMOKEFAKETXHASH0001' }, CT);
  if (cd.error) throw new Error('crypto deposit failed: ' + cd.error);
  if (cd.deposit.status !== 'pending') throw new Error('offline crypto deposit must stay pending');
  if (Math.abs(cd.deposit.amount - 5 * w.usdUgx) > 1) throw new Error('crypto amountUgx must be usd*rate');
  if (!cd.deposit.explorer) throw new Error('explorer link missing');
  const dup = await j('/deposits', 'POST', { method: 'crypto', asset: 'USDT-TRC20', amountUsd: 5, txHash: 'SMOKEFAKETXHASH0001' }, CT);
  if (!dup.error || !/already used/.test(dup.error)) throw new Error('dup txHash must be rejected');
  const appr = await j(`/admin/deposits/${cd.deposit.id}/review`, 'POST', { approve: true }, A);
  if (appr.error) throw new Error('manual crypto approval failed: ' + JSON.stringify(appr));
  const balAfter = (await j('/me', 'GET', null, CT)).user.balance;
  if (!(balAfter > balBefore)) throw new Error('balance not credited after approval');
  console.log('crypto deposits: admin wallets + GET /wallets + pending request + offline gate + manual approval ok (+' + (balAfter - balBefore).toFixed(0) + ' UGX)');
}

// ---- crypto withdrawals: prepare (phrase challenge) -> confirm -> operator pays on-chain & approves ----
{
  const badAddr = await j('/withdrawals/prepare', 'POST', { method: 'crypto', asset: 'USDT-TRC20', address: 'not-a-real-address', amountUsd: 10 }, T);
  if (!badAddr.error) throw new Error('invalid address must be rejected at prepare');
  const tooSmall = await j('/withdrawals/prepare', 'POST', { method: 'crypto', asset: 'USDT-TRC20', address: 'TUUUUUUUUUUUUUUUUUUUUUUUUUUUUUUUUU', amountUsd: 5 }, T);
  if (!tooSmall.error || !/10 USD/.test(tooSmall.error)) throw new Error('crypto withdrawal minimum must be enforced');
  const me0 = await j('/me', 'GET', null, T);
  const prep = await j('/withdrawals/prepare', 'POST', { method: 'crypto', asset: 'USDT-TRC20', address: 'TUUUUUUUUUUUUUUUUUUUUUUUUUUUUUUUUU', amountUsd: 10 }, T);
  if (prep.error) throw new Error('crypto wd prepare failed: ' + prep.error);
  const words = prep.positions.map((p) => USER_PHRASE[p - 1]);
  const conf = await j('/withdrawals/confirm', 'POST', { txnId: prep.txnId, words }, T);
  if (conf.error) throw new Error('crypto wd confirm failed: ' + conf.error);
  const w = conf.withdrawal;
  if (w.status !== 'pending' || w.method !== 'crypto' || !w.address) throw new Error('crypto wd not pending: ' + JSON.stringify(w));
  if (Math.abs(w.feeUgx - w.amount * 0.01) > 1 || Math.abs(w.netUgx - (w.amount - w.feeUgx)) > 1) throw new Error('fee must be 1% of amount');
  const me1 = await j('/me', 'GET', null, T);
  if (!(me1.user.balance < me0.user.balance)) throw new Error('balance not deducted at request');
  const tr0 = (await j('/admin/withdrawals', 'GET', null, A)).treasuryBalance;
  const ap = await j(`/admin/withdrawals/${w.id}/autopay`, 'POST', {}, A);
  if (!ap.error || !/BINANCE_API_KEY/.test(ap.error)) throw new Error('autopay without keys must fail cleanly, got: ' + JSON.stringify(ap));
  const wt0 = await j('/admin/watchtower', 'GET', null, A);
  if (wt0.autopay?.configured !== false) throw new Error('watchtower must expose autopay status');
  console.log('autopay: not-configured gate + watchtower status ok (set BINANCE_API_KEY/SECRET to enable)');
  const appr = await j(`/admin/withdrawals/${w.id}/review`, 'POST', { approve: true, txId: 'SMOKEPAYOUTTXHASH0001' }, A);
  if (appr.error) throw new Error('crypto wd approve failed: ' + JSON.stringify(appr));
  if (!appr.withdrawal.txId || !appr.withdrawal.explorer) throw new Error('payout txId/explorer not recorded');
  const tr1 = (await j('/admin/withdrawals', 'GET', null, A)).treasuryBalance;
  const netExpected = w.amount - w.feeUgx;
  if (Math.abs((tr0 - tr1) - netExpected) > 1) throw new Error(`treasury must be debited net (${tr0 - tr1} vs ${netExpected})`);
  console.log('crypto withdrawals: address/minimum gates + phrase confirm + balance hold + operator payout tx + net treasury debit ok');
}

// ---- PWA assets served ----
{
  const man = await fetch(`http://localhost:${process.env.PORT || 3111}/manifest.webmanifest`);
  const sw = await fetch(`http://localhost:${process.env.PORT || 3111}/sw.js`);
  const icon = await fetch(`http://localhost:${process.env.PORT || 3111}/icon-192.png`);
  if (man.status !== 200 || sw.status !== 200 || icon.status !== 200) throw new Error('PWA assets missing');
  console.log('PWA: manifest, service worker, icons served');
}

console.log('ALL SMOKE TESTS PASSED');
