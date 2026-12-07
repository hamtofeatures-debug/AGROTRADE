'use strict';

const crypto = require('crypto');
const { newId, round, now } = require('./engine');

function hashPin(username, pin) {
  return crypto.scryptSync(String(pin), `agrotrade:${username}`, 16).toString('hex');
}

function publicUser(u) {
  return {
    id: u.id,
    username: u.username,
    role: u.role,
    balance: u.balance,
    lockedMargin: u.positions.reduce((s, p) => s + p.margin, 0),
    positions: u.positions,
    pendingOrders: u.pendingOrders || [],
    liquidity: u.liquidity || {},
    vaultYieldAccrued: u.vaultYieldAccrued || 0,
    txs: (u.txs || []).slice(0, 50),
    createdAt: u.createdAt,
  };
}

class Api {
  constructor(engine) {
    this.engine = engine;
  }

  s() {
    return this.engine.state;
  }

  userFromToken(req) {
    const auth = req.headers.authorization || '';
    const token = auth.startsWith('Bearer ') ? auth.slice(7) : (req.url.searchParams.get('token') || '');
    return this.s().tokens[token] || null;
  }

  requireUser(req) {
    return this.userFromToken(req);
  }

  requireAdmin(req) {
    const u = this.userFromToken(req);
    if (!u || u.role !== 'admin') return null;
    return u;
  }

  // ---------- routes ----------

  async handle(req, res, body) {
    const path = req.url.pathname.replace(/\/+$/, '') || '/';
    const method = req.method;

    try {
      const r = await this.route(req, method, path, body || {});
      return r;
    } catch (e) {
      console.error('[api]', e);
      return { status: 500, json: { error: 'Internal error' } };
    }
  }

  route(req, method, path, body) {
    const s = this.s();
    const seg = path.split('/').filter(Boolean); // e.g. ['api','positions','pos_x','close']

    if (seg[0] !== 'api') return null;

    // ----- auth -----
    if (method === 'POST' && path === '/api/auth/register') {
      const username = String(body.username || '').trim().toLowerCase();
      const pin = String(body.pin || '');
      if (!/^[a-z0-9_]{3,20}$/.test(username)) return this.bad('Username: 3-20 letters, numbers or _');
      if (!/^\d{4,6}$/.test(pin)) return this.bad('PIN must be 4-6 digits');
      if (Object.values(s.users).some((u) => u.username === username)) return this.bad('Username taken');
      const user = {
        id: newId('usr'),
        username,
        pinHash: hashPin(username, pin),
        role: 'user',
        balance: 0,
        positions: [],
        pendingOrders: [],
        liquidity: {},
        txs: [],
        createdAt: now(),
      };
      s.users[user.id] = user;
      const token = crypto.randomBytes(24).toString('hex');
      s.tokens[token] = user;
      this.engine.save();
      return this.ok({ token, user: publicUser(user), welcome: true });
    }

    if (method === 'POST' && path === '/api/auth/login') {
      const username = String(body.username || '').trim().toLowerCase();
      const pin = String(body.pin || '');
      const user = Object.values(s.users).find((u) => u.username === username);
      if (!user || user.pinHash !== hashPin(username, pin)) return this.bad('Wrong username or PIN', 401);
      const token = crypto.randomBytes(24).toString('hex');
      s.tokens[token] = user;
      this.engine.save();
      return this.ok({ token, user: publicUser(user) });
    }

    if (method === 'POST' && path === '/api/auth/logout') {
      const auth = (req.headers.authorization || '').replace('Bearer ', '');
      delete s.tokens[auth];
      this.engine.save();
      return this.ok({ ok: true });
    }

    const me = this.requireUser(req);

    // ----- markets (public) -----
    if (method === 'GET' && path === '/api/markets') {
      const markets = Object.values(s.markets).map((m) => {
        const price = this.engine.midUgx(m);
        const change24h = m.dayOpenUgx ? ((price - m.dayOpenUgx) / m.dayOpenUgx) * 100 : 0;
        return {
          id: m.id,
          base: m.base,
          quote: m.quote,
          priceUgx: round(price, 2),
          thetaUgx: round(m.thetaUgx, 2),
          spreadBps: m.effectiveSpreadBps,
          houseInventoryUgx: round(m.houseInvBase * m.thetaUgx, 0),
          change24h: round(change24h, 2),
          volume24h: round(m.volumeUgx24h, 0),
          lpTotalUgx: m.lp.totalUgx,
          sparkline: m.tickHistory.slice(-60).map((p) => p.p),
          candles: m.candles,
        };
      });
      return this.ok({
        paused: s.paused,
        commodities: Object.values(s.commodities).map((c) => ({ symbol: c.symbol, name: c.name, ugx: round(c.ugx, 2) })),
        markets,
      });
    }

    // ----- me -----
    if (method === 'GET' && path === '/api/me') {
      if (!me) return this.bad('Unauthorized', 401);
      return this.ok({ user: publicUser(me), alerts: s.alerts.filter((a) => a.userId === me.id) });
    }

    // ----- trading -----
    if (method === 'POST' && path === '/api/positions' && me) {
      const r = this.engine.executeMarketOrder(me, body.pair, body.side === 'short' ? 'short' : 'long', body.notionalUgx, body.leverage, {
        stopLoss: body.stopLoss || null,
        takeProfit: body.takeProfit || null,
      });
      return r.error ? this.bad(r.error) : this.ok({ user: publicUser(me), position: r.position });
    }

    if (method === 'POST' && seg[1] === 'positions' && seg[3] === 'close' && me) {
      const r = this.engine.closePosition(me, seg[2]);
      return r.error ? this.bad(r.error) : this.ok({ user: publicUser(me), result: r });
    }

    if (method === 'POST' && seg[1] === 'positions' && seg[3] === 'protect' && me) {
      const r = this.engine.setProtectiveOrder(me, seg[2], body.kind, body.price);
      return r.error ? this.bad(r.error) : this.ok({ user: publicUser(me) });
    }

    if (method === 'POST' && path === '/api/orders' && me) {
      const r = this.engine.placePendingOrder(me, body);
      return r.error ? this.bad(r.error) : this.ok({ user: publicUser(me), order: r.order });
    }

    if (method === 'DELETE' && seg[1] === 'orders' && seg[2] && me) {
      me.pendingOrders = (me.pendingOrders || []).filter((o) => o.id !== seg[2]);
      this.engine.save();
      return this.ok({ user: publicUser(me) });
    }

    // ----- swap -----
    if (method === 'POST' && path === '/api/swap' && me) {
      const r = this.engine.simpleSwap(me, body.pair, body.direction, body.amountUgx);
      return r.error ? this.bad(r.error) : this.ok({ user: publicUser(me), result: r });
    }

    // ----- deposits / withdrawals -----
    if (method === 'POST' && path === '/api/deposits' && me) {
      const r = this.engine.requestDeposit(me, body);
      return r.error ? this.bad(r.error) : this.ok({ deposit: r.deposit });
    }

    if (method === 'GET' && path === '/api/deposits' && me) {
      return this.ok({ deposits: s.deposits.filter((d) => d.userId === me.id) });
    }

    if (method === 'POST' && path === '/api/withdrawals' && me) {
      const r = this.engine.requestWithdrawal(me, body);
      return r.error ? this.bad(r.error) : this.ok({ user: publicUser(me), withdrawal: r.withdrawal });
    }

    if (method === 'GET' && path === '/api/withdrawals' && me) {
      return this.ok({ withdrawals: s.withdrawals.filter((w) => w.userId === me.id) });
    }

    // ----- liquidity -----
    if (method === 'GET' && path === '/api/pools' && me) {
      const pools = Object.values(s.markets).map((m) => {
        const held = m.lp.shares[me.id] || 0;
        const share = m.lp.totalUgx > 0 ? held / m.lp.totalUgx : 0;
        return {
          pair: m.id,
          totalUgx: m.lp.totalUgx,
          accruedUgx: round(m.lp.accruedUgx, 0),
          mySharesUgx: held,
          myValueUgx: round(held + m.lp.accruedUgx * share, 2),
        };
      });
      return this.ok({ pools });
    }

    if (method === 'POST' && seg[1] === 'pools' && seg[3] === 'add' && me) {
      const r = this.engine.addLiquidity(me, seg[2], body.amountUgx);
      return r.error ? this.bad(r.error) : this.ok({ user: publicUser(me) });
    }

    if (method === 'POST' && seg[1] === 'pools' && seg[3] === 'remove' && me) {
      const r = this.engine.removeLiquidity(me, seg[2], body.sharePct);
      return r.error ? this.bad(r.error) : this.ok({ user: publicUser(me), result: r });
    }

    // ----- vaults -----
    if (method === 'GET' && path === '/api/vaults' && me) {
      const vaults = s.vaults.map((v) => ({
        id: v.id, name: v.name, desc: v.desc, status: v.status, apyHint: v.apyHint,
        tvlUgx: round(v.tvlUgx, 0), myStakeUgx: round(v.members[me.id] || 0, 2),
      }));
      return this.ok({ vaults });
    }

    if (method === 'POST' && seg[1] === 'vaults' && seg[3] === 'join' && me) {
      const r = this.engine.joinVault(me, seg[2], body.amountUgx);
      return r.error ? this.bad(r.error) : this.ok({ user: publicUser(me) });
    }

    if (method === 'POST' && seg[1] === 'vaults' && seg[3] === 'leave' && me) {
      const r = this.engine.leaveVault(me, seg[2]);
      return r.error ? this.bad(r.error) : this.ok({ user: publicUser(me) });
    }

    // ----- alerts -----
    if (method === 'POST' && path === '/api/alerts' && me) {
      const r = this.engine.createAlert(me, body);
      return r.error ? this.bad(r.error) : this.ok({ alert: r.alert });
    }

    if (method === 'DELETE' && seg[1] === 'alerts' && seg[2] && me) {
      s.alerts = s.alerts.filter((a) => !(a.id === seg[2] && a.userId === me.id));
      this.engine.save();
      return this.ok({ ok: true });
    }

    // ----- admin -----
    if (seg[1] === 'admin') {
      const admin = this.requireAdmin(req);
      if (!admin) return this.bad('Admin only', 403);

      if (method === 'GET' && path === '/api/admin/watchtower') {
        const users = Object.values(s.users).filter((u) => u.role !== 'admin');
        const openNotional = users.reduce((sum, u) => sum + u.positions.reduce((ps, p) => {
          const m = s.markets[p.pair];
          if (!m) return ps;
          return ps + p.qtyBase * this.engine.midUgx(m);
        }, 0), 0);
        return this.ok({
          paused: s.paused,
          treasury: s.treasury,
          bots: { ...s.bots, capitalUgx: this.engine.houseEquityUgx() },
          stats: {
            users: users.length,
            totalBalancesUgx: round(users.reduce((a, u) => a + u.balance, 0), 0),
            openPositions: users.reduce((a, u) => a + u.positions.length, 0),
            openNotionalUgx: round(openNotional, 0),
            pendingDeposits: s.deposits.filter((d) => d.status === 'pending').length,
            pendingWithdrawals: s.withdrawals.filter((w) => w.status === 'pending').length,
            lpTotalUgx: round(Object.values(s.markets).reduce((a, m) => a + m.lp.totalUgx, 0), 0),
            vaultTvlUgx: round(s.vaults.reduce((a, v) => a + v.tvlUgx, 0), 0),
          },
          markets: Object.values(s.markets).map((m) => ({
            id: m.id,
            priceUgx: round(this.engine.midUgx(m), 2),
            thetaUgx: round(m.thetaUgx, 2),
            spreadBps: m.effectiveSpreadBps,
            houseInventoryUgx: round(m.houseInvBase * m.thetaUgx, 0),
            netDemandUgx: round(m.netDemandUgx, 0),
            volume24h: round(m.volumeUgx24h, 0),
            lpUgx: round(m.lp.totalUgx, 0),
          })),
          recentUsers: users.slice(-20).reverse().map((u) => ({ username: u.username, balance: u.balance, positions: u.positions.length })),
        });
      }

      if (method === 'POST' && path === '/api/admin/pause') {
        s.paused = !!body.paused;
        this.engine.save();
        return this.ok({ paused: s.paused });
      }

      if (method === 'POST' && path === '/api/admin/bots') {
        if (typeof body.enabled === 'boolean') s.bots.enabled = body.enabled;
        if (body.fundUgx) s.bots.capitalUgx = round(s.bots.capitalUgx + Number(body.fundUgx), 2);
        this.engine.save();
        return this.ok({ bots: s.bots });
      }

      if (method === 'POST' && path === '/api/admin/treasury') {
        if (body.fundUgx) {
          s.treasury.balanceUgx = round(s.treasury.balanceUgx + Number(body.fundUgx), 2);
        }
        this.engine.save();
        return this.ok({ treasury: s.treasury });
      }

      if (method === 'POST' && path === '/api/admin/seed') {
        for (const [sym, ugx] of Object.entries(body.prices || {})) {
          const c = s.commodities[sym];
          if (c && Number(ugx) > 0) c.ugx = Number(ugx);
        }
        this.engine.save();
        return this.ok({ commodities: s.commodities });
      }

      if (method === 'GET' && path === '/api/admin/deposits') {
        return this.ok({ deposits: s.deposits.slice(0, 100) });
      }

      if (method === 'POST' && seg[2] === 'deposits' && seg[4] === 'review') {
        const d = s.deposits.find((x) => x.id === seg[3]);
        if (!d || d.status !== 'pending') return this.bad('Deposit not found or already processed');
        const approve = body.approve === true;
        d.status = approve ? 'approved' : 'rejected';
        d.reviewedAt = now();
        if (approve) {
          const u = s.users[d.userId];
          if (u) {
            u.balance = round(u.balance + d.amount, 2);
            this.engine.logTx(u, 'deposit', d.amount, `Deposit approved (${d.network} tx ${d.txId})`);
          }
        }
        this.engine.save();
        return this.ok({ deposit: d });
      }

      if (method === 'GET' && path === '/api/admin/withdrawals') {
        return this.ok({ withdrawals: s.withdrawals.slice(0, 100), treasuryBalance: s.treasury.balanceUgx });
      }

      if (method === 'POST' && seg[2] === 'withdrawals' && seg[4] === 'review') {
        const w = s.withdrawals.find((x) => x.id === seg[3]);
        if (!w || w.status !== 'pending') return this.bad('Withdrawal not found or already processed');
        const approve = body.approve === true;
        w.status = approve ? 'paid' : 'rejected';
        w.reviewedAt = now();
        const u = s.users[w.userId];
        if (approve) {
          if (s.treasury.balanceUgx < w.amount) {
            w.status = 'pending';
            return this.bad('Treasury has insufficient funds to pay this withdrawal');
          }
          s.treasury.balanceUgx = round(s.treasury.balanceUgx - w.amount, 2);
          s.treasury.paidOutUgx = round(s.treasury.paidOutUgx + w.amount, 2);
          if (u) this.engine.logTx(u, 'withdraw', -w.amount, `Withdrawal paid to ${w.phone}`);
        } else if (u) {
          u.balance = round(u.balance + w.amount, 2);
          this.engine.logTx(u, 'withdraw_refund', w.amount, 'Withdrawal rejected - funds returned');
        }
        this.engine.save();
        return this.ok({ withdrawal: w });
      }
    }

    return { status: 404, json: { error: 'Not found' } };
  }

  ok(json) {
    return { status: 200, json };
  }

  bad(error, status = 400) {
    return { status, json: { error } };
  }
}

module.exports = { Api, publicUser };
