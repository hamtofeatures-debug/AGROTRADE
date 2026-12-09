/* AGROTRADE mobile-first SPA */
'use strict';

const $ = (sel) => document.querySelector(sel);
function setHtml(el, html) {
  if (!el || el.innerHTML === html) return;
  el.innerHTML = html;
}
const fmt = (n, dp = 0) => Number(n).toLocaleString('en-UG', { maximumFractionDigits: dp, minimumFractionDigits: dp });
const fmtUgx = (n) => `${fmt(n)} UGX`;
const esc = (s) => String(s ?? '').replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
const ic = (name, size = 13) => `<svg class="ic" style="width:${size}px;height:${size}px;vertical-align:-2px" aria-hidden="true"><use href="#i-${name}"/></svg>`;

const S = {
  token: localStorage.getItem('agro_token') || null,
  hideBalance: localStorage.getItem('agro_hide_balance') === '1',
  user: null,
  markets: [],
  commodities: [],
  paused: false,
  tab: 'markets',
  selectedPair: localStorage.getItem('agro_pair') || 'MAIZE-BEANS',
  chartTf: localStorage.getItem('agro_tf') || '1H',
  chartInd: localStorage.getItem('agro_ind') || '',
  tradeSide: 'long',
  orderType: 'market',
  pendingChallenge: null, // { challengeId, positions, username }
  countries: [],
  geo: null, // { latitude, longitude } from the browser, fetched in the background
  timers: [],
};

/* ---- offline cache: last-known markets/candles so graphs & trends survive being offline ---- */
function saveMarketSnapshot(r) {
  try {
    const ms = {};
    for (const [id, m] of Object.entries(r.markets || {})) {
      ms[id] = Object.assign({}, m, {
        candles: (m.candles || []).slice(-120),
        hourCandles: (m.hourCandles || []).slice(-168),
        dayCandles: (m.dayCandles || []).slice(-35),
      });
    }
    localStorage.setItem('agro_markets_cache', JSON.stringify({ savedAt: Date.now(), markets: ms, commodities: r.commodities, paused: r.paused, marketHours: r.marketHours }));
  } catch (_) { /* storage full — the older snapshot stays in place */ }
}
function loadMarketSnapshot() {
  try { return JSON.parse(localStorage.getItem('agro_markets_cache') || 'null'); } catch (_) { return null; }
}
function setOfflineBanner(on) {
  const b = $('#offline-banner');
  if (!b) return;
  const snap = loadMarketSnapshot();
  if (on && snap) {
    const when = new Date(snap.savedAt).toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' });
    setHtml(b, `${ic('wifi-off')} Offline — showing trends saved at ${when}. Everything updates when you're back online.`);
    b.classList.remove('hidden');
  } else {
    b.classList.add('hidden');
  }
}
function applyMarketSnapshot(snap, offline) {
  if (!snap || !snap.markets) return false;
  S.markets = snap.markets;
  S.commodities = snap.commodities || [];
  S.paused = !!snap.paused;
  S.marketHours = snap.marketHours || {};
  setOfflineBanner(!!offline);
  renderViewIfDynamic();
  return true;
}
window.addEventListener('online', () => { setOfflineBanner(false); refreshMarkets(); });
window.addEventListener('offline', () => { if (loadMarketSnapshot()) setOfflineBanner(true); });

function curCountry() {
  const code = S.user?.currency || 'UGX';
  return S.countries.find((c) => c.currency === code) || { code: 'UG', currency: 'UGX', symbol: 'UGX', fxUgx: 1 };
}
const cur = () => curCountry().currency;
const toUgx = (local) => Number(local || 0) * curCountry().fxUgx;
function money(n, dp) {
  const c = curCountry();
  const v = Number(n || 0) / c.fxUgx;
  const digits = dp != null ? dp : (Math.abs(v) > 0 && Math.abs(v) < 100 ? 2 : 0);
  return `${fmt(v, digits)} ${c.symbol}`;
}
function moneyNum(n, dp) {
  const c = curCountry();
  const v = Number(n || 0) / c.fxUgx;
  return fmt(v, dp != null ? dp : (Math.abs(v) > 0 && Math.abs(v) < 100 ? 2 : 0));
}
function getPosition(ms = 6000) {
  return new Promise((resolve, reject) => {
    if (!navigator.geolocation) return reject(new Error('no geolocation'));
    navigator.geolocation.getCurrentPosition(
      (pos) => resolve({ latitude: pos.coords.latitude, longitude: pos.coords.longitude }),
      (err) => reject(err),
      { timeout: ms, maximumAge: 300000 }
    );
  });
}

function primeLocation() {
  if (S._locBusy || S.geo) return;
  S._locBusy = true;
  getPosition(8000).then((pos) => { S.geo = pos; }).catch(() => {}).finally(() => { S._locBusy = false; });
}

let apiBusy = false;
async function api(path, method = 'GET', body) {
  if (method !== 'GET' && apiBusy) throw Object.assign(new Error('Please wait — finishing the previous action'), { busy: true });
  if (method !== 'GET') apiBusy = true;
  const ctrl = new AbortController();
  const tmr = setTimeout(() => ctrl.abort(), 15000);
  try {
  const res = await fetch(`/api/${path}`, {
    method,
    headers: {
      'Content-Type': 'application/json',
      ...(S.token ? { Authorization: `Bearer ${S.token}` } : {}),
    },
    body: body ? JSON.stringify(body) : undefined,
    signal: ctrl.signal,
  });
  const json = await res.json();
  if (!res.ok) throw Object.assign(new Error(json.error || 'Request failed'), { json });
  return json;
  } catch (e) {
    if (e.name === 'AbortError') throw new Error('Connection timed out — check your internet and try again');
    throw e;
  } finally { clearTimeout(tmr); if (method !== 'GET') apiBusy = false; }
}

function busyBtn(btn, on) {
  if (!btn) return;
  btn.disabled = on;
  if (on) { btn.dataset.label = btn.textContent; btn.textContent = 'Please wait…'; }
  else if (btn.dataset.label) btn.textContent = btn.dataset.label;
}

function toast(msg, isErr = false) {
  const t = $('#toast');
  t.textContent = msg;
  t.className = `toast${isErr ? ' err' : ''}`;
  clearTimeout(t._h);
  t._h = setTimeout(() => t.classList.add('hidden'), 2600);
}

function clearTimers() {
  S.timers.forEach(clearInterval);
  S.timers = [];
}

/* ================= AUTH ================= */

function showAuthStep(step) {
  ['choice', 'login', 'register', 'phrase-user', 'phrase', 'challenge', 'demo'].forEach((x) => {
    const el = $(`#auth-step-${x}`);
    if (el) el.classList.toggle('hidden', x !== step);
  });
  $('#auth-error').textContent = '';
  $('#demo-error').textContent = '';
  const pu = $('#phrase-user-error');
  if (pu) pu.textContent = '';
  if (step === 'login') $('#auth-email').focus();
  if (step === 'register') { $('#auth-username').focus(); primeLocation(); }
}

async function register(override = false, silentCountry = null) {
  const username = $('#auth-username').value.trim();
  const email = $('#reg-email').value.trim();
  const password = $('#reg-password').value;
  $('#auth-error').textContent = '';
  if (!email || !password) { $('#auth-error').textContent = 'Enter your email and a password (min 8 characters)'; return; }
  if (!$('#terms-accepted').checked) {
    $('#auth-error').textContent = 'You must accept the Terms & Conditions and confirm you understand the risks before creating an account';
    return;
  }
  primeLocation();
  busyBtn($('#btn-register'), true);
  try {
    const r = await api('auth/register', 'POST', {
      username,
      email,
      password,
      country: $('#auth-country').value,
      lat: S.geo ? S.geo.latitude : null,
      lon: S.geo ? S.geo.longitude : null,
      tz: Intl.DateTimeFormat().resolvedOptions().timeZone,
      refCode: $('#auth-ref') ? $('#auth-ref').value.trim().toUpperCase() : '',
      override,
    });
    S.pendingAuth = { email: email.trim().toLowerCase(), password };
    $('#phrase-grid').innerHTML = r.phrase
      .map((w, i) => `<div class="phrase-word"><span>${i + 1}</span>${esc(w)}</div>`)
      .join('');
    $('#phrase-written').checked = false;
    $('#btn-phrase-done').disabled = true;
    $('#btn-phrase-done').textContent = 'Continue to my account';
    showAuthStep('phrase');
    $('#reg-password').value = '';
    toast(`Account ready — wallet in ${r.currency}`);
  } catch (e) {
    if (e.json?.detectedCode && !silentCountry) {
      await register(true, e.json.detectedCode);
    } else {
      $('#auth-error').textContent = e.message;
    }
  } finally { busyBtn($('#btn-register'), false); }
}

async function emailLogin() {
  const email = $('#auth-email').value.trim();
  const password = $('#auth-password').value;
  $('#auth-error').textContent = '';
  if (!email || !password) { $('#auth-error').textContent = 'Enter your email and password'; return; }
  busyBtn($('#btn-login'), true);
  try {
    const r = await api('auth/login', 'POST', { email, password });
    finishLogin(r);
  } catch (e) {
    $('#auth-error').textContent = e.message;
  } finally { busyBtn($('#btn-login'), false); }
}

function finishLogin(r) {
  S.token = r.token;
  S.user = r.user;
  S.pendingChallenge = null;
  S.pendingAuth = null;
  localStorage.setItem('agro_token', r.token);
  $('#cur-code').textContent = cur();
  enterApp();
}

async function phraseLoginStart() {
  const username = $('#phrase-username').value.trim();
  const err = $('#phrase-user-error');
  if (err) err.textContent = '';
  if (!username) { if (err) err.textContent = 'Enter your username'; return; }
  try {
    const r = await api('auth/challenge', 'POST', { username });
    S.pendingChallenge = { ...r, username };
    $('#challenge-inputs').innerHTML = r.positions
      .map((p, i) => `<div class="field"><label>Word #${p}</label><input id="chal-word-${i}" autocomplete="off" autocapitalize="none" placeholder="word ${p} of your phrase" /></div>`)
      .join('');
    $('#challenge-error').textContent = '';
    showAuthStep('challenge');
    const first = $('#chal-word-0');
    if (first) first.focus();
  } catch (e) {
    if (err) err.textContent = e.message;
  }
}

async function verifyLogin() {
  const c = S.pendingChallenge;
  if (!c) return;
  const words = c.positions.map((_, i) => $(`#chal-word-${i}`).value);
  $('#challenge-error').textContent = '';
  try {
    const r = await api('auth/login', 'POST', { username: c.username, challengeId: c.challengeId, words });
    finishLogin(r);
  } catch (e) {
    $('#challenge-error').textContent = e.message;
  }
}

async function logout() {
  try { await api('auth/logout', 'POST'); } catch (_) { /* ignore */ }
  localStorage.removeItem('agro_token');
  location.reload();
}

async function enterDemo() {
  const user = $('#demo-user').value.trim().toLowerCase();
  const pass = $('#demo-pass').value;
  $('#demo-error').textContent = '';
  busyBtn($('#btn-demo'), true);
  try {
    const r = await api('auth/demo', 'POST', { username: user, password: pass });
    S.token = r.token;
    S.user = r.user;
    S.practice = true;
    localStorage.setItem('agro_token', r.token);
    $('#demo-user').value = '';
    $('#demo-pass').value = '';
    $('#cur-code').textContent = cur();
    enterApp();
  } catch (e) {
    $('#demo-error').textContent = e.message;
  } finally { busyBtn($('#btn-demo'), false); }
}

async function refreshMe() {
  try {
    const r = await api('me');
    S.user = r.user;
    S.myAlerts = r.alerts;
    S.risk = r.risk;
    S.perf = r.performance;
    $('#cur-code').textContent = cur();
    $('#demo-banner').classList.toggle('hidden', !S.user.demo);
    $('#balance').textContent = moneyNum(S.user.demo ? (S.user.paper?.balance || 0) : S.user.balance);
    S.unreadNotif = r.unreadNotifications || 0;
    updateNotifBadge();
    renderViewIfDynamic();
  } catch (e) {
    if (String(e.message).includes('Unauthorized')) { S.token = null; localStorage.removeItem('agro_token'); location.reload(); }
  }
}

async function refreshMarkets() {
  try {
    const r = await api('markets');
    S.markets = r.markets;
    S.commodities = r.commodities;
    S.paused = r.paused;
    S.marketHours = r.marketHours || {};
    $('#paused-banner').classList.toggle('hidden', !S.paused);
    const cb = $('#closed-banner');
    if (cb) {
      const mh = S.marketHours;
      const closed = S.paused || mh.open === false;
      cb.classList.toggle('hidden', !closed);
      if (closed && !S.paused && mh.nextChangeAt) {
        const hrs = Math.max(0, (mh.nextChangeAt - Date.now()) / 3600_000);
        const when = hrs >= 24 ? `${Math.floor(hrs / 24)}d ${Math.round(hrs % 24)}h` : `${Math.max(1, Math.round(hrs))}h`;
        setHtml(cb, `${ic('lock')} Market closed — ${mh.nextChangeOpens ? 'opens' : 'closes'} ${when} from now (${mh.schedule || 'Mon 00:00 – Sat 00:00 EAT'})`);
      }
    }
    saveMarketSnapshot(r);
    setOfflineBanner(false);
  } catch (_) {
    if (S.markets && S.markets.length) { setOfflineBanner(navigator.onLine === false); return; }
    applyMarketSnapshot(loadMarketSnapshot(), true);
  }
}

function renderViewIfDynamic() {
  if (['markets', 'trade', 'swap', 'earn', 'wallet', 'admin'].includes(S.tab)) renderTab(S.tab, true);
}

/* ================= TABS ================= */

function enterApp() {
  $('#auth-screen').classList.add('hidden');
  $('#main-screen').classList.remove('hidden');
  $('.admin-only').classList.toggle('hidden', S.user.role !== 'admin');
  const demo = !!S.user.demo;
  $('#demo-banner').classList.toggle('hidden', !demo);
  if (demo) S.practice = true;
  clearTimers();
  S.timers.push(setInterval(refreshMe, 2500));
  S.timers.push(setInterval(refreshMarkets, 2500));
  applyMarketSnapshot(loadMarketSnapshot(), navigator.onLine === false);
  refreshMe();
  refreshMarkets();
  setTab('markets');
}

function setTab(tab) {
  S.tab = tab;
  document.querySelectorAll('.nav-btn').forEach((b) => b.classList.toggle('active', b.dataset.tab === tab));
  renderTab(tab);
}

function renderTab(tab, isUpdate = false) {
  const el = $('#view');
  const scroll = el.scrollTop;
  const views = { markets: viewMarkets, trade: viewTrade, swap: viewSwap, earn: viewEarn, wallet: viewWallet, settings: viewSettings, admin: viewAdmin };
  (views[tab] || viewMarkets)(el, isUpdate);
  el.scrollTop = isUpdate ? scroll : 0;
}

/* ================= MARKETS ================= */

function viewMarkets(el, isUpdate) {
  if (!isUpdate || !el.dataset.tabMatch) {
    const refCard = S.user?.role === 'admin'
      ? '<div class="card"><h3>Commodity reference prices</h3><div id="commodity-list" class="muted"></div></div>'
      : '';
    el.innerHTML = `
      <div class="card" id="movers-card"><h3><svg class="ic" aria-hidden="true"><use href="#i-trend-up"/></svg> Top movers (24h)</h3><div id="movers-list" class="muted"></div></div>
      <div class="card" id="markets-card"><h3>Markets</h3>
        <input id="mk-search" autocomplete="off" placeholder="Search markets…" style="width:100%;margin-bottom:8px" />
        <div class="seg" id="mk-filter"><button data-mf="all" class="active">All</button><button data-mf="up">Gainers</button><button data-mf="dn">Losers</button></div>
        <div id="market-list"></div>
      </div>
      ${refCard}
      <div class="card"><h3><svg class="ic" aria-hidden="true"><use href="#i-trophy"/></svg> Leaderboard — top traders</h3><div id="leader-list" class="muted"></div></div>
      <div class="card"><h3>My price alerts</h3><div id="alerts-list"></div></div>`;
    el.dataset.tabMatch = '1';
  }
  const list = $('#market-list');
  if (list) {
    const q = (S.mkQ || '').toLowerCase();
    const f = S.mkF || 'all';
    const shown = S.markets.filter((m) => (f === 'all' || (f === 'up' ? m.change24h >= 0 : m.change24h < 0)) && m.id.toLowerCase().includes(q));
    const sig = shown.map((m) => m.id).join(',');
    if (list.dataset.rows !== sig) {
      list.dataset.rows = sig;
      list.innerHTML = shown.map((m) => `
      <div class="market-row" data-pair="${m.id}">
        ${cropIcon(m.base)}
        <div style="flex:1">
          <div class="market-name">${m.base} / ${m.quote}</div>
          <div class="market-sub"></div>
        </div>
        <div class="market-price">
          <div class="p"></div>
          <div class="chg"></div>
        </div>
      </div>`).join('');
      list.querySelectorAll('.market-row').forEach((row) => {
        row.onclick = () => { S.selectedPair = row.dataset.pair; localStorage.setItem('agro_pair', S.selectedPair); setTab('trade'); };
      });
    }
    shown.forEach((m) => updateMarketRow(list.querySelector(`[data-pair="${m.id}"]`), m));
  }
  const mkSearch = $('#mk-search');
  if (mkSearch && !mkSearch.dataset.wired) {
    mkSearch.dataset.wired = '1';
    mkSearch.oninput = () => { S.mkQ = mkSearch.value; renderTab('markets', true); };
  }
  const mkFilter = $('#mk-filter');
  if (mkFilter && !mkFilter.dataset.wired) {
    mkFilter.dataset.wired = '1';
    mkFilter.querySelectorAll('[data-mf]').forEach((b) => {
      b.onclick = () => {
        S.mkF = b.dataset.mf;
        mkFilter.querySelectorAll('[data-mf]').forEach((x) => x.classList.toggle('active', x === b));
        renderTab('markets', true);
      };
    });
  }
  const movers = $('#movers-list');
  if (movers) {
    const top = [...S.markets].sort((a, b) => Math.abs(b.change24h) - Math.abs(a.change24h)).slice(0, 3);
    const sig = top.map((m) => m.id).join(',');
    if (movers.dataset.rows !== sig) {
      movers.dataset.rows = sig;
      movers.innerHTML = top.map((m) => `
      <div class="market-row" data-mover="${m.id}">
        ${cropIcon(m.base)}
        <div style="flex:1">
          <div class="market-name">${m.base} / ${m.quote}</div>
          <div class="market-sub">${m.shock ? ic('bolt') : 'biggest 24h move'}</div>
        </div>
        <div class="market-price">
          <div class="p"></div>
          <div class="chg"></div>
        </div>
      </div>`).join('');
      movers.querySelectorAll('[data-mover]').forEach((row) => {
        row.onclick = () => { S.selectedPair = row.dataset.mover; localStorage.setItem('agro_pair', S.selectedPair); setTab('trade'); };
      });
    }
    top.forEach((m) => updateMarketRow(movers.querySelector(`[data-mover="${m.id}"]`), m));
  }
  const cl = $('#commodity-list');
  if (cl) setHtml(cl, S.commodities.map((c) => `<span class="chip">${c.name}: <b class="green">${fmt(c.ugx)}</b> UGX/unit</span>`).join(''));
  const lb = $('#leader-list');
  if (lb && Date.now() - (S._lbAt || 0) > 10000) {
    S._lbAt = Date.now();
    api('leaderboard').then((r) => {
      setHtml(lb, r.leaders.length
        ? r.leaders.map((l, i) => `<div class="row" style="font-size:13px"><span><span class="rank${i === 0 ? ' rank-gold' : ''}">${i + 1}</span> ${esc(l.username)}</span><span class="${l.pnlTotalUgx >= 0 ? 'green' : 'red'}">${l.pnlTotalUgx >= 0 ? '+' : ''}${fmt(l.pnlTotalUgx)} UGX <span class="muted">(${l.winRatePct}% win)</span></span></div>`).join('<hr class="divider"/>')
        : '<div class="empty">No closed trades yet — be the first on the board</div>');
    }).catch(() => {});
  }
  const al = $('#alerts-list');
  if (al) {
    const mine = (S.myAlerts || []);
    if (!mine.length) setHtml(al, `<div class="empty">No alerts yet. Open a market and tap ${ic('bell')} to set one.</div>`);
    else setHtml(al, mine.map((a) => `
      <div class="row">
        <span>${esc(a.pair)} ${a.direction === 'above' ? '≥' : '≤'} <b>${fmt(a.priceUgx)}</b> <span class="badge ${a.status}">${a.status}</span></span>
        <button class="btn small ghost" data-del-alert="${a.id}">${ic('x')}</button>
      </div>`).join(''));
    al.querySelectorAll('[data-del-alert]').forEach((b) => {
      b.onclick = async () => { try { await api(`alerts/${b.dataset.delAlert}`, 'DELETE'); refreshMe(); } catch (e) { toast(e.message, true); } };
    });
  }
}

function updateMarketRow(row, m, withSub = true) {
  if (!row) return;
  const chg = m.change24h;
  const cls = chg >= 0 ? 'up' : 'down';
  const sig = `<svg class="ic" style="width:12px;height:12px;vertical-align:-2px" aria-hidden="true"><use href="#i-trend-${chg >= 0 ? 'up' : 'down'}"/></svg>`;
  if (withSub) {
    const sub = `vol ${fmt(m.volume24h)} UGX/24h • spread ${m.spreadBps} bps${m.shock ? ` • <span class="red">${ic('bolt')} ${m.shock.pct > 0 ? '+' : ''}${m.shock.pct}%</span>` : ''}${S.autoPrices && S.autoPrices.enabled && !S.autoPrices.offline ? ` • <span class="green">${ic('globe')} auto</span>` : ''}`;
    setHtml(row.querySelector('.market-sub'), sub);
  }
  const p = row.querySelector('.p');
  if (p && p.textContent !== fmt(m.priceUgx)) p.textContent = fmt(m.priceUgx);
  const c = row.querySelector('.chg');
  if (c) {
    const txt = `${sig} ${Math.abs(chg).toFixed(2)}%`;
    if (c.dataset.txt !== txt) { c.dataset.txt = txt; c.innerHTML = txt; }
    if (!c.classList.contains(cls)) {
      c.classList.remove('up', 'down');
      c.classList.add(cls);
    }
  }
}

/* ================= TRADE ================= */

function viewTrade(el, isUpdate) {
  if (!isUpdate || !el.dataset.tabMatch) {
    el.innerHTML = `
      <div class="card">
        <div class="row">
          <select id="pair-select"></select>
          <button id="btn-alert" class="btn small ghost"><svg class="ic" style="width:14px;height:14px;vertical-align:-3px" aria-hidden="true"><use href="#i-bell"/></svg> Alert</button>
        </div>
        <div class="row" style="margin-top:8px">
          <div><span id="trade-price" class="bold" style="font-size:20px">–</span> <span class="muted">UGX</span></div>
          <div id="trade-chg" class="chg"></div>
        </div>
        <div id="trade-meta" class="muted" style="font-size:11px;margin-top:2px"></div>
        <div class="seg" id="tf-seg" style="margin-top:10px">
          <button data-tf="15M">15M</button><button data-tf="1H">1H</button><button data-tf="4H">4H</button><button data-tf="1D">1D</button><button data-tf="1W">1W</button><button data-tf="1M">1M</button><button data-ind="1" id="btn-ind"><svg class="ic" style="width:14px;height:14px;vertical-align:-3px" aria-hidden="true"><use href="#i-chart"/></svg> RSI/MACD</button>
        </div>
        <canvas id="main-chart" class="chart" width="900" height="360"></canvas>
        <div class="muted" style="font-size:11px;margin-top:4px" id="chart-caption">1-minute candles • SMA(10) orange • SMA(30) blue</div>
      </div>
      <div class="card">
        <div class="side-toggle">
          <button id="side-long" class="active buy">BUY / Long</button>
          <button id="side-short">SELL / Short</button>
        </div>
        <div class="seg" id="order-type-seg">
          <button data-ot="market" class="active">Market</button>
          <button data-ot="limit">Limit</button>
        </div>
        <div class="field"><label id="t-amt-label">Amount (UGX)</label><input id="t-amount" type="number" inputmode="numeric" placeholder="50000" /><div class="muted" style="font-size:11px;margin-top:4px" id="t-amt-hint"></div></div>
        <div class="field"><label>Leverage</label>
          <div class="seg" id="lev-seg">
            <button data-lev="1" class="active">1x</button><button data-lev="2">2x</button><button data-lev="5">5x</button><button data-lev="10">10x</button><button data-lev="20">20x</button><button data-lev="50">50x</button>
          </div>
        </div>
        <div id="limit-fields" class="hidden field"><label>Limit price (UGX)</label><input id="t-limit" type="number" step="any" placeholder="1250" /></div>
        <div class="field"><label>Stop-loss price (UGX, optional)</label><input id="t-sl" type="number" step="any" placeholder="auto for market orders" /></div>
        <div class="field"><label>Take-profit price (UGX, optional)</label><input id="t-tp" type="number" step="any" /></div>
        <button id="btn-submit-order" class="btn primary">Place order</button>
      </div>
      <div class="card"><h3 id="pos-list-title">Open positions</h3><div id="pos-list"></div></div>
      <div class="card"><h3>Pending orders</h3><div id="order-list"></div></div>`;
    el.dataset.tabMatch = '1';

    $('#pair-select').onchange = () => { S.selectedPair = $('#pair-select').value; localStorage.setItem('agro_pair', S.selectedPair); updateTradeHeader(); };
    $('#side-long').onclick = () => setSide('long');
    $('#side-short').onclick = () => setSide('short');
    $('#order-type-seg').querySelectorAll('button').forEach((b) => {
      b.onclick = () => {
        S.orderType = b.dataset.ot;
        $('#order-type-seg').querySelectorAll('button').forEach((x) => x.classList.toggle('active', x === b));
        $('#limit-fields').classList.toggle('hidden', S.orderType !== 'limit');
      };
    });
    $('#tf-seg').querySelectorAll('button[data-tf]').forEach((b) => {
      b.classList.toggle('active', b.dataset.tf === S.chartTf);
      b.onclick = () => {
        S.chartTf = b.dataset.tf;
        localStorage.setItem('agro_tf', S.chartTf);
        $('#tf-seg').querySelectorAll('button[data-tf]').forEach((x) => x.classList.toggle('active', x === b));
        drawMainChart();
      };
    });
    const indBtn = $('#btn-ind');
    if (indBtn) {
      indBtn.classList.toggle('active', !!S.chartInd);
      indBtn.textContent = S.chartInd || 'RSI/MACD';
      indBtn.onclick = () => {
        S.chartInd = S.chartInd === '' ? 'RSI' : S.chartInd === 'RSI' ? 'MACD' : '';
        localStorage.setItem('agro_ind', S.chartInd);
        indBtn.classList.toggle('active', !!S.chartInd);
        indBtn.textContent = S.chartInd || 'RSI/MACD';
        drawMainChart();
      };
    }
    $('#lev-seg').querySelectorAll('button').forEach((b) => {
      b.onclick = () => $('#lev-seg').querySelectorAll('button').forEach((x) => x.classList.toggle('active', x === b));
    });
    $('#btn-submit-order').onclick = submitOrder;
    $('#btn-alert').onclick = createAlertForPair;
    setSide(S.tradeSide);
  }

  const sel = $('#pair-select');
  if (sel && sel.options.length !== S.markets.length) {
    sel.innerHTML = S.markets.map((m) => `<option value="${m.id}">${m.base} / ${m.quote}</option>`).join('');
    sel.value = S.selectedPair;
  }

  updateTradeHeader();
  drawMainChart();

  if (S.user?.demo) S.practice = true;
  const btn = $('#btn-submit-order');
  if (btn) btn.textContent = S.practice ? 'Place PRACTICE order' : 'Place order';

  const posList = $('#pos-list');
  if (posList) {
    const real = (S.user?.positions || []).slice().reverse();
    const paper = S.practice ? (S.user?.paper?.positions || []).slice().reverse() : [];
    const positions = S.practice ? paper : real;
    $('#pos-list-title').textContent = S.practice ? 'Practice positions (paper)' : 'Open positions';
    if (!positions.length) setHtml(posList, `<div class="empty">${S.practice ? 'No practice positions' : 'No open positions'}</div>`);
    else setHtml(posList, positions.map((p) => {
      const mm = S.markets.find((x) => x.id === p.pair);
      const priceUgx = mm ? mm.priceUgx : p.entryUgx;
      const pnl = p.side === 'long' ? p.qtyBase * (priceUgx - p.entryUgx) : p.qtyBase * (p.entryUgx - priceUgx);
      const pct = p.margin ? (pnl / p.margin) * 100 : 0;
      return `
      <div class="pos-row">
        <div class="row">
          <span><b>${p.side === 'long' ? ic('arrow-up') + ' LONG' : ic('arrow-down') + ' SHORT'}</b> ${esc(p.pair)}${p.tag === 'swap' ? '<span class="tag swap">swap</span>' : ''}${p.tag === 'paper' ? " <span class=\"muted\">${ic('flask')}</span>" : ''}</span>
          <span class="${pnl >= 0 ? 'green' : 'red'} bold">${pnl >= 0 ? '+' : ''}${fmt(pnl)} (${pct.toFixed(1)}%)</span>
        </div>
        <div class="row muted" style="font-size:12px">
          <span>qty ${fmt(p.qtyBase, 2)} • entry ${fmt(p.entryUgx, 2)} UGX • ${p.leverage}x</span>
          <span>SL ${p.stopLoss ?? '–'} / TP ${p.takeProfit ?? '–'}</span>
        </div>
        ${p.tag !== 'swap' ? `<button class="btn small primary" data-close="${p.id}" data-paper="${p.tag === 'paper' ? 1 : 0}" style="margin-top:8px">Close position</button>` : ''}
      </div>`;
    }).join(''));
    posList.querySelectorAll('[data-close]').forEach((b) => {
      b.onclick = async () => {
        try {
          const r = b.dataset.paper === '1'
            ? await api(`paper/${b.dataset.close}/close`, 'POST')
            : await api(`positions/${b.dataset.close}/close`, 'POST');
          toast(`${b.dataset.paper === '1' ? 'Practice closed' : 'Closed'}. PnL ${r.result.pnl >= 0 ? '+' : ''}${b.dataset.paper === '1' ? fmt(r.result.pnl) + ' UGX (paper)' : money(r.result.pnl)}`);
          refreshMe();
        }
        catch (e) { toast(e.message, true); }
      };
    });
  }

  const ordList = $('#order-list');
  if (ordList) {
    const orders = (S.user?.pendingOrders || []).slice().reverse();
    if (!orders.length) setHtml(ordList, '<div class="empty">No pending orders</div>');
    else setHtml(ordList, orders.map((o) => `
      <div class="pos-row row">
        <span><b>${o.side === 'long' ? 'BUY' : 'SELL'}</b> limit @ ${fmt(o.triggerPriceUgx)} UGX • ${fmt(o.notionalUgx)} UGX ${o.leverage}x</span>
        <button class="btn small ghost" data-cancel="${o.id}">${ic('x')}</button>
      </div>`).join(''));
    ordList.querySelectorAll('[data-cancel]').forEach((b) => {
      b.onclick = async () => { try { await api(`orders/${b.dataset.cancel}`, 'DELETE'); refreshMe(); } catch (e) { toast(e.message, true); } };
    });
  }
}

function setSide(side) {
  S.tradeSide = side;
  $('#side-long').classList.toggle('active', side === 'long');
  $('#side-long').classList.toggle('buy', side === 'long');
  $('#side-short').classList.toggle('active', side === 'short');
  $('#side-short').classList.toggle('sell', side === 'short');
  const btn = $('#btn-submit-order');
  btn.textContent = `${side === 'long' ? 'BUY' : 'SELL'} ${S.orderType === 'limit' ? 'limit' : 'market'}`;
  btn.className = `btn ${side === 'long' ? 'primary' : 'sell'}`;
}

function updateTradeHeader() {
  const m = S.markets.find((x) => x.id === S.selectedPair);
  if (!m) return;
  const priceEl = $('#trade-price'), chgEl = $('#trade-chg');
  if (!priceEl) return;
  priceEl.textContent = fmt(m.priceUgx);
  chgEl.innerHTML = `<svg class="ic" style="width:12px;height:12px;vertical-align:-2px" aria-hidden="true"><use href="#i-trend-${m.change24h >= 0 ? 'up' : 'down'}"/></svg> ${Math.abs(m.change24h).toFixed(2)}% / 24h`;
  chgEl.className = `chg ${m.change24h >= 0 ? 'up' : 'down'}`;
  const meta = $('#trade-meta');
  if (meta) setHtml(meta, `Spread ${m.spreadBps} bps • house inv ${fmt(m.houseInventoryUgx)} UGX`);
  const label = $('#t-amt-label'), hint = $('#t-amt-hint'), amt = $('#t-amount');
  if (label) label.textContent = `Amount (${cur()})`;
  if (hint && amt) hint.textContent = amt.value ? `≈ ${fmt(toUgx(Number(amt.value)))} UGX` : '';
}

const TF_DEFS = {
  '15M': { candles: 'candles', n: 15, caption: 'last 15 minutes • 1-minute candles' },
  '1H': { candles: 'candles', n: 60, caption: 'last hour • 1-minute candles' },
  '4H': { candles: 'hourCandles', n: 42, aggMs: 4 * 3600_000, caption: 'last 7 days • 4-hour candles' },
  '1D': { candles: 'hourCandles', n: 24, caption: 'last 24 hours • hourly candles' },
  '1W': { candles: 'hourCandles', n: 168, caption: 'last 7 days • hourly candles' },
  '1M': { candles: 'dayCandles', n: 30, caption: 'last 30 days • daily candles' },
};

function aggCandles(cs, periodMs) {
  const out = [];
  for (const c of cs) {
    const b = Math.floor(c.t / periodMs) * periodMs;
    const last = out[out.length - 1];
    if (!last || last.t !== b) out.push({ t: b, o: c.o, h: c.h, l: c.l, c: c.c });
    else { last.h = Math.max(last.h, c.h); last.l = Math.min(last.l, c.l); last.c = c.c; }
  }
  return out;
}

function rsiSeries(closes, n = 14) {
  const out = closes.map(() => null);
  let g = 0, l = 0;
  for (let i = 1; i < closes.length; i++) {
    const d = closes[i] - closes[i - 1], u = Math.max(d, 0), w = Math.max(-d, 0);
    if (i <= n) { g += u; l += w; if (i === n) { g /= n; l /= n; out[i] = 100 - 100 / (1 + g / (l || 1e-9)); } }
    else { g = (g * (n - 1) + u) / n; l = (l * (n - 1) + w) / n; out[i] = 100 - 100 / (1 + g / (l || 1e-9)); }
  }
  return out;
}

function emaSeries(a, n) {
  const k = 2 / (n + 1);
  const out = [];
  let e = a[0];
  a.forEach((v, i) => { e = i ? v * k + e * (1 - k) : v; out.push(e); });
  return out;
}

function drawMainChart() {
  const canvas = $('#main-chart');
  if (!canvas) return;
  const m = S.markets.find((x) => x.id === S.selectedPair);
  const dpr = window.devicePixelRatio || 1;
  const cssW = canvas.clientWidth || canvas.parentElement.clientWidth || 340;
  const cssH = 300;
  if (canvas.width !== Math.round(cssW * dpr)) { canvas.width = Math.round(cssW * dpr); canvas.height = Math.round(cssH * dpr); }
  const ctx = canvas.getContext('2d');
  ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
  const w = cssW, h = cssH;
  ctx.clearRect(0, 0, w, h);
  const tf = TF_DEFS[S.chartTf] ? S.chartTf : '1H';
  const def = TF_DEFS[tf];
  const cap = $('#chart-caption');
  if (cap) cap.textContent = `${def.caption} • SMA(20) blue • EMA(20) orange${S.chartInd ? ' • ' + S.chartInd : ''}`;
  if (!m || !m.candles || m.candles.length < 2) {
    ctx.fillStyle = cssVar('--muted');
    ctx.font = '13px sans-serif';
    ctx.fillText('Loading chart…', w / 2 - 40, h / 2);
    return;
  }
  let cs = (m[def.candles] || []).slice(-def.n);
  if (def.aggMs) cs = aggCandles(cs, def.aggMs);
  if (cs.length < 2) cs = m.candles.slice(-90);

  const ind = S.chartInd;
  const subH = ind ? 74 : 0;
  const mainH = h - subH - (ind ? 8 : 0);
  const lo = Math.min(...cs.map((c) => c.l)), hi = Math.max(...cs.map((c) => c.h));
  const range = hi - lo || 1;
  const y = (p) => mainH - 8 - ((p - lo) / range) * (mainH - 26);
  const cw = w / cs.length;
  const closes = cs.map((c) => c.c);

  ctx.strokeStyle = cssVar('--line');
  for (let i = 0; i <= 4; i++) {
    const yy = y(lo + (range * i) / 4);
    ctx.beginPath(); ctx.moveTo(0, yy); ctx.lineTo(w, yy); ctx.stroke();
  }

  cs.forEach((c, i) => {
    const x = i * cw + cw / 2;
    const up = c.c >= c.o;
    ctx.strokeStyle = up ? '#22c55e' : '#ef4444';
    ctx.fillStyle = up ? '#22c55e' : '#ef4444';
    ctx.lineWidth = 1.2;
    ctx.beginPath(); ctx.moveTo(x, y(c.h)); ctx.lineTo(x, y(c.l)); ctx.stroke();
    const bw = Math.max(2, cw * 0.6);
    const top = y(Math.max(c.o, c.c)), bot = y(Math.min(c.o, c.c));
    ctx.fillRect(x - bw / 2, top, bw, Math.max(1.5, bot - top));
  });

  const path = (arr, color, fy) => {
    ctx.strokeStyle = color;
    ctx.lineWidth = 2;
    ctx.beginPath();
    let started = false;
    arr.forEach((v, i) => {
      if (v == null) return;
      const x = i * cw + cw / 2;
      if (!started) { ctx.moveTo(x, fy(v)); started = true; } else ctx.lineTo(x, fy(v));
    });
    ctx.stroke();
    ctx.lineWidth = 1;
  };
  const sma = (n, color) => { if (cs.length >= n) path(closes.map((_, i) => i < n - 1 ? null : closes.slice(i - n + 1, i + 1).reduce((s2, c) => s2 + c.c, 0) / n), color, y); };
  const ema = (n, color) => { if (cs.length >= 2) path(emaSeries(closes, n), color, y); };
  sma(20, '#3b82f6');
  ema(20, '#f59e0b');

  if (!ind) return;
  const subTop = mainH + 8;
  const sh = subH;
  ctx.strokeStyle = cssVar('--line');
  ctx.strokeRect(0, subTop, w, sh);
  if (ind === 'RSI') {
    [30, 70].forEach((l2) => {
      const yy = subTop + sh - (l2 / 100) * sh;
      ctx.beginPath(); ctx.moveTo(0, yy); ctx.lineTo(w, yy); ctx.stroke();
    });
    path(rsiSeries(closes), cssVar('--green') || '#22c55e', (v) => subTop + sh - (v / 100) * sh);
  } else {
    const e12 = emaSeries(closes, 12), e26 = emaSeries(closes, 26);
    const mc = e12.map((v, i) => v - e26[i]);
    const sg = emaSeries(mc, 9);
    const mx = Math.max(...mc.map(Math.abs), ...sg.map(Math.abs)) || 1;
    const fy = (v) => subTop + sh / 2 - (v / mx) * (sh / 2 - 4);
    mc.forEach((v, i) => {
      const hv = v - sg[i];
      ctx.fillStyle = hv >= 0 ? '#22c55e' : '#ef4444';
      const yy0 = fy(0), yy1 = fy(hv);
      ctx.fillRect(i * cw + cw * 0.2, Math.min(yy0, yy1), cw * 0.6, Math.abs(yy1 - yy0) || 1);
    });
    path(mc, '#3b82f6', fy);
    path(sg, '#f59e0b', fy);
  }
}

async function submitOrder() {
  const amount = toUgx(Number($('#t-amount').value));
  const lev = Number($('#lev-seg .active')?.dataset.lev || 1);
  if (!amount || amount <= 0) return toast('Enter an amount', true);
  if (S.practice) {
    if (S.orderType === 'limit') return toast('Practice mode supports market orders only', true);
    try {
      const r = await api('paper/order', 'POST', {
        pair: S.selectedPair, side: S.tradeSide, notionalUgx: amount, leverage: lev,
        stopLoss: Number($('#t-sl').value) || null, takeProfit: Number($('#t-tp').value) || null,
      });
      toast(`PRACTICE filled: ${S.tradeSide === 'long' ? 'LONG' : 'SHORT'} ${fmt(r.position.qtyBase, 2)} @ ${fmt(r.position.entryUgx, 2)} UGX`);
      $('#t-amount').value = '';
      refreshMe();
    } catch (e) { toast(e.message, true); }
    return;
  }
  try {
    if (S.orderType === 'limit') {
      const trigger = Number($('#t-limit').value);
      if (!trigger) return toast('Enter a limit price', true);
      const sl = Number($('#t-sl').value) || undefined;
      const tp = Number($('#t-tp').value) || undefined;
      await api('orders', 'POST', { pair: S.selectedPair, side: S.tradeSide, type: 'limit', triggerPrice: trigger, notionalUgx: amount, leverage: lev, stopLoss: sl, takeProfit: tp });
      toast('Limit order placed');
    } else {
      const r = await api('positions', 'POST', {
        pair: S.selectedPair, side: S.tradeSide, notionalUgx: amount, leverage: lev,
        stopLoss: Number($('#t-sl').value) || null, takeProfit: Number($('#t-tp').value) || null,
      });
      const p = r.position;
      toast(`Filled vs house: ${S.tradeSide === 'long' ? 'LONG' : 'SHORT'} ${fmt(p.qtyBase, 2)} ${p.pair.split('-')[0]} @ ${fmt(p.entryUgx, 2)} UGX`);
    }
    $('#t-amount').value = '';
    refreshMe();
  } catch (e) {
    toast(e.message, true);
  }
}

async function createAlertForPair() {
  const price = prompt(`Alert when ${S.selectedPair} price (UGX) crosses which level?\nType like 5000 above / 4000 below as: 5000 above`);
  if (!price) return;
  const [val, dirRaw] = price.trim().split(/\s+/);
  const direction = dirRaw === 'below' ? 'below' : 'above';
  try {
    await api('alerts', 'POST', { pair: S.selectedPair, direction, priceUgx: Number(val) });
    toast('Alert created');
    refreshMe();
  } catch (e) { toast(e.message, true); }
}

/* ================= SWAP ================= */

function viewSwap(el, isUpdate) {
  if (!isUpdate || !el.dataset.tabMatch) {
    el.innerHTML = `
      <div class="card">
        <h3>Simple Swap</h3>
        <p class="sub">One tap to exchange value. Turn UGX into commodity exposure instantly, or swap it back. Cash-settled, nothing is delivered.</p>
        <div class="field" style="margin-top:12px"><label>Market</label><select id="swap-pair"></select></div>
        <div class="field"><label id="swap-amt-label">You pay (UGX)</label><input id="swap-amount" type="number" inputmode="numeric" placeholder="50000" /><div class="muted" style="font-size:11px;margin-top:4px" id="swap-amt-hint"></div></div>
        <div id="swap-quote" class="muted" style="font-size:12px;margin-top:6px"></div>
        <div class="row">
          <button id="btn-swap-buy" class="btn primary" style="margin-top:0">UGX → Commodity</button>
          <button id="btn-swap-sell" class="btn ghost" style="margin-top:0">Commodity → UGX</button>
        </div>
      </div>
      <div class="card"><h3>My commodity balances (swaps)</h3><div id="swap-holdings"></div></div>`;
    el.dataset.tabMatch = '1';
    $('#btn-swap-buy').onclick = () => { S.swapDir = 'ugx-to-commodity'; doSwap('ugx-to-commodity'); };
    $('#btn-swap-sell').onclick = () => { S.swapDir = 'commodity-to-ugx'; doSwap('commodity-to-ugx'); };
  }
  const sel = $('#swap-pair');
  if (sel && sel.options.length !== S.markets.length) {
    sel.innerHTML = S.markets.map((m) => `<option value="${m.id}">${m.base} / ${m.quote}</option>`).join('');
  }
  if (sel && !sel.dataset.wired) {
    sel.dataset.wired = '1';
    sel.onchange = () => refreshSwapQuote();
  }
  const swapAmtEl = $('#swap-amount');
  if (swapAmtEl && !swapAmtEl.dataset.wired) {
    swapAmtEl.dataset.wired = '1';
    swapAmtEl.oninput = () => {
      clearTimeout(S.swapQuoteTimer);
      S.swapQuoteTimer = setTimeout(refreshSwapQuote, 300);
    };
  }
  const swapLabel = $('#swap-amt-label'), swapHint = $('#swap-amt-hint'), swapAmt = $('#swap-amount');
  if (swapLabel) swapLabel.textContent = `You pay (${cur()})`;
  if (swapHint && swapAmt) swapHint.textContent = swapAmt.value ? `≈ ${fmt(toUgx(Number(swapAmt.value)))} UGX` : '';
  const hold = $('#swap-holdings');
  if (hold) {
    const swaps = (S.user?.positions || []).filter((p) => p.tag === 'swap');
    if (!swaps.length) setHtml(hold, '<div class="empty">No swapped commodity balances</div>');
    else setHtml(hold, swaps.map((p) => {
      const mm = S.markets.find((x) => x.id === p.pair);
      const value = p.qtyBase * (mm ? mm.priceUgx : p.entryUgx);
      return `
      <div class="pos-row row">
        <span><b>${fmt(p.qtyBase, 2)} ${p.pair.split('-')[0]}</b><br><span class="muted" style="font-size:12px">≈ ${fmt(value)} UGX</span></span>
        <button class="btn small ghost" data-swapback="${p.id}">Swap back → UGX</button>
      </div>`;
    }).join(''));
    hold.querySelectorAll('[data-swapback]').forEach((b) => {
      b.onclick = async () => {
        try {
          const r = await api('swap', 'POST', { pair: S.selectedPair || 'MAIZE-BEANS', direction: 'commodity-to-ugx', amountUgx: 1e12 });
          toast(`Swapped back. PnL ${r.result.pnl >= 0 ? '+' : ''}${money(r.result.pnl)}`);
          refreshMe();
        } catch (e) { toast(e.message, true); }
      };
    });
  }
}

async function refreshSwapQuote() {
  const box = $('#swap-quote');
  if (!box) return;
  const pair = $('#swap-pair')?.value;
  const amt = Number($('#swap-amount')?.value);
  const dir = S.swapDir || 'ugx-to-commodity';
  if (!pair || !amt || amt <= 0) { box.innerHTML = ''; return; }
  try {
    const q = await api('swap/quote', 'POST', { pair, direction: dir, amountUgx: toUgx(amt) });
    const impactCls = Math.abs(q.priceImpactPct) > 2 ? 'red' : (Math.abs(q.priceImpactPct) > 0.5 ? '' : 'green');
    box.innerHTML = dir === 'ugx-to-commodity'
      ? `<div class="row"><span>Rate</span><b>${fmt(q.rateUgxPerUnit)} UGX/unit</b></div>
         <div class="row"><span>You receive (est.)</span><b>${fmt(q.estimatedQty, 2)} ${pair.split('-')[0]}</b></div>
         <div class="row"><span>Fee</span><span>${q.feePct}%</span></div>
         <div class="row"><span>Price impact</span><span class="${impactCls}">${q.priceImpactPct >= 0 ? '+' : ''}${q.priceImpactPct}%</span></div>
         <div class="row"><span>Minimum received (1% guard)</span><span>${fmt(q.minReceivedQty, 2)} ${pair.split('-')[0]}</span></div>`
      : `<div class="row"><span>Rate</span><b>${fmt(q.rateUgxPerUnit)} UGX/unit</b></div>
         <div class="row"><span>You receive (est.)</span><b>${fmt(q.estimatedUgx)} UGX</b></div>
         <div class="row"><span>Fee</span><span>${q.feePct}%</span></div>
         <div class="row"><span>Price impact</span><span class="${impactCls}">${q.priceImpactPct >= 0 ? '+' : ''}${q.priceImpactPct}%</span></div>
         <div class="row"><span>Minimum received (1% guard)</span><span>${fmt(q.minReceivedUgx)} UGX</span></div>`;
  } catch (e) { box.innerHTML = `<span class="red">${esc(e.message)}</span>`; }
}

async function doSwap(direction) {
  const pair = $('#swap-pair').value;
  const amount = Number($('#swap-amount').value);
  if (!amount || amount <= 0) return toast('Enter an amount', true);
  try {
    const r = await api('swap', 'POST', { pair, direction, amountUgx: toUgx(amount), maxSlippagePct: 1 });
    if (direction === 'ugx-to-commodity') {
      toast(`Swapped! You now hold ${fmt(r.position.qtyBase, 2)} ${pair.split('-')[0]}`);
    } else {
      toast(`Swapped back. PnL ${r.result.pnl >= 0 ? '+' : ''}${money(r.result.pnl)}`);
    }
    $('#swap-amount').value = '';
    const qb = $('#swap-quote');
    if (qb) qb.innerHTML = '';
    refreshMe();
  } catch (e) { toast(e.message, true); }
}

/* ================= EARN ================= */

function viewEarn(el, isUpdate) {
  const view = S.earnView === 'protect' || S.earnView === 'liquidity' ? S.earnView : null;
  if (!isUpdate || !el.dataset.tabMatch || el.dataset.earnView !== String(view)) {
    el.dataset.tabMatch = '1';
    el.dataset.earnView = String(view);
    if (!view) {
      el.innerHTML = `
      <div class="tile-grid">
        <button class="tile" data-ev="liquidity">
          <svg class="ic" style="margin:0" aria-hidden="true"><use href="#i-drop"/></svg>
          <b>Liquidity</b>
          <span class="muted">Stake in pools &amp; vaults — earn trading fees</span>
        </button>
        <button class="tile" data-ev="protect">
          <svg class="ic" style="margin:0" aria-hidden="true"><use href="#i-shield"/></svg>
          <b>Price protection</b>
          <span class="muted">Insure a floor or cap on any market</span>
        </button>
      </div>`;
      el.querySelectorAll('[data-ev]').forEach((b) => {
        b.onclick = () => { S.earnView = b.dataset.ev; renderTab('earn'); };
      });
      return;
    }
    el.innerHTML = `<button id="btn-earn-back" class="btn small ghost">← Back</button><div id="earn-sub" style="margin-top:10px"></div>`;
    $('#btn-earn-back').onclick = () => { S.earnView = null; renderTab('earn'); };
  }
  const sub = $('#earn-sub');
  if (!sub) return;
  if (view === 'protect') renderProtectView(sub, isUpdate);
  else renderLiquidityView(sub, isUpdate);
}

function renderLiquidityView(body, isUpdate) {
  if (!isUpdate || !body.dataset.built) {
    body.dataset.built = '1';
    S.lpMonths = [3, 6, 12, 24].includes(S.lpMonths) ? S.lpMonths : 6;
    body.innerHTML = `
      <div class="card"><h3>Liquidity pools</h3>
        <p class="sub">Add liquidity to a market and earn a share of its trading fees, pro-rata. Your stake is locked for the term you choose.</p>
        <div class="field"><label>Staking term (fixed)</label>
          <div class="seg" id="lp-term"><button data-lm="3">3 mo</button><button data-lm="6">6 mo</button><button data-lm="12">12 mo</button><button data-lm="24">24 mo</button></div>
        </div>
        <div id="pools"></div>
      </div>
      <div class="card"><h3>Strategy Vaults <span class="badge dev">in development</span></h3>
        <p class="sub">Ready-made strategies. Join with one action. Early access — strategy engines still being tuned.</p>
        <div id="vaults"></div>
      </div>`;
    $('#lp-term').querySelectorAll('[data-lm]').forEach((b) => {
      b.classList.toggle('active', Number(b.dataset.lm) === S.lpMonths);
      b.onclick = () => {
        S.lpMonths = Number(b.dataset.lm);
        $('#lp-term').querySelectorAll('[data-lm]').forEach((x) => x.classList.toggle('active', x === b));
      };
    });
  }
  api('pools').then((r) => {
    const el2 = $('#pools');
    if (!el2) return;
    if (el2.contains(document.activeElement) && document.activeElement.tagName === 'INPUT') return;
    const saved = {};
    el2.querySelectorAll('input[id^="lp-amt-"]').forEach((inp) => { saved[inp.id] = inp.value; });
    setHtml(el2, r.pools.map((p) => {
      const locked = p.myLockedUntil && Date.now() < p.myLockedUntil;
      return `
      <div class="pos-row">
        <div class="row"><b>${p.pair}</b><span class="muted" style="font-size:12px">pool ${fmt(p.totalUgx)} UGX • fees accrued ${fmt(p.accruedUgx)}</span></div>
        <div class="row muted" style="font-size:12px"><span>my stake ${fmt(p.mySharesUgx)} UGX (value ≈ ${fmt(p.myValueUgx)})${locked ? ` • <span class="red"><svg class="ic" style="width:12px;height:12px;vertical-align:-2px" aria-hidden="true"><use href="#i-lock"/></svg> locked until ${new Date(p.myLockedUntil).toLocaleDateString()}</span>` : ''}</span></div>
        <div class="row" style="margin-top:8px">
          <input id="lp-amt-${p.pair}" type="number" inputmode="numeric" placeholder="Amount ${cur()}" style="flex:2" />
          <button class="btn small primary" data-lp-add="${p.pair}">Add ${S.lpMonths}mo</button>
          <button class="btn small ghost" data-lp-remove="${p.pair}" ${locked ? 'disabled title="Stake is locked"' : ''}>Exit</button>
        </div>
      </div>`;
    }).join(''));
    el2.querySelectorAll('input[id^="lp-amt-"]').forEach((inp) => { if (saved[inp.id] !== undefined) inp.value = saved[inp.id]; });
    el2.querySelectorAll('[data-lp-add]').forEach((b) => {
      b.onclick = async () => {
        const amt = toUgx(Number($(`#lp-amt-${b.dataset.lpAdd}`).value));
        try { await api(`pools/${b.dataset.lpAdd}/add`, 'POST', { amountUgx: amt, months: S.lpMonths }); toast(`Liquidity added — locked for ${S.lpMonths} months`); refreshMe(); renderTab('earn', true); }
        catch (e) { toast(e.message, true); }
      };
    });
    el2.querySelectorAll('[data-lp-remove]').forEach((b) => {
      b.onclick = async () => {
        try { const r = await api(`pools/${b.dataset.lpRemove}/remove`, 'POST', { sharePct: 1 }); toast(`Exited pool, received ${money(r.result.payout)}`); refreshMe(); renderTab('earn', true); }
        catch (e) { toast(e.message, true); }
      };
    });
  }).catch(() => {});

  api('vaults').then((r) => {
    const el2 = $('#vaults');
    if (!el2) return;
    setHtml(el2, r.vaults.map((v) => `
      <div class="pos-row">
        <div class="row"><b>${esc(v.name)}</b><span class="muted">~${v.apyHint}% APY target</span></div>
        <p class="muted" style="font-size:12px;margin-top:4px">${esc(v.desc)}</p>
        <div class="row muted" style="font-size:12px"><span>TVL ${fmt(v.tvlUgx)} UGX</span><span>my stake ${fmt(v.myStakeUgx)} UGX</span></div>
        <div class="row" style="margin-top:8px">
          <input id="vault-amt-${v.id}" type="number" inputmode="numeric" placeholder="Amount ${cur()}" style="flex:2" />
          <button class="btn small primary" data-vault-join="${v.id}">Join</button>
          ${v.myStakeUgx > 0 ? `<button class="btn small ghost" data-vault-leave="${v.id}">Leave</button>` : ''}
        </div>
      </div>`).join(''));
    el2.querySelectorAll('[data-vault-join]').forEach((b) => {
      b.onclick = async () => {
        const amt = toUgx(Number($(`#vault-amt-${b.dataset.vaultJoin}`).value));
        try { await api(`vaults/${b.dataset.vaultJoin}/join`, 'POST', { amountUgx: amt }); toast('Joined vault (beta)'); refreshMe(); renderTab('earn', true); }
        catch (e) { toast(e.message, true); }
      };
    });
    el2.querySelectorAll('[data-vault-leave]').forEach((b) => {
      b.onclick = async () => {
        try { await api(`vaults/${b.dataset.vaultLeave}/leave`, 'POST'); toast('Left vault'); refreshMe(); renderTab('earn', true); }
        catch (e) { toast(e.message, true); }
      };
    });
  }).catch(() => {});
}

function renderProtectView(body, isUpdate) {
  if (isUpdate && body.dataset.built) {
    refreshProtectList();
    return;
  }
  body.dataset.built = '1';
  const demo = !!S.user?.demo;
  body.innerHTML = `
      <div class="card">
        <h3>Price protection</h3>
        <p class="sub">Insure your price. A <b>floor</b> pays you if the market ends <b>below</b> your strike; a <b>cap</b> pays if it ends <b>above</b>. Settled automatically on the expiry day and paid from the Admin Treasury.</p>
        ${demo ? `<p class="risk-note">${ic('flask')} Demo account — protection needs real funds. Log out and create a real account.</p>` : ''}
        <div class="field" style="margin-top:10px"><label>Market</label><select id="prot-pair"></select></div>
        <div class="field"><label>Type</label>
          <div class="seg" id="prot-kind"><button data-pk="floor" class="active"><svg class="ic" style="width:14px;height:14px;vertical-align:-3px" aria-hidden="true"><use href="#i-shield"/></svg> Floor</button><button data-pk="cap"><svg class="ic" style="width:14px;height:14px;vertical-align:-3px" aria-hidden="true"><use href="#i-lock"/></svg> Cap</button></div>
        </div>
        <div class="field"><label>Amount (UGX)</label><input id="prot-amt" type="number" inputmode="numeric" placeholder="500000" /></div>
        <div class="field"><label>Strike (% of today's price)</label><input id="prot-strike" type="number" inputmode="numeric" value="90" /></div>
        <div class="field"><label>Term (fixed)</label>
          <div class="seg" id="prot-term"><button data-pm="3">3 mo</button><button data-pm="6">6 mo</button><button data-pm="12">12 mo</button><button data-pm="24">24 mo</button></div>
        </div>
        <div class="field"><label>Payout depth (max % of amount paid out)</label>
          <div class="seg" id="prot-depth"><button data-pd="10">10%</button><button data-pd="25" class="active">25%</button><button data-pd="50">50%</button></div>
        </div>
        <div id="prot-quote" class="muted" style="font-size:12px;min-height:18px"></div>
        <button id="btn-prot-buy" class="btn primary" style="margin-top:8px" ${demo ? 'disabled' : ''}>Buy protection</button>
      </div>
      <div class="card"><h3>My protections</h3><div id="prot-list" class="muted">…</div></div>`;
  const sel = $('#prot-pair');
  sel.innerHTML = S.markets.map((m) => `<option value="${m.id}">${m.base} / ${m.quote}</option>`).join('');
  if (S.markets.some((m) => m.id === S.selectedPair)) sel.value = S.selectedPair;
  S.protKind = S.protKind === 'cap' ? 'cap' : 'floor';
  S.protDepth = S.protDepth || 25;
  S.protMonths = [3, 6, 12, 24].includes(S.protMonths) ? S.protMonths : 3;
  $('#prot-term').querySelectorAll('[data-pm]').forEach((b) => {
    b.classList.toggle('active', Number(b.dataset.pm) === S.protMonths);
    b.onclick = () => {
      S.protMonths = Number(b.dataset.pm);
      $('#prot-term').querySelectorAll('[data-pm]').forEach((x) => x.classList.toggle('active', x === b));
      refreshProtectQuote();
    };
  });
  sel.onchange = () => refreshProtectQuote();
  $('#prot-kind').querySelectorAll('[data-pk]').forEach((b) => {
    b.classList.toggle('active', b.dataset.pk === S.protKind);
    b.onclick = () => {
      S.protKind = b.dataset.pk;
      $('#prot-kind').querySelectorAll('[data-pk]').forEach((x) => x.classList.toggle('active', x === b));
      refreshProtectQuote();
    };
  });
  $('#prot-depth').querySelectorAll('[data-pd]').forEach((b) => {
    b.classList.toggle('active', Number(b.dataset.pd) === S.protDepth);
    b.onclick = () => {
      S.protDepth = Number(b.dataset.pd);
      $('#prot-depth').querySelectorAll('[data-pd]').forEach((x) => x.classList.toggle('active', x === b));
      refreshProtectQuote();
    };
  });
  ['prot-amt', 'prot-strike'].forEach((id) => {
    const inp = $(`#${id}`);
    if (inp) inp.oninput = () => {
      clearTimeout(S.protQuoteTimer);
      S.protQuoteTimer = setTimeout(refreshProtectQuote, 300);
    };
  });
  $('#btn-prot-buy').onclick = buyProtection;

  async function refreshProtectQuote() {
    const box = $('#prot-quote');
    if (!box) return;
    const amt = Number($('#prot-amt')?.value);
    const strike = Number($('#prot-strike')?.value);
    if (!amt || amt <= 0 || !strike) { box.innerHTML = ''; return; }
    try {
      const q = await api('protect/quote', 'POST', {
        marketId: $('#prot-pair').value,
        kind: S.protKind,
        notionalUgx: toUgx(amt),
        strikePct: strike,
        depthPct: S.protDepth,
        months: S.protMonths,
      });
      if (q.error) { box.innerHTML = `<span class="red">${esc(q.error)}</span>`; return; }
      box.innerHTML = `
        <div class="row"><span>Premium (paid today)</span><b>${fmt(q.premiumUgx)} UGX</b></div>
        <div class="row"><span>Pays up to</span><b class="green">${fmt(q.maxPayoutUgx)} UGX</b></div>
        <div class="row"><span>Strike price</span><span>${fmt(q.strikeUgx)} UGX</span></div>
        <div class="row"><span>Term</span><span>${q.months} months</span></div>
        <div class="row"><span>Expires</span><span>${new Date(q.expiryAt).toLocaleDateString()}</span></div>`;
      S.protLastQuote = q;
    } catch (e) { box.innerHTML = `<span class="red">${esc(e.message)}</span>`; }
  }

  async function buyProtection() {
    const amt = Number($('#prot-amt')?.value);
    const strike = Number($('#prot-strike')?.value);
    if (!amt || amt <= 0 || !strike) return toast('Fill the amount and strike first', true);
    try {
      const r = await api('protect/buy', 'POST', {
        marketId: $('#prot-pair').value,
        kind: S.protKind,
        notionalUgx: toUgx(amt),
        strikePct: strike,
        depthPct: S.protDepth,
        months: S.protMonths,
      });
      if (r.error) return toast(r.error, true);
      toast(`Protection active — pays up to ${fmt(r.protection.maxPayoutUgx)} UGX`);
      refreshMe();
      renderTab('earn', true);
    } catch (e) { toast(e.message, true); }
  }

  refreshProtectList();
}

function refreshProtectList() {
  api('protect').then((r) => {
    const list = $('#prot-list');
    if (!list) return;
    if (!r.protections.length) { setHtml(list, '<div class="empty">No protections yet</div>'); return; }
    setHtml(list, r.protections.map((p) => `
      <div class="row">
        <span><b>${p.kind === 'floor' ? '<svg class="ic" style="width:14px;height:14px;vertical-align:-3px" aria-hidden="true"><use href="#i-shield"/></svg> Floor' : '<svg class="ic" style="width:14px;height:14px;vertical-align:-3px" aria-hidden="true"><use href="#i-lock"/></svg> Cap'} ${esc(p.marketId)}</b><br><span class="muted" style="font-size:12px">strike ${fmt(p.strikeUgx)} UGX • up to ${fmt(p.maxPayoutUgx)} UGX • ${p.months || Math.round((p.expiryAt - p.openedAt) / 86_400_000 / 30)} months • ends ${new Date(p.expiryAt).toLocaleDateString()}</span></span>
        <span class="badge ${p.status}">${p.status}${p.status === 'settled' && p.payoutUgx > 0 ? ` +${fmt(p.payoutUgx)}` : ''}</span>
      </div>`).join('<hr class="divider"/>'));
  }).catch(() => {});
}

const CROP_ICONS = { MAIZE: 'corn', BEANS: 'beans', COFFEE: 'coffee', RICE: 'rice', SOYBEANS: 'soy' };
function cropIcon(base) {
  const id = CROP_ICONS[base];
  return id ? `<span class="mic mic-${id}"><svg aria-hidden="true"><use href="#i-${id}"/></svg></span>` : '';
}
function cssVar(name) {
  return getComputedStyle(document.documentElement).getPropertyValue(name).trim() || '#24332b';
}

/* ================= WALLET ================= */

const FAQ_ITEMS = [
  ['How does a swap work?', 'A swap converts your cash into commodity exposure (or back) in one tap at the current market price. A small fee applies and a slippage guard protects you if the price moves too much while the swap executes.'],
  ['What does “cash-settled” mean?', 'No maize, beans or coffee ever changes hands. You only earn or lose the difference between the price you opened at and the price when you closed.'],
  ['Who is on the other side of my trade?', 'The house — an automated market maker that quotes both buy and sell prices continuously and takes the opposite side of trades.'],
  ['What is liquidity provision?', 'You add funds to a market pool and earn a share of that market’s trading fees. The pool’s value moves with prices, so it can also lose value (impermanent loss).'],
  ['When can I trade?', 'The market opens Monday 00:00 and closes Saturday 00:00 (East Africa Time). Outside those hours prices are paused and orders cannot fill.'],
  ['I lost my phrase — can you restore my account?', 'Your secret phrase is the only proof of ownership of a real account. Keep it offline and private. The operator cannot recover it for you.'],
];

/* ================= SETTINGS ================= */

function viewSettings(el, isUpdate) {
  const view = ['kyc', 'community', 'support', 'security', 'about', 'notifications', 'referral'].includes(S.settingsView) ? S.settingsView : 'root';
  if (!isUpdate || !el.dataset.tabMatch || el.dataset.sview !== view) {
    el.dataset.tabMatch = '1';
    el.dataset.sview = view;
    const demo = !!S.user?.demo;
    if (view === 'root') {
      el.innerHTML = `
      <div class="card">
        <h3>Account</h3>
        <div class="row"><span class="muted">Username</span><b>@${esc(S.user?.username || '')}</b></div>
        <div class="row"><span class="muted">Country</span><span>${esc(S.user?.country || '')} \u2022 ${esc(S.user?.currency || '')}</span></div>
        <div class="row"><span class="muted">Account type</span><span>${demo ? `${ic('flask')} Demo` : `${ic('coins')} Real`}</span></div>
      </div>
      <div class="tile-grid" style="margin-top:10px">
        <button class="tile" data-sv="kyc">
          <svg class="ic" style="margin:0" aria-hidden="true"><use href="#i-id"/></svg>
          <b>Verification</b>
          <span class="muted">Verify your ID for higher limits</span>
        </button>
        <button class="tile" data-sv="notifications">
          <svg class="ic" style="margin:0" aria-hidden="true"><use href="#i-bell"/></svg>
          <b>Notifications</b>
          <span class="muted">In-app alerts and SMS</span>
        </button>
        <button class="tile" data-sv="referral">
          <svg class="ic" style="margin:0" aria-hidden="true"><use href="#i-gift"/></svg>
          <b>Referral &amp; rewards</b>
          <span class="muted">Invite friends, earn XP points</span>
        </button>
        <button class="tile" data-sv="community">
          <svg class="ic" style="margin:0" aria-hidden="true"><use href="#i-chat"/></svg>
          <b>Trading community</b>
          <span class="muted">Chat and ask questions</span>
        </button>
        <button class="tile" data-sv="support">
          <svg class="ic" style="margin:0" aria-hidden="true"><use href="#i-info"/></svg>
          <b>Support &amp; help</b>
          <span class="muted">Tickets, answers and FAQ</span>
        </button>
        <button class="tile" data-sv="security">
          <svg class="ic" style="margin:0" aria-hidden="true"><use href="#i-lock"/></svg>
          <b>Security</b>
          <span class="muted">Signed-in devices</span>
        </button>
        <button class="tile" data-sv="about">
          <svg class="ic" style="margin:0" aria-hidden="true"><use href="#i-globe"/></svg>
          <b>About</b>
          <span class="muted">What AGROTRADE is</span>
        </button>
      </div>
      <div class="card" style="margin-top:10px">
        <button id="btn-logout" class="btn ghost" style="width:100%">Log out</button>
        <p class="muted" style="font-size:11px;margin-top:8px;text-align:center">AGROTRADE \u2022 cash-settled commodity price trading</p>
      </div>`;
      $('#btn-logout').onclick = logout;
      el.querySelectorAll('[data-sv]').forEach((b) => {
        b.onclick = () => { S.settingsView = b.dataset.sv; renderTab('settings'); };
      });
      return;
    }
    let body = '';
    if (view === 'kyc') {
      body = demo
        ? `<div class="card"><h3>ID verification</h3><p class="sub">${ic('flask')} Demo account \u2014 verification is disabled. Log out and create a real account to verify your ID and unlock higher limits.</p></div>`
        : '<div class="card"><h3>Verify your ID \u2014 higher limits</h3><div id="kyc-box" class="muted">\u2026</div></div>';
    } else if (view === 'community') {
      body = `<div class="card"><h3>${ic('chat')} Trading community</h3><p class="sub">Ask questions and share ideas with other traders.</p><div id="community-list" class="muted" style="max-height:380px;overflow-y:auto">\u2026</div>
        <div class="row" style="margin-top:8px;gap:6px"><input id="chat-input" placeholder="Write a message\u2026" style="flex:1" maxlength="500" /><button id="btn-chat-send" class="btn small primary">Send</button></div>
      </div>`;
    } else if (view === 'support') {
      body = `<div class="card"><h3>${ic('phone')} Support</h3><p class="sub">Create a support request \u2014 the operator answers you here in the app and closes it when resolved.</p><div id="support-box" class="muted">\u2026</div></div>
      <div class="card"><h3>Help &amp; support</h3><div id="faq-box"></div></div>`;
    } else if (view === 'notifications') {
      body = `<div class="card"><h3>Notifications</h3><p class="sub">Deposits, withdrawals, transfers, price alerts and market events \u2014 all in one place.</p><div id="notif-list" class="muted" style="max-height:340px;overflow-y:auto">\u2026</div><button id="btn-notif-read" class="btn small ghost" style="margin-top:8px">Mark all as read</button></div>
      <div class="card" style="margin-top:10px">
        <h3>SMS notifications</h3>
        <p class="sub">Also get alerts, deposit and withdrawal updates by SMS.</p>
        <div class="field" style="margin-top:8px"><label>Phone (with country code)</label><input id="profile-phone" inputmode="tel" placeholder="25677xxxxxxx" /></div>
        <button id="btn-save-phone" class="btn small primary">Save phone</button>
      </div>`;
    } else if (view === 'referral') {
      body = `<div class="card">
        <h3>${ic('gift')} Invite &amp; earn XP</h3>
        <p class="sub">Share your code. When a friend signs up with it, you earn <b>+100 XP</b> and they start with <b>+50 XP</b>. Invites pay points, never cash \u2014 points unlock rewards.</p>
        <div class="row"><span>Your code</span><b id="ref-code" style="font-size:16px;letter-spacing:1px">\u2026</b></div>
        <div class="row muted" style="font-size:12px"><span>Share link</span><code id="ref-link" style="font-size:11px;word-break:break-all">\u2026</code></div>
        <div class="row"><span>XP points</span><b class="green" id="ref-xp">\u2026</b></div>
        <div class="row"><span>Friends invited</span><b id="ref-count">\u2026</b></div>
        <button id="btn-share-ref" class="btn small ghost" style="margin-top:8px">Share invite</button>
      </div>
      <div class="card">
        <h3>${ic('trophy')} XP leaderboard</h3>
        <div id="xp-leader-list" class="muted">\u2026</div>
      </div>
      <div class="card">
        <h3>${ic('layers')} NFT rewards \u2014 coming soon</h3>
        <p class="sub">Soon you will redeem your XP points for limited AGROTRADE NFTs, displayed in the market. Points never expire \u2014 keep collecting.</p>
        <button class="btn small ghost" disabled style="margin-top:4px">Redeem points \u2014 coming soon</button>
      </div>`;
    } else if (view === 'security') {
      body = '<div class="card"><h3>Security \u2014 signed-in devices</h3><div id="sessions-box" class="muted">\u2026</div><button id="btn-signout-all" class="btn small ghost" style="margin-top:10px">Sign out all other devices</button></div>';
    } else if (view === 'about') {
      body = `<div class="card"><h3>About AGROTRADE</h3>
        <p class="sub">AGROTRADE is a mobile-first, cash-settled price-trading venue for African agricultural commodities \u2014 maize, beans, coffee, rice and soybeans. No goods are delivered; you trade price movements only, against an automated market-making house, in your local currency.</p>
        <p class="muted" style="font-size:11px">Market hours: Monday 00:00 \u2192 Saturday 00:00 (East Africa Time). Support: open a ticket in the Support tile.</p>
        <p class="muted" style="font-size:12px">build ${esc(((document.querySelector('script[src*="app.js"]') || {}).src || '').split('?')[1] || 'dev')}</p>
      </div>`;
    }
    el.innerHTML = `<button id="btn-settings-back" class="btn small ghost">\u2190 Back</button>${body}`;
    $('#btn-settings-back').onclick = () => { S.settingsView = null; renderTab('settings'); };
    S._kycAt = 0; S._commAt = 0; S._supAt = 0; S._notifAt = 0; S._refAt = 0;
    const shareRef = $('#btn-share-ref');
    if (shareRef) {
      shareRef.onclick = async () => {
        const link = `${location.origin}/?ref=${S.user.refCode}`;
        if (navigator.share) { try { await navigator.share({ title: 'AGROTRADE', text: 'Trade commodity prices with me on AGROTRADE:', url: link }); return; } catch (_) {} }
        try { await navigator.clipboard.writeText(link); toast('Invite link copied'); } catch (_) { toast(link); }
      };
    }
    const chatBtn = $('#btn-chat-send');
    if (chatBtn) {
      chatBtn.onclick = sendChat;
      $('#chat-input').addEventListener('keydown', (e) => { if (e.key === 'Enter') sendChat(); });
    }
    const phoneInput = $('#profile-phone');
    if (phoneInput && phoneInput.value === '' && S.user?.phone) phoneInput.value = S.user.phone;
    const sp = $('#btn-save-phone');
    if (sp) sp.onclick = savePhone;
    const nr = $('#btn-notif-read');
    if (nr) nr.onclick = async () => {
      try { await api('notifications/read', 'POST', {}); S.unreadNotif = 0; updateNotifBadge(); loadNotifications(); toast('All notifications marked as read'); }
      catch (e) { toast(e.message, true); }
    };
  }
  const nowMs = Date.now();
  if (S.settingsView === 'kyc' && !S.user?.demo && nowMs - (S._kycAt || 0) > 15000) { S._kycAt = nowMs; renderKycBox(); }
  if (S.settingsView === 'community' && nowMs - (S._commAt || 0) > 5000) { S._commAt = nowMs; loadCommunity(); }
  if (S.settingsView === 'support' && nowMs - (S._supAt || 0) > 5000) { S._supAt = nowMs; loadSupport(); }
  if (S.settingsView === 'notifications' && nowMs - (S._notifAt || 0) > 5000) { S._notifAt = nowMs; loadNotifications(); }
  if (S.settingsView === 'referral' && nowMs - (S._refAt || 0) > 8000) { S._refAt = nowMs; loadReferral(); }
  const notifPhone = $('#profile-phone');
  if (notifPhone && notifPhone.value === '' && S.user?.phone) notifPhone.value = S.user.phone;
  const sessBox = $('#sessions-box');
  if (sessBox && !sessBox.dataset.loaded) {
    sessBox.dataset.loaded = '1';
    api('auth/sessions').then((r) => {
      const bx = $('#sessions-box');
      if (!bx) return;
      setHtml(bx, r.sessions.map((s) => `
        <div class="row" style="font-size:12px">
          <span>${esc(String(s.ua || 'device').slice(0, 44))}<br><span class="muted">${esc(s.ip || 'unknown IP')} \u2022 ${new Date(s.createdAt).toLocaleString()}${s.current ? ' \u2022 <b class="green">this device</b>' : ''}</span></span>
        </div>`).join('<hr class="divider"/>'));
    }).catch(() => { sessBox.textContent = '\u2014'; });
  }
  const btnSo = $('#btn-signout-all');
  if (btnSo && !btnSo.dataset.wired) {
    btnSo.dataset.wired = '1';
    btnSo.onclick = async () => {
      try { const r = await api('auth/sessions/signout-all', 'POST', {}); toast(`Signed out ${r.removed} other device(s)`); S.settingsView = 'security'; renderTab('settings'); }
      catch (e) { toast(e.message, true); }
    };
  }
  const faq = $('#faq-box');
  if (faq && !faq.dataset.wired) {
    faq.dataset.wired = '1';
    faq.innerHTML = FAQ_ITEMS.map((f) => `<div style="margin-bottom:10px"><b style="font-size:13px">${f[0]}</b><div class="muted" style="font-size:12px;margin-top:2px">${f[1]}</div></div>`).join('');
  }
}

function viewWallet(el, isUpdate) {
  const demo = !!S.user?.demo;
  const view = demo ? 'root' : (['deposit', 'withdraw', 'send', 'receive'].includes(S.walletView) ? S.walletView : 'root');
  if (!isUpdate || !el.dataset.tabMatch || el.dataset.wview !== view) {
    el.dataset.tabMatch = '1';
    el.dataset.wview = view;
    if (demo) {
      el.innerHTML = `
      <div class="card risk-note">${ic('flask')} <b>Demo account</b> \u2014 you are trading with practice money. Deposits, withdrawals and ID verification are disabled. Log out and create a real account to trade with actual funds.</div>
      <div class="card">
        <h3>Practice balance</h3>
        <div class="stat-grid"><div class="stat"><div class="v">${fmt(S.user?.paper?.balance || 0)} UGX</div><div class="k">paper money</div></div><div class="stat"><div class="v">${(S.user?.paper?.positions || []).length}</div><div class="k">practice positions</div></div></div>
        <p class="sub" style="margin-top:8px">Your demo trades and PnL are saved \u2014 come back any time with the same nickname.</p>
      </div>
      <div class="card"><h3>My performance</h3><div id="perf-box" class="muted">\u2026</div></div>
      <div class="card"><h3>Portfolio allocation</h3><div id="alloc-box" class="muted">\u2026</div></div>
      <div class="card"><h3>History</h3><div id="tx-list"></div></div>`;
    } else if (view === 'root') {
      el.innerHTML = `
      <div class="bank-card" id="bank-card">
        <div class="row" style="justify-content:space-between;align-items:flex-start">
          <div class="emv-chip" aria-hidden="true"></div>
          <span class="bank-card-brand">AGROTRADE</span>
        </div>
        <div class="bank-balance-row">
          <div>
            <div class="bank-label">Balance</div>
            <div class="bank-balance"><span id="wallet-big-balance">${S.hideBalance ? '\u2022\u2022\u2022\u2022\u2022\u2022' : money(S.user?.balance || 0)}</span></div>
          </div>
          <button id="btn-eye" class="eye-btn" title="Show or hide balance"><svg class="ic" aria-hidden="true"><use href="#i-eye"/></svg></button>
        </div>
        <div class="bank-sub" id="wallet-chip-state">loading wallet\u2026</div>
      </div>
      <div class="row" style="gap:8px;margin-top:10px">
        <button class="btn primary" data-wv="deposit" style="flex:1">Add funds</button>
        <button class="btn ghost" data-wv="send" style="flex:1">Send funds</button>
      </div>
      <div class="card" style="margin-top:10px">
        <h3>Assets</h3>
        <div id="assets-box" class="muted">\u2026</div>
      </div>
      <div class="card"><h3>My performance</h3><div id="perf-box" class="muted">\u2026</div></div>
      <div class="card"><h3>Portfolio allocation</h3><div id="alloc-box" class="muted">\u2026</div></div>
      <div class="card"><h3>History</h3><div id="tx-list"></div></div>`;
      el.querySelectorAll('[data-wv]').forEach((b) => { b.onclick = () => { if (b.dataset.wv === 'deposit') S.depMode = null; if (b.dataset.wv === 'send') S.sendMode = null; S.walletView = b.dataset.wv; renderTab('wallet'); }; });
      const eye = $('#btn-eye');
      if (eye) eye.onclick = () => {
        S.hideBalance = !S.hideBalance;
        localStorage.setItem('agro_hide_balance', S.hideBalance ? '1' : '');
        renderTab('wallet', true);
      };
      loadCryptoAssets();
    } else {
      let body = '';
      if (view === 'deposit' && S.depMode !== 'crypto') {
        body = `
        <div class="card">
          <h3>Add funds</h3>
          <p class="sub">Choose how you want to deposit.</p>
          <div class="tile-grid" style="margin-top:10px">
            <button class="tile" data-dep="internal">
              <b>In-app deposit</b>
              <span class="muted">Receive from another AGROTRADE user \u2014 share your wallet address or QR</span>
            </button>
            <button class="tile" data-dep="external">
              <b>From an external exchange</b>
              <span class="muted">Send USDT from Binance, OKX or any wallet to the AGROTRADE deposit addresses</span>
            </button>
          </div>
        </div>`;
      } else if (view === 'deposit') {
        body = `
        <div class="card">
          <h3>Deposit from an external exchange</h3>
          <p class="sub">Send USDT from Binance, OKX or any wallet to one of the addresses below, then paste the transaction hash (TxID). The watcher verifies it on the blockchain and your account is credited automatically.</p>
          <div id="dep-addr-list" style="margin-top:10px"></div>
          <div class="field" style="margin-top:10px"><label>Which network did you send on?</label><div class="seg" id="dep-asset-seg"></div></div>
          <div class="field"><label>Amount you sent (USD)</label><input id="dep-usd" type="number" step="any" inputmode="decimal" placeholder="50" /></div>
          <div class="field"><label>Transaction hash (TxID)</label><input id="dep-hash" placeholder="paste the full TxID" /></div>
          <div class="muted" id="dep-crypto-note" style="font-size:11px"></div>
          <button id="btn-deposit" class="btn primary">Submit deposit</button>
          <div id="my-deposits" style="margin-top:10px"></div>
        </div>`;
      } else if (view === 'receive') {
        const w0 = (S.user?.wallets || [])[0] || {};
        body = `
        <div class="card">
          <h3>Receive money</h3>
          <p class="sub">Share your AGROTRADE wallet address with another user \u2014 they tap Send, enter this address and the amount, and the money lands in your wallet instantly.</p>
          <div class="field" style="margin-top:10px"><label>Your AGROTRADE wallet address</label><div class="row"><code id="agt-addr" style="font-size:13px;letter-spacing:1px;flex:1">${esc(w0.address || '\u2014')}</code><button id="btn-copy-agt" class="btn small ghost">Copy</button></div></div>
          <div class="field"><label>Scan the QR from another AGROTRADE phone</label><div id="agt-qr" class="qr-box"></div></div>
        </div>`;
      } else if (view === 'withdraw') {
        body = `
        <div class="card">
          <h3>Withdraw</h3>
          <p class="sub">For your security, sending money is confirmed with words from your secret phrase. The operator then pays your USDT on-chain from the Admin Treasury.</p>
          <div class="field" style="margin-top:10px"><label>Asset</label><div class="seg" id="wd-asset-seg"></div></div>
          <div class="field"><label>Your wallet address (must match the network)</label><input id="wd-addr" placeholder="paste your address" style="font-size:12px" /></div>
          <div class="field"><label>Amount (USD)</label><input id="wd-usd" type="number" step="any" inputmode="decimal" placeholder="50" /><div class="muted" style="font-size:11px;margin-top:4px" id="wd-crypto-note"></div></div>
          <button id="btn-withdraw-crypto" class="btn ghost">Continue \u2014 verify with phrase</button>
          <div id="wd-confirm" class="hidden"></div>
          <div id="my-withdrawals" style="margin-top:10px"></div>
        </div>`;
      } else if (view === 'send' && S.sendMode !== 'app') {
        body = `
        <div class="card">
          <h3>Send funds</h3>
          <p class="sub">Choose where the money should go.</p>
          <div class="tile-grid" style="margin-top:10px">
            <button class="tile" data-send="app">
              <b>In-app send</b>
              <span class="muted">Send money to another AGROTRADE user by username, email or AGT address</span>
            </button>
            <button class="tile" data-send="withdraw">
              <b>Withdrawal</b>
              <span class="muted">Cash out \u2014 paid in USDT on-chain to your own wallet address</span>
            </button>
          </div>
        </div>`;
      } else if (view === 'send') {
        body = `
        <div class="card">
          <h3>Send to another user</h3>
          <p class="sub">Send money instantly to any AGROTRADE account \u2014 confirmed with words from your connected wallet's phrase.</p>
          <div class="field" style="margin-top:10px"><label>Recipient username, email or AGT address</label><input id="tr-to" placeholder="@username, their email or AGT\u2026" autocapitalize="none" /></div>
          <div class="field"><label>Amount (${esc(S.user?.currency || 'UGX')})</label><input id="tr-amount" type="number" step="any" inputmode="decimal" placeholder="5000" /><div class="muted" style="font-size:11px;margin-top:4px" id="tr-note"></div></div>
          <button id="btn-transfer" class="btn ghost">Continue \u2014 verify with phrase</button>
          <div id="tr-confirm" class="hidden"></div>
        </div>`;
      }
      el.innerHTML = `<button id="btn-wallet-back" class="btn small ghost">\u2190 Wallet</button>${body}`;
      $('#btn-wallet-back').onclick = () => { S.walletView = 'root'; renderTab('wallet'); };
      const db = $('#btn-deposit');
      if (db) db.onclick = submitDeposit;
      const wb = $('#btn-withdraw-crypto');
      if (wb) wb.onclick = prepareWithdrawal;
      const tb = $('#btn-transfer');
      if (tb) {
        tb.onclick = prepareTransfer;
        $('#tr-amount').addEventListener('input', () => {
          const note = $('#tr-note');
          if (note) note.textContent = Number($('#tr-amount').value || 0) > 0 ? `\u2248 ${fmt(toUgx(Number($('#tr-amount').value)))} UGX` : '';
        });
      }
      const ca = $('#btn-copy-agt');
      if (ca) ca.onclick = async () => {
        const ad = $('#agt-addr');
        try { await navigator.clipboard.writeText(ad.textContent); toast('Wallet address copied'); } catch (_) { toast('Copy failed \u2014 select the address manually', true); }
      };
      const aq = $('#agt-qr');
      const agtAddr = ((S.user?.wallets || [])[0] || {}).address;
      if (aq && agtAddr) {
        try {
          const qr = window.qrcode(0, 'M');
          qr.addData(agtAddr);
          qr.make();
          aq.innerHTML = qr.createSvgTag({ cellSize: 4, margin: 2 });
        } catch (_) { aq.innerHTML = '<span class="muted" style="font-size:11px">QR unavailable \u2014 share the address instead</span>'; }
      }
      if (view === 'deposit') { renderExternalAddresses(); loadCryptoAssets(); }
      if (view === 'withdraw') loadWdCryptoAssets();
      S.depAsset = S.depAsset || null;
    }
  }
  if (!demo) {
    const bb = $('#wallet-big-balance');
    if (bb && S.user) bb.textContent = S.hideBalance ? '\u2022\u2022\u2022\u2022\u2022\u2022' : money(S.user.balance || 0);
    const ab = $('#assets-box');
    if (ab) {
      const cash = S.user?.balance || 0;
      const rows = [`<div class="asset-row"><span class="asset-ic cash">\u20a6</span><span class="asset-name"><b>Cash</b><br><span class="muted" style="font-size:11px">UGX \u2022 trading balance</span></span><span class="asset-amt"><b>${fmt(cash)}</b> ${esc(S.user?.currency || 'UGX')}</span></div>`];
      (S.cryptoAssets || []).forEach((a) => rows.push(`<div class="asset-row"><span class="asset-ic">\u20bf</span><span class="asset-name"><b>USDT ${esc(a.network.split(' ')[0] || a.id.replace('USDT-', ''))}</b><br><span class="muted" style="font-size:11px">${esc(a.network)}</span></span></div>`));
      setHtml(ab, rows.join('') || '<div class="empty">Loading assets\u2026</div>');
    }
    const w0 = (S.user?.wallets || [])[0];
    if (w0) {
      const st = $('#wallet-chip-state');
      if (st) st.textContent = `Main wallet \u2022 @${esc(S.user?.username || '')}`;
      const ad = $('#agt-addr');
      if (ad && w0.address && ad.textContent !== w0.address) ad.textContent = w0.address;
    }
  }
  const perf = S.perf;
  const pb = $('#perf-box');
  if (pb && perf) {
    setHtml(pb, `
      <div class="stat-grid">
        <div class="stat"><div class="v ${perf.pnlTotalUgx >= 0 ? 'green' : 'red'}">${perf.pnlTotalUgx >= 0 ? '+' : ''}${fmt(perf.pnlTotalUgx)}</div><div class="k">Total PnL (UGX)</div></div>
        <div class="stat"><div class="v">${perf.winRatePct}%</div><div class="k">Win rate</div></div>
        <div class="stat"><div class="v">${perf.closedTrades}</div><div class="k">Closed trades</div></div>
        <div class="stat"><div class="v">${fmt(perf.bestUgx)}</div><div class="k">Best trade</div></div>
        <div class="stat"><div class="v">${fmt(perf.worstUgx)}</div><div class="k">Worst trade</div></div>
      </div>`);
  }
  const alloc = $('#alloc-box');
  if (alloc) {
    const PALETTE = ['#22c55e', '#3b82f6', '#f59e0b', '#ef4444', '#a855f7', '#14b8a6'];
    const cash = S.user?.demo ? (S.user?.paper?.balance || 0) : (S.user?.balance || 0);
    const pos = S.user?.demo ? (S.user?.paper?.positions || []) : (S.user?.positions || []);
    const parts = cash > 0 ? [{ label: 'Cash', value: cash, color: PALETTE[0] }] : [];
    pos.forEach((p) => {
      if (!p.pair || !p.qtyBase || p.qtyBase <= 0) return;
      const mm = S.markets.find((x) => x.id === p.pair);
      const val = p.qtyBase * (mm ? mm.priceUgx : (p.entryUgx || 0));
      if (val <= 0) return;
      const ex = parts.find((x) => x.label === p.pair);
      if (ex) ex.value += val;
      else parts.push({ label: p.pair, value: val, color: PALETTE[parts.length % PALETTE.length] });
    });
    const total = parts.reduce((a, x) => a + x.value, 0);
    if (total <= 0) setHtml(alloc, '<div class="empty">No funds or positions yet</div>');
    else {
      const C = 2 * Math.PI * 48;
      let off = 0;
      const segs = parts.map((x) => {
        const frac = x.value / total;
        const seg = `<circle r="48" cx="60" cy="60" fill="none" stroke="${x.color}" stroke-width="16" stroke-dasharray="${(frac * C).toFixed(2)} ${C.toFixed(2)}" stroke-dashoffset="${(-off * C).toFixed(2)}" transform="rotate(-90 60 60)"/>`;
        off += frac;
        return seg;
      }).join('');
      setHtml(alloc, `
        <div class="row" style="align-items:center;gap:14px">
          <svg width="120" height="120" viewBox="0 0 120 120" style="flex:none">${segs}</svg>
          <div style="flex:1;font-size:13px">${parts.map((x) => `<div class="row"><span><span style="display:inline-block;width:10px;height:10px;border-radius:2px;background:${x.color};margin-right:6px"></span>${esc(x.label)}</span><span>${((x.value / total) * 100).toFixed(1)}% \u2022 ${fmt(x.value)}</span></div>`).join('')}</div>
        </div>`);
    }
  }
  const tx = $('#tx-list');
  if (tx) {
    const txs = (S.user?.txs || []).slice(0, 30);
    if (!txs.length) setHtml(tx, '<div class="empty">No transactions yet</div>');
    else {
      const TX_ICONS = { shock_close: 'bolt', trade_open: 'swap', trade_close: 'swap', deposit: 'deposit', withdraw_pending: 'withdraw', lp_add: 'drop', lp_remove: 'drop', vault_join: 'vault', vault_leave: 'vault', protect_buy: 'shield', protect_payout: 'shield' };
      setHtml(tx, txs.map((t) => {
        const isPaper = (t.meta && t.meta.paper) || t.type === 'paper_close' || t.type === 'paper_auto';
        const icon = isPaper ? ic('flask') : (TX_ICONS[t.type] ? ic(TX_ICONS[t.type]) : '');
        if (isPaper) return `
      <div class="row" style="font-size:13px;opacity:.75">
        <span>${icon} ${esc(t.note || t.type)}<br><span class="muted" style="font-size:11px">${new Date(t.t).toLocaleString()} \u2022 practice money, not real funds</span></span>
        <span class="muted">${ic('flask')} paper</span>
      </div>`;
        return `
      <div class="row" style="font-size:13px">
        <span>${icon} ${esc(t.note || t.type)}<br><span class="muted" style="font-size:11px">${new Date(t.t).toLocaleString()}</span></span>
        <span class="${t.amount >= 0 ? 'green' : 'red'}">${t.amount >= 0 ? '+' : ''}${money(t.amount)}</span>
      </div>`;
      }).join('<hr class="divider" />'));
    }
  }
  const deps = $('#my-deposits');
  if (deps) {
    api('deposits').then((r) => {
      setHtml(deps, r.deposits.slice(0, 5).map((d) => `
        <div class="row" style="font-size:13px">
          <span>${money(d.amount)} \u2022 ${d.network} \u2022 <code>${esc(d.txId)}</code></span>
          <span class="badge ${d.status}">${d.status}</span>
        </div>`).join(''));
    }).catch(() => {});
  }
  const wds = $('#my-withdrawals');
  if (wds) {
    api('withdrawals').then((r) => {
      setHtml(wds, r.withdrawals.slice(0, 5).map((w) => `
        <div class="row" style="font-size:13px">
          <span>${w.method === 'crypto' ? `\u20bf ${w.asset} ($${w.amountUsd}) \u2192 <code style="font-size:11px">${esc(String(w.address).slice(0, 12))}\u2026</code>${w.txId ? ` <a class="link" href="${esc(w.explorer || '#')}" target="_blank" rel="noopener">tx \u2197</a>` : ''}` : `${money(w.amount)} \u2192 ${esc(w.phone)}`}</span>
          <span class="badge ${w.status}">${w.status}</span>
        </div>`).join(''));
    }).catch(() => {});
  }
  const depCur = cur();
  document.querySelectorAll('.dep-cur, .wd-cur').forEach((x) => { x.textContent = depCur; });
  const depHint = $('#dep-hint'), depAmt = $('#dep-amount');
  if (depHint && depAmt) depHint.textContent = depAmt.value ? `\u2248 ${fmt(toUgx(Number(depAmt.value)))} UGX` : '';
  const wdHint = $('#wd-hint'), wdAmt = $('#wd-amount');
  if (wdHint && wdAmt) wdHint.textContent = wdAmt.value ? `\u2248 ${fmt(toUgx(Number(wdAmt.value)))} UGX` : '';
}


async function loadCommunity() {
  const list = $('#community-list');
  if (!list) return;
  try {
    const r = await api('community');
    if (!$('#community-list')) return;
    setHtml(list, r.messages.length ? r.messages.map((m) => `
      <div class="row" style="font-size:12px;align-items:flex-start">
        <span><b>@${esc(m.username)}</b> <span class="muted" style="font-size:10px">${new Date(m.t).toLocaleString()}</span><br>${esc(m.text)}</span>
        ${S.user?.role === 'admin' ? `<button class="btn small ghost" data-delmsg="${esc(m.id)}" title="Delete message">${ic('x')}</button>` : ''}
      </div>`).join('<hr class="divider"/>') : '<p class="sub muted">No messages yet — start the conversation.</p>');
    list.onclick = async (e) => {
      const b = e.target.closest('[data-delmsg]');
      if (!b) return;
      try { await api(`community/${b.dataset.delmsg}`, 'DELETE'); loadCommunity(); } catch (err) { toast(err.message, true); }
    };
  } catch (_) { /* ignore */ }
}

async function sendChat() {
  const inp = $('#chat-input');
  const text = inp ? inp.value.trim() : '';
  if (!text) return;
  try {
    await api('community', 'POST', { text });
    if (inp) inp.value = '';
    loadCommunity();
  } catch (e) { toast(e.message, true); }
}

async function loadSupport() {
  const box = $('#support-box');
  if (!box) return;
  try {
    const r = await api('support');
    if (!$('#support-box')) return;
    if (!r.tickets.length) {
      setHtml(box, '<p class="sub muted">No support requests yet.</p>');
    } else {
      setHtml(box, r.tickets.map((t) => {
        const last = t.messages[t.messages.length - 1] || {};
        return `
        <div class="row" style="font-size:13px;align-items:flex-start;cursor:pointer" data-ticket="${esc(t.id)}">
          <span><b>${esc(t.subject)}</b>${r.isAdmin ? ` <span class="muted" style="font-size:11px">from @${esc(t.username)}</span>` : ''}<br><span class="muted" style="font-size:11px">${last.by === 'admin' ? ic('phone') : ic('user')} ${esc(String(last.text || '').slice(0, 60))}${String(last.text || '').length > 60 ? '…' : ''}</span></span>
          <span class="badge ${t.status === 'open' ? 'pending' : ''}">${t.status}</span>
        </div>`;
      }).join('<hr class="divider"/>'));
    }
    box.onclick = (e) => {
      const row = e.target.closest('[data-ticket]');
      const nb = e.target.closest('#btn-support-new');
      if (row) {
        const t = r.tickets.find((x) => x.id === row.dataset.ticket);
        if (t) renderSupportThread(t, r.isAdmin);
      } else if (nb) {
        renderSupportNew();
      }
    };
    if (!$('#btn-support-new')) {
      const btn = document.createElement('button');
      btn.id = 'btn-support-new';
      btn.className = 'btn small ghost';
      btn.style.marginTop = '8px';
      btn.textContent = '＋ New support request';
      box.appendChild(btn);
    }
  } catch (_) { /* ignore */ }
}

function renderSupportNew() {
  const box = $('#support-box');
  if (!box) return;
  setHtml(box, `
    <div class="field"><label>Subject</label><input id="sup-subject" placeholder="e.g. My deposit was not credited" maxlength="120" /></div>
    <div class="field"><label>Describe the problem</label><input id="sup-text" placeholder="what happened, when, amounts involved" maxlength="1000" /></div>
    <div id="sup-error" class="error"></div>
    <div class="row" style="gap:6px;margin-top:6px"><button id="btn-sup-send" class="btn small primary">Send request</button><button id="btn-sup-back" class="btn small ghost">Back</button></div>`);
  $('#btn-sup-back').onclick = () => loadSupport();
  $('#btn-sup-send').onclick = async () => {
    const se = $('#sup-error');
    if (se) se.textContent = '';
    try {
      await api('support', 'POST', { subject: $('#sup-subject').value.trim(), text: $('#sup-text').value.trim() });
      toast('Support request sent — check Settings for the answer');
      loadSupport();
    } catch (e) { if (se) se.textContent = e.message; }
  };
}

function renderSupportThread(t, isAdmin) {
  const box = $('#support-box');
  if (!box) return;
  setHtml(box, `
    <button id="btn-sup-back" class="back-choice">← All requests</button>
    <div class="row" style="font-size:13px;margin-top:8px"><b>${esc(t.subject)}</b><span class="badge ${t.status === 'open' ? 'pending' : ''}">${t.status}</span></div>
    <div style="margin-top:8px">${t.messages.map((m) => `
      <div class="row" style="font-size:12px;align-items:flex-start"><span>${m.by === 'admin' ? `${ic('phone')} <b>Support</b>` : `${ic('user')} <b>@${esc(t.username)}</b>`} <span class="muted" style="font-size:10px">${new Date(m.t).toLocaleString()}</span><br>${esc(m.text)}</span></div>`).join('<hr class="divider"/>')}</div>
    ${t.status === 'closed' ? '<p class="sub muted" style="margin-top:8px">This request is closed. Open a new one if you still need help.</p>' : `
    <div class="field" style="margin-top:8px"><input id="sup-reply" placeholder="Write a reply…" maxlength="1000" /></div>
    <div class="row" style="gap:6px">${isAdmin ? '<button id="btn-sup-close" class="btn small ghost">Close request</button>' : ''}<button id="btn-sup-reply" class="btn small primary">Reply</button></div>`}
  `);
  $('#btn-sup-back').onclick = () => loadSupport();
  const replyBtn = $('#btn-sup-reply');
  if (replyBtn) replyBtn.onclick = async () => {
    try {
      await api(`support/${t.id}`, 'POST', { text: $('#sup-reply').value.trim() });
      t.messages.push({ by: isAdmin ? 'admin' : 'user', text: $('#sup-reply').value.trim(), t: Date.now() });
      renderSupportThread(t, isAdmin);
      toast('Reply sent');
    } catch (e) { toast(e.message, true); }
  };
  const closeBtn = $('#btn-sup-close');
  if (closeBtn) closeBtn.onclick = async () => {
    try {
      await api(`support/${t.id}/close`, 'POST', {});
      toast('Support request closed');
      loadSupport();
    } catch (e) { toast(e.message, true); }
  };
}

function renderKycBox() {
  const box = $('#kyc-box');
  if (!box) return;
  api('kyc').then((info) => {
    if (!$('#kyc-box')) return;
    const limits = info.kycLevel ? '5,000,000 UGX/day deposits • 5,000,000 UGX/day withdrawals' : '50,000 UGX/day deposits • 20,000 UGX/day withdrawals';
    const k = info.kyc || {};
    if (info.kycLevel >= 1 && k.status === 'approved') {
      setHtml(box, `<p class="sub green"><svg class="ic" style="width:14px;height:14px;vertical-align:-3px" aria-hidden="true"><use href="#i-check"/></svg> Verified — ${esc(limits)}${k.botNotes ? `<br><span class="muted" style="font-size:11px">${ic('bot')} ${esc(k.botNotes.join(' • '))}</span>` : ''}</p>`);
      return;
    }
    if (info.requirePayment) {
      setHtml(box, `<p class="sub red"><svg class="ic" style="width:14px;height:14px;vertical-align:-3px" aria-hidden="true"><use href="#i-x"/></svg> Liveness failed ${info.maxAttempts} times — the verification bots rejected your attempts.</p>
        <p class="sub">Pay the <b>${fmt(info.retryFeeUgx)} UGX</b> re-verification fee from your balance if you want to verify again.</p>
        <button id="btn-kyc-pay" class="btn small primary">Pay ${fmt(info.retryFeeUgx)} UGX &amp; retry verification</button>`);
      $('#btn-kyc-pay').onclick = payKycRetry;
      return;
    }
    if (k.status === 'pending' && k.liveness === 'passed') {
      setHtml(box, `<p class="sub">${ic('bot')} Liveness check passed — the bots compared your face with your ${esc(k.docLabel || 'document')}. ${ic('clock')} Awaiting final operator approval. Limits: ${esc(limits)}.</p>`);
      return;
    }
    if (k.status === 'pending' && info.challenge) {
      setHtml(box, `<p class="sub">${ic('bot')} <b>Bot liveness check</b> — into the camera, please: <b>${esc(info.challenge.action)}</b>, then capture your selfie.</p>
        <div class="field" style="margin-top:8px"><label>Selfie (front camera)</label><input id="kyc-selfie" type="file" accept="image/*" capture="user" /></div>
        <button id="btn-kyc-selfie" class="btn small primary">Run liveness check</button>
        <div class="muted" style="font-size:11px;margin-top:4px">Attempt ${(info.attempts || 0) + 1} of ${info.maxAttempts} — failed attempts count toward the limit.</div>`);
      $('#btn-kyc-selfie').onclick = submitSelfie;
      return;
    }
    const docSeg = `
      <div class="field" style="margin-top:8px"><label>Document type</label>
        <div class="seg" id="kyc-doc-seg"><button data-doc="national_id" class="${(S.kycDoc || 'national_id') === 'national_id' ? 'active' : ''}">${ic('id')} National ID</button><button data-doc="passport" class="${S.kycDoc === 'passport' ? 'active' : ''}">${ic('globe')} Passport</button></div>
      </div>`;
    const failNote = k.status === 'rejected' && k.liveness === 'failed'
      ? `<p class="sub red"><svg class="ic" style="width:14px;height:14px;vertical-align:-3px" aria-hidden="true"><use href="#i-x"/></svg> Liveness failed: ${esc(k.livenessReason || 'rejected by the bots')}. ${Math.max(0, info.maxAttempts - info.attempts)} free attempts left.</p>`
      : `<p class="sub">Current limits: ${esc(limits)}. Verify to raise them — the bots run a live face check against your document.</p>`;
    setHtml(box, `${failNote}
      ${docSeg}
      <div class="field" style="margin-top:8px"><label>Full name (as on document)</label><input id="kyc-name" /></div>
      <div class="field"><label>${S.kycDoc === 'passport' ? 'Passport' : 'National ID'} number</label><input id="kyc-id" /></div>
      <div class="field"><label>Phone for SMS (with country code)</label><input id="kyc-phone" inputmode="tel" placeholder="25677xxxxxxx" /></div>
      <button id="btn-kyc" class="btn small primary">Submit document → liveness check</button>`);
    box.querySelectorAll('#kyc-doc-seg button').forEach((b) => {
      b.onclick = () => { S.kycDoc = b.dataset.doc; renderKycBox(); };
    });
    $('#btn-kyc').onclick = submitKyc;
  }).catch(() => {
    if (!$('#kyc-box')) return;
    setHtml(box, '<p class="sub red">Verification panel could not load — pull down to refresh, then open Settings again.</p>');
  });
}

async function submitKyc() {
  try {
    const r = await api('kyc', 'POST', {
      fullName: $('#kyc-name').value.trim(),
      idNumber: $('#kyc-id').value.trim(),
      docType: S.kycDoc || 'national_id',
      phone: ($('#kyc-phone') ? $('#kyc-phone').value.trim() : ''),
    });
    S.kycChallenge = r.liveness;
    toast('Document submitted — now complete the bot liveness check');
    refreshMe();
  } catch (e) { toast(e.message, true); }
}

async function submitSelfie() {
  const inp = $('#kyc-selfie');
  const f = inp && inp.files && inp.files[0];
  if (!f) return toast('Capture the selfie first', true);
  try {
    const dataUrl = await new Promise((res, rej) => {
      const fr = new FileReader();
      fr.onload = () => res(fr.result);
      fr.onerror = () => rej(new Error('Could not read the photo'));
      fr.readAsDataURL(f);
    });
    const r = await api('kyc/liveness', 'POST', { selfie: dataUrl });
    const lv = r.liveness || {};
    if (lv.passed) toast('Liveness passed — the operator now does the final approval');
    else if (lv.requirePayment) toast(`Liveness failed: ${lv.reason || 'rejected'}. Pay the re-verification fee to try again`, true);
    else if (lv.resubmit) toast(lv.error || 'Liveness check expired — submit your document again', true);
    else toast(`Liveness failed: ${lv.reason || 'rejected'}. ${lv.attemptsLeft} attempt(s) left`, true);
    refreshMe();
  } catch (e) { toast(e.message, true); }
}

async function payKycRetry() {
  try {
    await api('kyc/pay-retry', 'POST', {});
    toast('Re-verification fee paid — you can submit your document again');
    refreshMe();
  } catch (e) { toast(e.message, true); }
}

async function loadReferral() {
  const code = $('#ref-code');
  if (code && S.user) code.textContent = S.user.refCode || '\u2014';
  const xpEl = $('#ref-xp');
  if (xpEl && S.user) xpEl.textContent = `${fmt(S.user.xp || 0)} XP`;
  const cnt = $('#ref-count');
  if (cnt && S.user) cnt.textContent = String(S.user.refCount || 0);
  const linkEl = $('#ref-link');
  if (linkEl && S.user) linkEl.textContent = `${location.origin}/?ref=${S.user.refCode}`;
  const lb = $('#xp-leader-list');
  if (!lb) return;
  try {
    const r = await api('referral/leaderboard');
    setHtml(lb, r.leaders.length
      ? r.leaders.map((l, i) => `<div class="row" style="font-size:13px"><span><span class="rank${i === 0 ? ' rank-gold' : ''}">${i + 1}</span> ${esc(l.username)}${l.refCount ? ` <span class="muted" style="font-size:11px">\u2022 ${l.refCount} invited</span>` : ''}</span><b class="green">${fmt(l.xp)} XP</b></div>`).join('<hr class="divider"/>')
      : '<div class="empty">No XP earned yet \u2014 invite a friend to top the board</div>');
  } catch (_) { lb.textContent = '\u2014'; }
}

async function savePhone() {
  try {
    await api('profile', 'POST', { phone: $('#profile-phone').value.trim() });
    toast('Phone saved — SMS notifications enabled');
    refreshMe();
  } catch (e) { toast(e.message, true); }
}

function updateNotifBadge() {
  const b = $('#notif-badge');
  if (!b) return;
  const n = S.unreadNotif || 0;
  b.textContent = n > 99 ? '99+' : String(n);
  b.classList.toggle('hidden', n === 0);
}

async function loadNotifications() {
  try {
    const r = await api('notifications');
    S.unreadNotif = r.unread || 0;
    updateNotifBadge();
    const box = $('#notif-list');
    if (!box) return;
    if (!r.notifications.length) {
      setHtml(box, '<div class="empty">No notifications yet — deposits, withdrawals, transfers, price alerts and market events will show up here.</div>');
      return;
    }
    setHtml(box, r.notifications.map((n) => `
      <div class="row" style="font-size:12px;align-items:flex-start">
        <span>${n.t ? new Date(n.t).toLocaleString() : ''}<br><span class="muted">${esc(n.message)}</span></span>
      </div>`).join('<hr class="divider"/>'));
  } catch (_) { /* notifications endpoint not available */ }
}

function renderExternalAddresses() {
  const list = $('#dep-addr-list');
  if (!list) return;
  const assets = S.cryptoAssets || [];
  if (!assets.length) {
    list.innerHTML = '<button id="dep-addr-retry" class="btn small ghost">Load deposit addresses</button><span class="muted" style="font-size:11px;margin-left:8px">Fetching the AGROTRADE addresses\u2026</span>';
    const rb = $('#dep-addr-retry');
    if (rb) rb.onclick = () => loadCryptoAssets();
    return;
  }
  list.innerHTML = assets.map((a) => `
    <div class="dep-net" style="border:1px solid var(--line);border-radius:10px;padding:10px;margin-bottom:8px">
      <div class="row" style="justify-content:space-between;align-items:center">
        <b style="font-size:13px">USDT \u2022 ${esc(a.network)}</b>
        <button class="btn small ghost" data-copy="${a.id}">Copy</button>
      </div>
      <code style="display:block;font-size:11px;word-break:break-all;margin-top:6px">${esc(a.address)}</code>
      <div class="qr-box" data-qrbox="${a.id}" style="margin-top:8px"></div>
      <button class="btn small ghost" data-qr="${a.id}" style="margin-top:6px">\u2b07 Download QR code</button>
      <div class="muted" style="font-size:11px;margin-top:4px">${a.auto ? 'Auto-verified on-chain by the watcher' : 'Verified by the operator'}</div>
    </div>`).join('');
  assets.forEach((a) => {
    const cb = list.querySelector(`[data-copy="${a.id}"]`);
    if (cb) cb.onclick = async () => {
      try { await navigator.clipboard.writeText(a.address); toast(`${a.network} address copied`); } catch (_) { toast('Copy failed \u2014 select the address manually', true); }
    };
    const box = list.querySelector(`[data-qrbox="${a.id}"]`);
    const btn = list.querySelector(`[data-qr="${a.id}"]`);
    let qr = null;
    try { qr = window.qrcode(0, 'M'); qr.addData(a.address); qr.make(); } catch (_) {}
    if (box) box.innerHTML = qr ? qr.createSvgTag({ cellSize: 3, margin: 2 }) : '<span class="muted" style="font-size:11px">QR unavailable \u2014 copy the address instead</span>';
    if (btn) btn.onclick = qr ? () => {
      const link = document.createElement('a');
      link.href = qr.createDataURL(10, 4);
      link.download = `agrotrade-deposit-${a.id}.gif`;
      link.click();
      toast('QR code downloaded \u2014 open it and scan from another screen');
    } : () => toast('QR unavailable \u2014 copy the address instead', true);
  });
}

async function loadCryptoAssets() {
  try {
    const r = await api('wallets');
    S.cryptoAssets = r.assets || [];
    S.usdUgx = r.usdUgx;
    renderExternalAddresses();
    const seg = $('#dep-asset-seg');
    if (!seg) return;
    if (!S.cryptoAssets.length) {
      seg.innerHTML = '<span class="muted">No crypto assets accepted yet</span>';
      return;
    }
    if (!S.depAsset || !S.cryptoAssets.some((a) => a.id === S.depAsset)) S.depAsset = S.cryptoAssets[0].id;
    seg.innerHTML = S.cryptoAssets.map((a) => `<button data-asset="${a.id}" class="${a.id === S.depAsset ? 'active' : ''}">${a.id.replace('USDT-', 'USDT ')}</button>`).join('');
    seg.querySelectorAll('[data-asset]').forEach((b) => {
      b.onclick = () => { S.depAsset = b.dataset.asset; loadCryptoAssets(); };
    });
    const noteEl = $('#dep-crypto-note');
    const usdEl = $('#dep-usd');
    const updNote = () => { if (noteEl) noteEl.textContent = S.usdUgx ? `\u2248 ${fmt(Number(usdEl && usdEl.value || 0) * S.usdUgx)} UGX at today's rate (${Number(S.usdUgx).toFixed(0)}/USD) \u2014 credited in UGX` : ''; };
    updNote();
    if (usdEl) usdEl.oninput = updNote;
  } catch (e) { renderExternalAddresses(); }
}

async function loadWdCryptoAssets() {
  try {
    const r = await api('wallets');
    S.cryptoAssets = r.assets || [];
    S.usdUgx = r.usdUgx;
    const seg = $('#wd-asset-seg');
    if (!seg) return;
    if (!S.cryptoAssets.length) {
      seg.innerHTML = '<span class="muted">No crypto assets available for payouts yet</span>';
      return;
    }
    if (!S.wdAsset || !S.cryptoAssets.some((a) => a.id === S.wdAsset)) S.wdAsset = S.cryptoAssets[0].id;
    seg.innerHTML = S.cryptoAssets.map((a) => `<button data-wasset="${a.id}" class="${a.id === S.wdAsset ? 'active' : ''}">${a.id.replace('USDT-', 'USDT ')}</button>`).join('');
    seg.querySelectorAll('[data-wasset]').forEach((b) => {
      b.onclick = () => { S.wdAsset = b.dataset.wasset; loadWdCryptoAssets(); };
    });
    const a = S.cryptoAssets.find((x) => x.id === S.wdAsset);
    const upd = () => {
      const usd = Number($('#wd-usd').value || 0);
      $('#wd-crypto-note').textContent = S.usdUgx ? `≈ ${fmt(usd * S.usdUgx)} UGX — 1% network fee, you receive ≈ ${fmt(usd * S.usdUgx * 0.99)} UGX in ${a.id.replace('USDT-', 'USDT ')}` : '';
    };
    upd();
    $('#wd-usd').oninput = upd;
  } catch (e) { /* wallets endpoint not available */ }
}

async function submitDeposit() {
  const asset = S.depAsset;
  const amountUsd = Number($('#dep-usd').value);
  const txHash = $('#dep-hash').value.trim();
  if (!asset) return toast('Choose an asset', true);
  if (!(amountUsd >= 5)) return toast('Minimum crypto deposit is 5 USD', true);
  if (txHash.length < 10) return toast('Paste the full transaction hash (TxID)', true);
  try {
    const r = await api('deposits', 'POST', { method: 'crypto', asset, amountUsd, txHash });
    toast('Deposit submitted — the watcher verifies it on-chain and credits your account automatically');
    $('#dep-usd').value = ''; $('#dep-hash').value = '';
    renderTab('wallet', true);
  } catch (e) { toast(e.message, true); }
}

async function prepareTransfer() {
  const to = $('#tr-to').value.trim();
  const amount = Number($('#tr-amount').value || 0);
  const errNote = $('#tr-note');
  if (!to) { if (errNote) errNote.textContent = 'Enter the recipient username, email or AGT address'; return; }
  if (!(amount > 0)) { if (errNote) errNote.textContent = 'Enter an amount to send'; return; }
  const amountUgx = Math.round(toUgx(amount));
  try {
    const r = await api(`mywallets/${S.user.activeWalletId}/challenge`, 'POST', {});
    const conf = $('#tr-confirm');
    if (!conf) return;
    conf.classList.remove('hidden');
    setHtml(conf, `
      <div class="risk-note" style="margin-top:8px">${ic('lock')} Sending <b>${fmt(amountUgx)} UGX</b> to <b>${esc(to)}</b>. Enter these ${r.positions.length} words from your <b>${esc(r.walletName)}</b> phrase to confirm:</div>
      ${r.positions.map((p, i) => `<div class="field"><label>Word #${p}</label><input id="tr-word-${i}" autocomplete="off" autocapitalize="none" placeholder="word ${p} of your phrase" /></div>`).join('')}
      <div id="tr-error" class="error"></div>
      <button id="btn-tr-confirm" class="btn primary" style="margin-top:0">Confirm &amp; send</button>`);
    $('#btn-tr-confirm').onclick = async () => {
      const words = r.positions.map((_, i) => $(`#tr-word-${i}`).value);
      const te = $('#tr-error');
      if (te) te.textContent = '';
      try {
        const rr = await api('transfer', 'POST', { to, amountUgx, challengeId: r.challengeId, words });
        setHtml(conf, `<p class="sub green">${ic('check')} Money sent.</p>`);
        toast(`Sent ${fmt(rr.amount)} UGX to ${to}`);
        $('#tr-to').value = '';
        $('#tr-amount').value = '';
        refreshMe();
      } catch (e) { if (te) te.textContent = e.message; }
    };
  } catch (e) {
    if (errNote) errNote.textContent = e.message;
  }
}

async function prepareWithdrawal() {
  const asset = S.wdAsset;
  const address = $('#wd-addr').value.trim();
  const amountUsd = Number($('#wd-usd').value);
  if (!asset) return toast('Choose an asset', true);
  if (address.length < 20) return toast('Paste your wallet address', true);
  if (!(amountUsd >= 10)) return toast('Minimum crypto withdrawal is 10 USD', true);
  try {
    const r = await api('withdrawals/prepare', 'POST', { method: 'crypto', asset, address, amountUsd });
    S.wdTxn = { txnId: r.txnId, crypto: true };
    showWdConfirm(r, `sending ${amountUsd} USD in ${asset} to <code style="font-size:11px">${esc(address)}</code>`);
  } catch (e) { toast(e.message, true); }
}

function showWdConfirm(r, descHtml) {
  const conf = $('#wd-confirm');
  conf.classList.remove('hidden');
  conf.innerHTML = `
    <hr class="divider" />
    <h3 style="font-size:14px">Confirm ${descHtml}</h3>
    <p class="muted" style="font-size:12px;margin:6px 0 10px">Enter these words from your secret phrase, in this order:</p>
    ${r.positions.map((p, i) => `<div class="field"><label>Word #${p}</label><input id="wd-word-${i}" autocomplete="off" autocapitalize="none" placeholder="word ${p}" /></div>`).join('')}
    <div id="wd-error" class="error"></div>
    <div class="row">
      <button id="btn-wd-confirm" class="btn primary" style="margin-top:0">Confirm &amp; submit</button>
      <button id="btn-wd-cancel" class="btn ghost" style="margin-top:0">Cancel</button>
    </div>`;
  $('#btn-wd-confirm').onclick = confirmWithdrawal;
  $('#btn-wd-cancel').onclick = () => { conf.classList.add('hidden'); conf.innerHTML = ''; };
  conf.scrollIntoView({ behavior: 'smooth' });
}

async function confirmWithdrawal() {
  const r0 = S.wdTxn;
  if (!r0) return;
  const positions = [...$('#wd-confirm').querySelectorAll('input')].filter((i) => i.id.startsWith('wd-word-'));
  const words = positions.map((i) => i.value);
  $('#wd-error') && ($('#wd-error').textContent = '');
  try {
    await api('withdrawals/confirm', 'POST', { txnId: r0.txnId, words });
    toast('Withdrawal submitted — the operator will pay you shortly');
    S.wdTxn = null;
    const conf = $('#wd-confirm');
    conf.classList.add('hidden');
    conf.innerHTML = '';
    $('#wd-addr').value = ''; $('#wd-usd').value = '';
    refreshMe();
  } catch (e) {
    const err = $('#wd-error');
    if (err) err.textContent = e.message;
    else toast(e.message, true);
  }
}

/* ================= ADMIN (Watchtower) ================= */

function viewAdmin(el, isUpdate) {
  if (!isUpdate || !el.dataset.tabMatch) {
    el.innerHTML = `
      <div class="card"><h3><svg class="ic" aria-hidden="true"><use href="#i-shield"/></svg> Watchtower</h3><div id="wt-stats" class="stat-grid"></div><div id="wt-markets" style="margin-top:12px"></div></div>
      <div class="card"><h3>Market control</h3>
        <div class="row"><span>Market status</span><button id="btn-pause" class="btn small ghost">…</button></div>
        <div class="row" style="margin-top:8px"><span>Market-making bots</span><button id="btn-bots" class="btn small ghost">…</button></div>
        <div class="row" style="margin-top:8px"><span>Fund bots (UGX)</span>
          <span><input id="bot-fund" type="number" placeholder="5000000" style="width:130px" /><button id="btn-fund-bots" class="btn small primary">Fund</button></span>
        </div>
        <div class="row" style="margin-top:8px"><span>Fund treasury (UGX)</span>
          <span><input id="trs-fund" type="number" placeholder="10000000" style="width:130px" /><button id="btn-fund-treasury" class="btn small primary">Fund</button></span>
        </div>
        <div class="row" style="margin-top:8px"><span>Trading hours — Mon 00:00 → Sat 00:00 EAT</span><button id="btn-hours" class="btn small ghost">…</button></div>
      </div>
      <div class="card"><h3>Reference prices — oracle (UGX)</h3><p class="sub">The house may drift max ±15% around these operator-set reference prices.</p><div id="seed-list"></div><button id="btn-seed" class="btn primary">Apply reference prices</button></div>
      <div class="card"><h3>${ic('globe')} World price feed</h3><p class="sub">Reference prices update automatically from real world futures (corn, coffee, soybeans, rice) converted to UGX. A local calibration factor keeps Ugandan farmgate levels, and the demand/supply engine still moves prices inside ±15% of the reference.</p><div id="feed-status" class="muted" style="font-size:13px"></div>
        <div class="row" style="margin-top:8px"><span>Automatic updates</span><button id="btn-feed-toggle" class="btn small ghost">…</button></div>
        <div class="row" style="margin-top:8px"><span>Poll interval (ms, min 2000)</span>
          <span><input id="feed-poll" type="number" min="2000" step="500" style="width:110px" /><button id="btn-feed-poll" class="btn small primary">Set</button></span>
        </div>
      </div>
      <div class="card"><h3>₿ Crypto deposit wallets</h3><p class="sub">Receiving addresses for BNB Chain (BEP20), X Layer and Solana are built in — users send USDT here and submit the TxID; you verify and approve each deposit in Watchtower.</p><div id="admin-wallets"></div><button id="btn-save-wallets" class="btn primary" style="margin-top:8px">Save addresses</button><div id="autopay-status" class="muted" style="font-size:11px;margin-top:8px"></div></div>
      <div class="card"><h3>Pending deposits</h3><div id="admin-deposits"></div></div>
      <div class="card"><h3>Pending withdrawals</h3><div id="admin-withdrawals"></div></div>
      <div class="card"><h3>ID verifications (KYC)</h3><div id="admin-kyc"></div></div>
      <div class="card"><h3>Recent users — country &amp; location check</h3><div id="wt-users"></div></div>
      <div class="card"><h3>Admin audit log</h3><div id="wt-audit"></div></div>
      <div class="card"><h3>SMS notifications (recent)</h3><div id="wt-notifs"></div></div>`;
    el.dataset.tabMatch = '1';
    $('#btn-pause').onclick = async () => {
      try { const r = await api('admin/pause', 'POST', { paused: !S.paused }); S.paused = r.paused; toast(r.paused ? 'Market paused' : 'Market resumed'); refreshMarkets(); viewAdmin(el, true); }
      catch (e) { toast(e.message, true); }
    };
    $('#btn-bots').onclick = async () => {
      try { const r = await api('admin/bots', 'POST', { enabled: !S.adminBots?.enabled }); S.adminBots = r.bots; toast(r.bots.enabled ? 'Bots ON' : 'Bots OFF'); viewAdmin(el, true); }
      catch (e) { toast(e.message, true); }
    };
    $('#btn-fund-bots').onclick = async () => {
      try { const r = await api('admin/bots', 'POST', { fundUgx: Number($('#bot-fund').value) }); S.adminBots = r.bots; toast('Bots funded'); viewAdmin(el, true); }
      catch (e) { toast(e.message, true); }
    };
    $('#btn-fund-treasury').onclick = async () => {
      try { const r = await api('admin/treasury', 'POST', { fundUgx: Number($('#trs-fund').value) }); S.adminTreasury = r.treasury; toast('Treasury funded'); viewAdmin(el, true); }
      catch (e) { toast(e.message, true); }
    };
    $('#btn-seed').onclick = async () => {
      const prices = {};
      el.querySelectorAll('[data-seed]').forEach((i) => { if (Number(i.value) > 0) prices[i.dataset.seed] = Number(i.value); });
      try { await api('admin/seed', 'POST', { prices }); toast('Prices seeded'); refreshMarkets(); }
      catch (e) { toast(e.message, true); }
    };
    $('#btn-hours').onclick = async () => {
      const force = (S.marketHours && S.marketHours.force === 'open') ? '' : 'open';
      try {
        const r = await api('admin/markethours', 'POST', { force });
        S.marketHours = r.marketHours;
        toast(force === 'open' ? 'Market forced open (overrides schedule)' : 'Back to schedule: Mon 00:00 – Sat 00:00 EAT');
        refreshMarkets();
      } catch (e) { toast(e.message, true); }
    };
    $('#btn-feed-toggle').onclick = async () => {
      try {
        const r = await api('admin/autoprices', 'POST', { enabled: !(S.feedState && S.feedState.enabled) });
        S.feedState = r.priceFeed; toast(r.priceFeed.enabled ? 'Auto world prices ON' : 'Auto world prices OFF'); viewAdmin(el, true);
      } catch (e) { toast(e.message, true); }
    };
    $('#btn-feed-poll').onclick = async () => {
      const ms = Number($('#feed-poll').value);
      if (!(ms >= 2000)) { toast('Minimum interval is 2000 ms', true); return; }
      try {
        const r = await api('admin/autoprices', 'POST', { pollMs: ms });
        S.feedState = r.priceFeed; toast(`Feed interval set to ${r.priceFeed.pollMs} ms`); viewAdmin(el, true);
      } catch (e) { toast(e.message, true); }
    };
  }

  api('admin/watchtower').then((w) => {
    S.adminBots = w.bots; S.adminTreasury = w.treasury; S.autopay = w.autopay;
    const ap = $('#autopay-status');
    if (ap) setHtml(ap, w.autopay?.configured
      ? `${ic('bolt')} Binance auto-pay: connected — you can submit crypto payouts from pending withdrawals`
      : 'Binance auto-pay: not connected — set BINANCE_API_KEY and BINANCE_API_SECRET on the server to submit payouts automatically (payouts stay manual until then)');
    const st = $('#wt-stats');
    if (!st) return;
    setHtml(st, `
      <div class="stat"><div class="v">${fmt(w.treasury.balanceUgx)}</div><div class="k">Treasury UGX</div></div>
      <div class="stat"><div class="v">${fmt(w.bots.capitalUgx)}</div><div class="k">House equity</div></div>
      <div class="stat"><div class="v">${w.stats.users}</div><div class="k">Users</div></div>
      <div class="stat"><div class="v">${w.stats.openPositions}</div><div class="k">Open positions</div></div>
      <div class="stat"><div class="v">${fmt(w.stats.openNotionalUgx)}</div><div class="k">Open notional</div></div>
      <div class="stat"><div class="v">${fmt(w.stats.lpTotalUgx)}</div><div class="k">Liquidity UGX</div></div>
      <div class="stat"><div class="v">${fmt(w.treasury.feesUgx)}</div><div class="k">Fees earned</div></div>
      <div class="stat"><div class="v">${fmt(w.stats.vaultTvlUgx)}</div><div class="k">Vault TVL</div></div>`);
    setHtml($('#wt-markets'), w.markets.map((m) => `
      <div class="row" style="font-size:13px">
        <span><b>${m.id}</b></span>
        <span class="muted">${fmt(m.priceUgx)} UGX (θ ${fmt(m.thetaUgx)}) • spr ${m.spreadBps}bps • inv ${fmt(m.houseInventoryUgx)} • vol ${fmt(m.volume24h)} • LP ${fmt(m.lpUgx)}${m.lastHouseFlow ? ` • <span class="green">house ${m.lastHouseFlow.side === 'long' ? 'bought' : 'sold'} ${fmt(m.lastHouseFlow.notionalUgx)} ${m.lastHouseFlow.agoSec}s ago</span>` : ''}</span>
      </div>`).join('<hr class="divider"/>'));
    const wtUsers = $('#wt-users');
    if (wtUsers) {
      const badge = { verified: 'badge approved', overridden: 'badge pending', unknown: 'badge pending', mismatch: 'badge rejected' };
      setHtml(wtUsers, (w.recentUsers || []).slice(0, 10).map((u) => `
        <div class="row" style="font-size:13px">
          <span><b>${esc(u.username)}</b> <span class="muted">${esc(u.country)}</span></span>
          <span class="muted">${fmt(u.balance)} ${esc(u.currency)} • loc <span class="${badge[u.locStatus] || 'badge pending'}">${esc(u.locStatus)}</span></span>
        </div>`).join('<hr class="divider"/>') || '<div class="empty">No users yet</div>');
    }
    const wtAudit = $('#wt-audit');
    if (wtAudit) {
      setHtml(wtAudit, (w.auditLog || []).length
        ? w.auditLog.map((a) => `
          <div class="row" style="font-size:12px">
            <span><b>${esc(a.action)}</b> <span class="muted">by ${esc(a.actor)}</span>${a.details ? ` — ${esc(a.details)}` : ''}</span>
            <span class="muted">${new Date(a.t).toLocaleTimeString()}</span>
          </div>`).join('<hr class="divider"/>')
        : '<div class="empty">No admin actions yet</div>');
    }
    const wtNotifs = $('#wt-notifs');
    if (wtNotifs) {
      setHtml(wtNotifs, (w.notifications || []).length
        ? w.notifications.map((n) => `
          <div class="row" style="font-size:12px">
            <span>${esc(n.message)}</span>
            <span class="muted">${esc(n.status)}</span>
          </div>`).join('<hr class="divider"/>')
        : '<div class="empty">No notifications yet</div>');
    }
    $('#btn-pause').textContent = w.paused ? '▶ Resume market' : '⏸ Pause market';
    $('#btn-bots').textContent = w.bots.enabled ? 'Bots: ON (turn off)' : 'Bots: OFF (turn on)';
    if (S.marketHours) $('#btn-hours').textContent = S.marketHours.force === 'open' ? 'Forced open — back to schedule' : S.marketHours.open ? 'Open now (on schedule)' : 'Closed — force open';
    const seed = $('#seed-list');
    if (seed && !seed.children.length) {
      seed.innerHTML = S.commodities.map((c) => `
        <div class="row" style="margin-top:6px"><span>${c.name}</span><input data-seed="${c.symbol}" type="number" value="${c.ugx}" style="width:120px" /></div>`).join('');
    }
    const feedEl = $('#feed-status');
    if (feedEl) {
      S.feedState = w.priceFeed;
      const f = w.priceFeed;
      const status = f.offline ? '<span class="badge pending">offline mode</span>' : f.enabled ? '<span class="badge approved">ON</span>' : '<span class="badge rejected">OFF</span>';
      const health = f.lastError ? `<span class="badge rejected">error: ${esc(f.lastError)}</span>` : f.lastOkAt ? '<span class="badge approved">healthy</span>' : '<span class="badge pending">waiting for first fetch</span>';
      const worldRows = Object.entries(f.world || {}).map(([sym, v]) => {
        const c = S.commodities.find((x) => x.symbol === sym);
        return `<div class="row" style="font-size:12px"><span>${c ? c.name : sym} <span class="muted">(world ${fmt(v.usdPerKg)} USD/kg)</span></span><span class="muted">${fmt(v.ugxPerKg)} UGX/kg × factor ${Number(f.factors[sym] || 1).toFixed(3)} → ref ${c ? fmt(c.ugx) : '—'}</span></div>`;
      }).join('<hr class="divider"/>');
      feedEl.innerHTML = `
        <div class="row" style="font-size:13px"><span>Status</span><span>${status} ${health}</span></div>
        <div class="row" style="font-size:13px"><span>USD/UGX (fx)</span><span>${f.usdUgx ? Number(f.usdUgx).toFixed(2) : '—'}</span></div>
        <div class="row" style="font-size:13px"><span>Poll interval</span><span>${f.pollMs} ms</span></div>
        <div class="row" style="font-size:13px"><span>Last successful fetch</span><span>${f.lastOkAt ? new Date(f.lastOkAt).toLocaleTimeString() : '—'}</span></div>
        ${worldRows ? `<hr class="divider"/>${worldRows}` : ''}`;
      $('#btn-feed-toggle').textContent = f.enabled ? 'Auto: ON (turn off)' : 'Auto: OFF (turn on)';
      const pollInput = $('#feed-poll');
      if (pollInput && !pollInput.value) pollInput.value = f.pollMs;
    }
  }).catch((e) => { if ($('#wt-stats')) $('#wt-stats').innerHTML = `<div class="empty">${esc(e.message)}</div>`; });

  api('admin/kyc').then((r) => {
    const el2 = $('#admin-kyc');
    if (!el2) return;
    if (!r.pending.length) { setHtml(el2, '<div class="empty">No pending verifications</div>'); return; }
    setHtml(el2, r.pending.map((k) => `
      <div class="pos-row">
        <div class="row"><b>${esc(k.username)}</b><span class="muted">${esc(k.kyc.fullName)} • ${esc(k.kyc.docLabel || 'document')} ${esc(k.kyc.idNumber)} • ${ic('bot')} liveness: ${esc(k.kyc.liveness || 'pending')}</span></div>
        <div class="row" style="margin-top:8px">
          <button class="btn small primary" data-kyc-approve="${k.userId}">${ic('check')} Approve</button>
          <button class="btn small sell" data-kyc-reject="${k.userId}">${ic('x')} Reject</button>
        </div>
      </div>`).join(''));
    el2.querySelectorAll('[data-kyc-approve]').forEach((b) => {
      b.onclick = async () => { try { await api(`admin/kyc/${b.dataset.kycApprove}/review`, 'POST', { approve: true }); toast('KYC approved'); viewAdmin(el, true); } catch (e) { toast(e.message, true); } };
    });
    el2.querySelectorAll('[data-kyc-reject]').forEach((b) => {
      b.onclick = async () => { try { await api(`admin/kyc/${b.dataset.kycReject}/review`, 'POST', { approve: false }); toast('KYC rejected'); viewAdmin(el, true); } catch (e) { toast(e.message, true); } };
    });
  }).catch(() => {});

  api('wallets').then((r) => {
    const box = $('#admin-wallets');
    if (!box) return;
    if (!box.children.length) {
      box.innerHTML = r.assets.map((a) => `<div class="row" style="margin-top:6px"><span>${esc(a.id)}</span><input data-wallet="${esc(a.id)}" value="${esc(a.address || '')}" placeholder="your ${esc(a.network)} address" style="width:240px" /></div>`).join('');
    }
    $('#btn-save-wallets').onclick = async () => {
      const wallets = {};
      box.querySelectorAll('[data-wallet]').forEach((i) => { if (i.value.trim()) wallets[i.dataset.wallet] = i.value.trim(); });
      try { await api('admin/wallets', 'POST', { wallets }); toast('Crypto addresses saved'); } catch (e) { toast(e.message, true); }
    };
  }).catch(() => {});

  api('admin/deposits').then((r) => {
    const el2 = $('#admin-deposits');
    if (!el2) return;
    const pend = r.deposits.filter((d) => d.status === 'pending');
    if (!pend.length) { setHtml(el2, '<div class="empty">No pending deposits</div>'); return; }
    setHtml(el2, pend.map((d) => `
      <div class="pos-row">
        <div class="row"><b>${esc(d.username)}</b><span>${fmt(d.amount)} UGX • ${d.method === 'crypto' ? `₿ ${esc(d.asset)} ($${Number(d.amountUsd).toFixed(2)})` : esc(d.network)}</span></div>
        <div class="row muted" style="font-size:12px"><span>tx: <code>${esc(d.txId)}</code>${d.explorer ? ` <a class="link" href="${esc(d.explorer)}" target="_blank" rel="noopener">view on chain ↗</a>` : ''}</span></div>
        ${d.autoNote ? `<div class="row muted" style="font-size:11px"><span>${esc(d.autoNote)}</span></div>` : ''}
        <div class="row" style="margin-top:8px">
          <button class="btn small primary" data-approve-dep="${d.id}">${ic('check')} Approve</button>
          <button class="btn small sell" data-reject-dep="${d.id}">${ic('x')} Reject</button>
        </div>
      </div>`).join(''));
    el2.querySelectorAll('[data-approve-dep]').forEach((b) => b.onclick = () => reviewDeposit(b.dataset.approveDep, true));
    el2.querySelectorAll('[data-reject-dep]').forEach((b) => b.onclick = () => reviewDeposit(b.dataset.rejectDep, false));
  }).catch(() => {});

  api('admin/withdrawals').then((r) => {
    const el2 = $('#admin-withdrawals');
    if (!el2) return;
    const pend = r.withdrawals.filter((x) => x.status === 'pending');
    if (!pend.length) { setHtml(el2, '<div class="empty">No pending withdrawals</div>'); return; }
    setHtml(el2, pend.map((x) => `
      <div class="pos-row">
        <div class="row"><b>${esc(x.username)}</b><span>${x.method === 'crypto' ? `₿ ${x.asset} — $${x.amountUsd} (net ${fmt(x.netUgx)} UGX after fee) → <code style="font-size:11px">${esc(x.address)}</code>` : `${fmt(x.amount)} UGX → ${esc(x.phone)}`}</span></div>
        ${x.method === 'crypto' ? `<div class="row muted" style="font-size:11px">Send ${x.amountUsd} USD in ${x.asset} to this address, then paste the payout TxID when approving.</div>` : ''}
        <div class="row" style="margin-top:8px">
          ${x.method === 'crypto' && S.autopay?.configured ? `<button class="btn small" data-autopay-wd="${x.id}">${ic('bolt')} Auto-pay via Binance</button>` : ''}
          <button class="btn small primary" data-pay-wd="${x.id}">${ic('check')} Paid &amp; approve</button>
          <button class="btn small sell" data-reject-wd="${x.id}">${ic('x')} Reject</button>
        </div>
      </div>`).join(''));
    el2.querySelectorAll('[data-pay-wd]').forEach((b) => b.onclick = () => reviewWithdrawal(b.dataset.payWd, true));
    el2.querySelectorAll('[data-reject-wd]').forEach((b) => b.onclick = () => reviewWithdrawal(b.dataset.rejectWd, false));
    el2.querySelectorAll('[data-autopay-wd]').forEach((b) => b.onclick = () => autoPayWithdrawal(b.dataset.autopayWd));
  }).catch(() => {});
}

async function reviewDeposit(id, approve) {
  try { await api(`admin/deposits/${id}/review`, 'POST', { approve }); toast(approve ? 'Deposit approved & credited' : 'Deposit rejected'); renderTab('admin', true); }
  catch (e) { toast(e.message, true); }
}

async function autoPayWithdrawal(id) {
  try { const r = await api(`admin/withdrawals/${id}/autopay`, 'POST', {}); toast('Submitted to Binance' + (r.withdrawal.txId ? ' — tx recorded, verify then approve' : ' — confirm it arrived, then approve')); renderTab('admin', true); }
  catch (e) { toast(e.message, true); }
}

async function reviewWithdrawal(id, approve) {
  let txId;
  if (approve) {
    txId = prompt('Payout TxID (paste after sending on-chain — optional, can leave blank):');
    if (txId === null) return;
  }
  try { await api(`admin/withdrawals/${id}/review`, 'POST', { approve, txId }); toast(approve ? 'Withdrawal paid from treasury' : 'Withdrawal rejected & refunded'); renderTab('admin', true); }
  catch (e) { toast(e.message, true); }
}

/* ================= BOOT ================= */

$('#btn-login').onclick = emailLogin;
$('#btn-goto-register').onclick = () => showAuthStep('register');
$('#btn-goto-phrase-login').onclick = () => showAuthStep('phrase-user');
$('#btn-back-login').onclick = () => showAuthStep('login');
$('#btn-back-login-2').onclick = () => showAuthStep('login');
$('#btn-phrase-user-next').onclick = phraseLoginStart;
$('#phrase-username').addEventListener('keydown', (e) => { if (e.key === 'Enter') phraseLoginStart(); });
$('#auth-password').addEventListener('keydown', (e) => { if (e.key === 'Enter') emailLogin(); });
$('#btn-forgot').onclick = () => {
  $('#auth-error').textContent = 'Password reset is handled by support — write to us in Settings → Support once you are in, or create a new account.';
};
$('#btn-demo').onclick = enterDemo;
$('#demo-pass').addEventListener('keydown', (e) => { if (e.key === 'Enter') enterDemo(); });
$('#demo-exit').onclick = (e) => { e.preventDefault(); logout(); };
$('#btn-register').onclick = register;
$('#btn-verify').onclick = verifyLogin;
$('#btn-challenge-back').onclick = () => showAuthStep('phrase-user');
$('#btn-choice-real').onclick = () => showAuthStep('login');
$('#btn-choice-demo').onclick = () => showAuthStep('demo');
$('#btn-back-choice-demo').onclick = () => showAuthStep('choice');
$('#phrase-written').onchange = (e) => { $('#btn-phrase-done').disabled = !e.target.checked; };
$('#btn-phrase-done').onclick = async () => {
  if (S.pendingAuth) {
    try {
      const r = await api('auth/login', 'POST', { email: S.pendingAuth.email, password: S.pendingAuth.password });
      finishLogin(r);
    } catch (e) {
      showAuthStep('login');
      $('#auth-email').value = S.pendingAuth.email;
      $('#auth-error').textContent = 'Account created — log in with your email and password';
    }
  } else {
    showAuthStep('login');
  }
};
$('#btn-notif').onclick = () => { S.settingsView = 'notifications'; setTab('settings'); };
$('#view').addEventListener('click', (e) => {
  const dep = e.target.closest('[data-dep]');
  if (dep) {
    S.depMode = dep.dataset.dep;
    if (dep.dataset.dep === 'internal') S.walletView = 'receive';
    renderTab('wallet');
    return;
  }
  const snd = e.target.closest('[data-send]');
  if (snd) {
    if (snd.dataset.send === 'withdraw') S.walletView = 'withdraw';
    else S.sendMode = 'app';
    renderTab('wallet');
  }
});
$('#btn-settings').onclick = () => setTab('settings');
document.querySelectorAll('.nav-btn').forEach((b) => b.onclick = () => setTab(b.dataset.tab));
$('#auth-username').addEventListener('keydown', (e) => { if (e.key === 'Enter') register(); });
$('#reg-password').addEventListener('keydown', (e) => { if (e.key === 'Enter') register(); });

let _availTimer = 0;
let _availSeq = 0;
async function checkAvailability() {
  const seq = ++_availSeq;
  const uh = $('#username-hint');
  const eh = $('#email-hint');
  const username = $('#auth-username').value.trim().toLowerCase();
  const email = $('#reg-email').value.trim().toLowerCase();
  const q = [];
  if (username.length >= 3) q.push(`username=${encodeURIComponent(username)}`);
  if (email.includes('@') && email.includes('.')) q.push(`email=${encodeURIComponent(email)}`);
  if (!q.length) {
    if (uh) { uh.textContent = ''; uh.style.color = ''; }
    if (eh) { eh.textContent = ''; eh.style.color = ''; }
    return;
  }
  clearTimeout(_availTimer);
  _availTimer = setTimeout(async () => {
    try {
      const r = await api(`auth/availability?${q.join('&')}`);
      if (seq !== _availSeq) return;
      if (uh) {
        const v = r.username;
        setHtml(uh, v ? `${v.ok ? ic('check') : ic('x')} ${esc(v.reason)}` : '');
        uh.style.color = v && !v.ok ? '#ef4444' : '';
      }
      if (eh) {
        const v = r.email;
        setHtml(eh, v ? `${v.ok ? ic('check') : ic('x')} ${esc(v.reason)}` : '');
        eh.style.color = v && !v.ok ? '#ef4444' : '';
      }
    } catch (_) { /* hints stay silent when the check fails */ }
  }, 400);
}
$('#auth-username').addEventListener('input', checkAvailability);
$('#reg-email').addEventListener('input', checkAvailability);

async function boot() {
  if ('serviceWorker' in navigator) {
    navigator.serviceWorker.register('/sw.js').catch(() => {});
    navigator.serviceWorker.addEventListener('controllerchange', () => {
      if (!sessionStorage.getItem('agro_sw_reloaded')) {
        sessionStorage.setItem('agro_sw_reloaded', '1');
        location.reload();
      }
    });
  }
  const refParam = new URLSearchParams(location.search).get('ref');
  if (refParam) {
    localStorage.setItem('agro_ref', refParam.toUpperCase());
    history.replaceState(null, '', location.pathname);
  }
  try {
    const r = await api('config');
    S.countries = r.countries;
    S.tzMap = r.timezones;
    S.autoPrices = r.autoPrices || {};
  } catch (_) { /* select stays empty; server default UG applies */ }
  const sel = $('#auth-country');
  if (sel && S.countries.length) {
    sel.innerHTML = S.countries.map((c) => `<option value="${c.code}">${c.flag} ${c.name} — ${c.currency}</option>`).join('');
    try {
      const tz = Intl.DateTimeFormat().resolvedOptions().timeZone;
      const code = S.tzMap[tz];
      if (code) {
        sel.value = code;
        $('#loc-detect-note').textContent = `— we detected ${tz.replace(/_/g, ' ')}`;
      }
    } catch (_) { /* keep default */ }
  }
  const refInput = $('#auth-ref');
  if (refInput && !refInput.value) refInput.value = localStorage.getItem('agro_ref') || '';
  if (S.token) {
    try {
      const r = await api('me');
      S.user = r.user;
      enterApp();
      return;
    } catch (_) {
      S.token = null;
      localStorage.removeItem('agro_token');
    }
  }
  showAuthStep('choice');
}

boot();
