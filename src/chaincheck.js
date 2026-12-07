'use strict';

// On-chain deposit verification for international users paying from wallets
// and exchanges (Binance, OKX, ...). Free public APIs, no keys required:
//   - USDT (Tron TRC20): Trongrid transaction-events API
//   - BTC:               mempool.space REST API
//   - USDT (BEP20):      manual verify only (BscScan needs a key) — explorer link
//
// The verifier checks that a submitted transaction hash really sent the declared
// asset to the operator's deposit address and has been confirmed on-chain. The
// engine only auto-credits when the verified amount covers the declared amount.

const { getJson } = require('./prices');

const USDT_TRC20_CONTRACT = 'TR7NHqjeKQxGTCi8q8ZY4pL8otSzgjLj6t';

const ASSETS = {
  'USDT-TRC20': {
    name: 'USDT (Tether) — Tron TRC20',
    network: 'Tron (TRC20)',
    auto: true,
    explorer: (h) => `https://tronscan.org/#/transaction/${h}`,
    decimals: 6,
  },
  'USDT-BEP20': {
    name: 'USDT (Tether) — BNB Chain BEP20',
    network: 'BNB Chain (BEP20)',
    auto: false,
    explorer: (h) => `https://bscscan.com/tx/${h}`,
    decimals: 18,
  },
  'USDT-ERC20': {
    name: 'USDT (Tether) — Ethereum ERC20',
    network: 'Ethereum (ERC20)',
    auto: false,
    explorer: (h) => `https://etherscan.io/tx/${h}`,
    decimals: 6,
  },
  BTC: {
    name: 'Bitcoin (BTC)',
    network: 'Bitcoin',
    auto: true,
    explorer: (h) => `https://mempool.space/tx/${h}`,
    decimals: 8,
  },
};

const ADDRESS_RES = {
  'USDT-TRC20': /^T[1-9A-HJ-NP-Za-km-z]{33}$/,
  'USDT-BEP20': /^0x[a-fA-F0-9]{40}$/,
  'USDT-ERC20': /^0x[a-fA-F0-9]{40}$/,
  BTC: /^(bc1[a-z0-9]{20,71}|[13][a-zA-HJ-NP-Z1-9]{25,34})$/,
};

function isValidAddress(asset, address) {
  const re = ADDRESS_RES[asset];
  if (!re) return false;
  return re.test(String(address || '').trim());
}

let btcUsdCache = { t: 0, price: 0 };

async function btcUsd() {
  if (Date.now() - btcUsdCache.t < 5 * 60_000 && btcUsdCache.price > 0) return btcUsdCache.price;
  const sym = encodeURIComponent('BTC-USD');
  const j = await getJson(`https://query1.finance.yahoo.com/v8/finance/chart/${sym}?interval=1d&range=1d`);
  const meta = j && j.chart && j.chart.result && j.chart.result[0] && j.chart.result[0].meta;
  const price = meta && meta.regularMarketPrice;
  if (!(price > 0)) throw new Error('BTC/USD price unavailable');
  btcUsdCache = { t: Date.now(), price };
  return price;
}

async function verifyTronUsdt(txHash, address) {
  const j = await getJson(`https://api.trongrid.io/v1/transactions/${encodeURIComponent(txHash)}/events`);
  const events = (j && j.data) || [];
  for (const ev of events) {
    if (ev.event_name !== 'Transfer' || ev.contract_address !== USDT_TRC20_CONTRACT) continue;
    const to = ev.result && (ev.result.to || ev.result[1]);
    const raw = ev.result && (ev.result.value != null ? ev.result.value : ev.result[2]);
    if (to !== address || !(Number(raw) > 0)) continue;
    return { confirmed: true, amountUsd: Number(raw) / 1e6 };
  }
  return { confirmed: false, error: 'No USDT transfer to the deposit address found in this transaction' };
}

async function verifyBtc(txHash, address) {
  const j = await getJson(`https://mempool.space/api/tx/${encodeURIComponent(txHash)}`);
  if (!j || !j.vout) return { confirmed: false, error: 'Transaction not found on mempool.space' };
  let sats = 0;
  for (const out of j.vout) {
    if (out.scriptpubkey_address === address && out.value > 0) sats += out.value;
  }
  if (sats <= 0) return { confirmed: false, error: 'No BTC output to the deposit address in this transaction' };
  const confirmed = !!(j.status && j.status.confirmed);
  const amountUsd = (sats / 1e8) * (await btcUsd());
  return { confirmed, amountUsd };
}

// Returns { ok: true, confirmed, amountUsd } when the chain check succeeded,
// { ok: false, confirmed, error } when the tx exists but fails checks (fraud signal),
// or { manual: true, error } when the network could not be reached (fall back to
// the operator's manual review instead of blocking the user).
async function verifyCryptoDeposit({ asset, txHash, address }) {
  const cfg = ASSETS[asset];
  if (!cfg) return { manual: true, error: 'Unknown asset' };
  if (!cfg.auto) return { manual: true, error: 'Manual verification required for this network' };
  try {
    const r = asset === 'BTC'
      ? await verifyBtc(txHash, address)
      : await verifyTronUsdt(txHash, address);
    if (r.error && !r.amountUsd) return { ok: false, confirmed: false, error: r.error };
    return { ok: true, confirmed: !!r.confirmed, amountUsd: r.amountUsd };
  } catch (e) {
    return { manual: true, error: String(e.message || e).slice(0, 140) };
  }
}

module.exports = { ASSETS, verifyCryptoDeposit, btcUsd, isValidAddress, USDT_TRC20_CONTRACT };
