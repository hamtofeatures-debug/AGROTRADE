'use strict';

// World price feed: pulls real market prices and live USD/UGX FX, converts them
// to UGX per kg, and hands them to the engine to use as reference prices.
//
// Sources (no API keys required):
//   - Yahoo Finance chart API for world futures:
//       ZC=F  corn (maize)        US cents per bushel   (1 bushel = 25.4014 kg)
//       KC=F  coffee (arabica)    US cents per pound    (1 lb = 0.453592 kg)
//       ZS=F  soybeans            US cents per bushel   (1 bushel = 27.2155 kg)
//       ZR=F  rough rice          USD per cwt           (1 cwt = 45.3592 kg)
//   - open.er-api.com for the live USD/UGX rate.
//
// World futures are USD wholesale benchmarks; a local calibration factor bridges
// each commodity to Ugandan farmgate levels (factor = hardcoded seed / world UGX
// price on first successful fetch, then stored in state).

const UA = { 'User-Agent': 'Mozilla/5.0 (AGROTRADE price feed)' };

const FEED = {
  MAIZE:    { symbol: 'ZC=F', unit: 'bu',  kgPerUnit: 25.4014 },
  COFFEE:   { symbol: 'KC=F', unit: 'lb',  kgPerUnit: 0.453592 },
  SOYBEANS: { symbol: 'ZS=F', unit: 'bu',  kgPerUnit: 27.2155 },
  RICE:     { symbol: 'ZR=F', unit: 'cwt', kgPerUnit: 45.3592 },
};

async function getJson(url, timeoutMs = 8000) {
  const res = await fetch(url, { headers: UA, signal: AbortSignal.timeout(timeoutMs) });
  if (!res.ok) throw new Error(`HTTP ${res.status} for ${url}`);
  return res.json();
}

async function fetchUsdUgx() {
  const j = await getJson('https://open.er-api.com/v6/latest/USD');
  const rate = j && j.rates && j.rates.UGX;
  if (!rate || !(rate > 0)) throw new Error('UGX rate missing from FX response');
  return rate;
}

async function fetchWorldPrices() {
  const out = {};
  for (const [commodity, cfg] of Object.entries(FEED)) {
    const sym = encodeURIComponent(cfg.symbol);
    const j = await getJson(`https://query1.finance.yahoo.com/v8/finance/chart/${sym}?interval=1d&range=1d`);
    const meta = j && j.chart && j.chart.result && j.chart.result[0] && j.chart.result[0].meta;
    const raw = meta && meta.regularMarketPrice;
    if (!(raw > 0)) throw new Error(`no price for ${cfg.symbol}`);
    const usdPerUnit = meta.currency === 'USX' ? raw / 100 : raw;
    const usdPerKg = usdPerUnit / cfg.kgPerUnit;
    out[commodity] = {
      symbol: cfg.symbol,
      raw: Number(raw),
      currency: meta.currency,
      usdPerKg: Number(usdPerKg.toFixed(6)),
      marketTime: meta.regularMarketTime || null,
    };
  }
  return out;
}

// Returns { usdUgx, world } where world[SYMBOL].ugxPerKg is the raw world price
// converted to UGX/kg (before local calibration).
async function fetchFeed() {
  const usdUgx = await fetchUsdUgx();
  const world = await fetchWorldPrices();
  for (const c of Object.values(world)) c.ugxPerKg = Number((c.usdPerKg * usdUgx).toFixed(2));
  return { usdUgx: Number(usdUgx.toFixed(2)), world };
}

module.exports = { FEED, fetchFeed, fetchUsdUgx, fetchWorldPrices };
