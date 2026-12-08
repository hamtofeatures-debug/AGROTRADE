'use strict';

// On-chain deposit verification for international users paying USDT from
// wallets and exchanges (Binance, OKX, ...). Accepted networks:
//   - USDT-BEP20:  BNB Chain   — explorer link, operator manual verify
//   - USDT-XLAYER: X Layer     — explorer link, operator manual verify
//   - USDT-SOL:    Solana      — explorer link, operator manual verify
//
// The operator's receiving addresses are hardcoded in src/engine.js
// (DEFAULT_CRYPTO_WALLETS). Submitted transaction hashes are recorded with the
// deposit request and checked by the operator in Watchtower before crediting.

const ASSETS = {
  'USDT-BEP20': {
    name: 'USDT (Tether) — BNB Chain (BEP20)',
    network: 'BNB Chain (BEP20)',
    auto: false,
    explorer: (h) => `https://bscscan.com/tx/${h}`,
    decimals: 18,
  },
  'USDT-XLAYER': {
    name: 'USDT (Tether) — X Layer (OKX)',
    network: 'X Layer',
    auto: false,
    explorer: (h) => `https://www.oklink.com/xl/tx/${h}`,
    decimals: 18,
  },
  'USDT-SOL': {
    name: 'USDT (Tether) — Solana',
    network: 'Solana',
    auto: false,
    explorer: (h) => `https://solscan.io/tx/${h}`,
    decimals: 6,
  },
};

const ADDRESS_RES = {
  'USDT-BEP20': /^0x[a-fA-F0-9]{40}$/,
  'USDT-XLAYER': /^0x[a-fA-F0-9]{40}$/,
  'USDT-SOL': /^[1-9A-HJ-NP-Za-km-z]{32,44}$/,
};

function isValidAddress(asset, address) {
  const re = ADDRESS_RES[asset];
  if (!re) return false;
  return re.test(String(address || '').trim());
}

// All three networks are operator-verified, so the engine never auto-credits:
// the deposit stays pending until the operator approves it in Watchtower.
async function verifyCryptoDeposit({ asset }) {
  const cfg = ASSETS[asset];
  if (!cfg) return { manual: true, error: 'Unknown asset' };
  return { manual: true, error: 'Manual verification required for this network' };
}

module.exports = { ASSETS, verifyCryptoDeposit, isValidAddress };
