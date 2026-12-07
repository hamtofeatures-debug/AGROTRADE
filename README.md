# 🌾 AGROTRADE

Mobile-first agricultural **price** trading platform. Users trade the prices of major
Ugandan commodities — maize, beans, coffee, rice and soybeans — **without any physical
delivery**. Everything is cash-settled in **UGX**; users make or lose money purely on
price movements.

## Run it

```bash
node src/server.js
# open http://localhost:3000
```

No dependencies. Node 18+ only. State persists to `data/state.json`.

## Authentication — word-phrase login

There are no passwords. Your password **is a phrase of 12 words**:

1. **Register** with just a username. The server generates a 12-word phrase from a
   ~800-word list and shows it **exactly once**. Only per-position scrypt hashes are
   stored (`scrypt(word, salt:position)`) — the server can never reconstruct or display
   your phrase.
2. **Log in** with your username. The server asks for a **random sample of 3 of your
   12 words** (e.g. word #2, #7, #11), different every time. Type them in order and
   you're in. A new login = a new sample.
3. **Sending money** works the same way: a withdrawal is prepared, then confirmed by
   typing another random sample of 3 words. Wrong words = no transfer.

Hardening included: challenges expire after 5 minutes, max 5 attempts per challenge,
per-IP rate limiting, generic error messages (no word-by-word feedback, no account
enumeration — unknown usernames get an unverifiable challenge), timing-safe comparison.

The admin account is bootstrapped the same way: on first boot the server prints the
admin's recovery phrase to the console **once** (or seed it deterministically with the
`AGRO_ADMIN_PHRASE` environment variable — 12+ words).

## Countries & currencies — location-verified

At registration the user **chooses a country**; the wallet currency is assigned from it
(`src/countries.js`, 16 countries across East Africa, West Africa, Southern Africa,
US/UK/Eurozone). Verification is layered:

1. **GPS** — the browser's geolocation is checked against per-country bounding boxes.
2. **Timezone** — fallback via the `Intl` timezone (23 zones mapped).
3. **Mismatch handling** — if GPS/timezone clearly contradicts the selected country,
   registration returns `409` with the detected country; the client offers "use detected
   country" or an explicit override (recorded as `locStatus: 'overridden'` and visible to
   the operator in the Watchtower).

The trading ledger stays in UGX (markets are UGX markets). Each user's balance,
deposits, withdrawals and typed amounts are in **their currency**, converted at fixed,
hardcoded FX rates set by the operator (`fxUgx` per country); the UGX equivalent is
always shown. Withdrawal phone numbers are validated against the selected country's
dial code family. `GET /api/config` publishes the country/currency table.

## Price model — every trade is against the house

All market microstructure is **hardcoded in `src/engine.js`** — seed prices, pool seeds,
depth, spreads and strategy parameters. Nothing is configurable at runtime; the code is
the source of truth (on load, hardcoded seeds always overwrite any stored values).

**The house (market-making bots) is the counterparty to every trade.** There is no order
book and no AMM pool: when you buy, the house sells to you at its ask; when you sell, the
house buys from you at its bid.

Prices are determined purely by the buy/sell process through demand & supply rules:

1. **Order flow** — every buy adds positive demand, every sell adds negative demand
   (`netDemandUgx`, per market).
2. **θ (theta), the equilibrium** — `theta = thetaSeed × exp(K × netDemand / depth)`,
   clamped to ±100% of the hardcoded seed. Old demand decays each second, so theta is the
   fair value the flow has "voted" for.
3. **House inventory skew** — the quoted mid converges to the theta the house wants:
   `mid = θ × exp(−skewK × houseInventory/invLimit)`. A house loaded with short inventory
   shades prices up to attract sellers, and vice versa — this is how the price keeps
   working its way back to theta.
4. **Fill price** — `ask = mid × (1 + spread/2 + impactK × notional/depth)` for buys,
   mirrored for sells. Size moves the price; bigger orders consume more depth.

**Bot speed:** the bots run a dedicated **10 ms reaction loop** (`BOT_MS`) and additionally
react **synchronously inside every fill** — re-quoting spread and skew in microseconds of
wall time. They detect market changes and: widen the spread under inventory stress
(`effectiveSpreadBps = spreadBps × (1 + 1.5 × stress)`), mirror inventory to the
Watchtower, and mark the house book to market. The house opens with a hardcoded
**1,000,000,000 UGX** of capital across the three markets.

### Hardcoded seeds (excerpt)

| Market | θ seed | Depth | Base spread | Inventory limit | LP pool seed |
| --- | --- | --- | --- | --- | --- |
| MAIZE/BEANS | 1,200 UGX | 20M | 40 bps | 50M | 25M |
| COFFEE/RICE | 12,000 UGX | 15M | 60 bps | 40M | 25M |
| SOYBEANS/RICE | 4,200 UGX | 15M | 50 bps | 40M | 25M |

Fees (hardcoded): 30 bps to the pair's LP pool + 10 bps to the treasury per trade notional.

## What's implemented

| Area | Details |
| --- | --- |
| Markets | 3 pairs priced in UGX against the house; live prices, 24h change, volume |
| Simple Swap | One-tap UGX ↔ commodity exposure, cash-settled, swap back any time |
| Professional trading | Market orders, pending **limit** orders, **stop-loss / take-profit** (all in UGX), 1x/2x/5x leverage, liquidation at 90% margin loss, live 1-minute candle chart with SMA(10)/SMA(30) |
| Market-making bots | The house quotes both sides, manages inventory by skewing price toward theta, widens spreads under stress; admin can switch them off/on and fund them |
| Shared wallet | One UGX balance for swaps, trading margin, LP stakes and vault entries |
| Liquidity provision | Per-pair pools (seeded in code) earn 30 bps of every trade pro-rata |
| Strategy Vaults | Harvest Protection, Range Income and Breakout — joinable beta products |
| Price alerts | Fire when a market's UGX price crosses the user's level |
| Deposits | User submits mobile money transaction ID; operator approves → wallet credited |
| Withdrawals | Operator pays from the **Admin Treasury** then approves; rejection refunds |
| Admin Watchtower | Pause market, fund bots/treasury, approve deposits & withdrawals, monitor theta, spreads, house inventory, house PnL, open notional, LP & vault TVL |

## Architecture

```
src/
  engine.js   Trading engine: house/dealer model, theta demand/supply pricing,
              10ms bot loop, positions, pending orders, alerts, candles, tick loop
  auth.js     Wordlist, phrase generation, per-position scrypt hashing
  api.js      JSON REST API: phrase-challenge auth, markets, trade, swap, pools,
              vaults, deposits, phrase-confirmed withdrawals, alerts, admin
  server.js   Zero-dependency HTTP server: static files + API routing
public/
  index.html  Mobile-first shell (register, phrase display, login, bottom nav)
  app.js      SPA: Markets / Trade / Swap / Earn / Wallet / Watchtower views
  styles.css  Dark mobile theme
scripts/
  smoke.mjs   End-to-end smoke test (run with the server up: npm run smoke)
data/
  state.json  Persisted state (auto-created; delete to reset)
```

## API sketch

```
POST /api/auth/register              { username }  -> { phrase } (shown once)
POST /api/auth/challenge             { username }  -> { challengeId, positions }
POST /api/auth/login                 { username, challengeId, words } -> { token }
POST /api/auth/logout
GET  /api/markets                    GET /api/me
POST /api/positions                  { pair, side, notionalUgx, leverage, stopLoss?, takeProfit? }
POST /api/positions/:id/close
POST /api/orders                     { pair, side, type:'limit', triggerPrice, notionalUgx, leverage }
DEL  /api/orders/:id
POST /api/swap                       { pair, direction, amountUgx }
POST /api/deposits                   { amountUgx, network, txId }
POST /api/withdrawals/prepare        { amountUgx, phone } -> { txnId, challengeId, positions }
POST /api/withdrawals/confirm        { txnId, words }    -> phrase-verified payout request
GET  /api/pools                      POST /api/pools/:pair/add | remove
GET  /api/vaults                     POST /api/vaults/:id/join | leave
POST /api/alerts                     { pair, direction, priceUgx }
GET  /api/admin/watchtower           POST /api/admin/pause | bots | treasury
GET  /api/admin/deposits             POST /api/admin/deposits/:id/review      { approve }
GET  /api/admin/withdrawals          POST /api/admin/withdrawals/:id/review   { approve }
```

## Notes / roadmap

- This is a simulation-grade matching core: the house, theta pricing and flows are an
  in-memory model. For production, move state to a database and replace the simulated
  flow dynamics with real market data if hedging becomes real. Sessions are bearer
  tokens; phrase words are verified via per-position scrypt hashes with rate limiting
  and challenge expiry.
- Strategy Vault strategy engines are stubbed with proportional accrual — real engines
  are the next milestone.
