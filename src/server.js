'use strict';

const http = require('http');
const fs = require('fs');
const path = require('path');
const { Engine } = require('./engine');
const { Api } = require('./api');

const PORT = Number(process.env.PORT) || 3000;
const PUBLIC_DIR = path.join(__dirname, '..', 'public');

const MIME = {
  '.html': 'text/html; charset=utf-8',
  '.js': 'text/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.json': 'application/json',
  '.webmanifest': 'application/manifest+json',
  '.svg': 'image/svg+xml',
  '.png': 'image/png',
  '.ico': 'image/x-icon',
};

const engine = new Engine();

const api = new Api(engine);

function send(res, status, json) {
  const data = JSON.stringify(json);
  res.writeHead(status, {
    'Content-Type': 'application/json',
    'Content-Length': Buffer.byteLength(data),
    'Cache-Control': 'no-store',
  });
  res.end(data);
}

function readBody(req) {
  return new Promise((resolve, reject) => {
    let size = 0;
    const chunks = [];
    req.on('data', (c) => {
      size += c.length;
      if (size > 256 * 1024) {
        reject(new Error('Body too large'));
        req.destroy();
        return;
      }
      chunks.push(c);
    });
    req.on('end', () => {
      if (!chunks.length) return resolve({});
      try {
        resolve(JSON.parse(Buffer.concat(chunks).toString('utf8')));
      } catch (_) {
        resolve({});
      }
    });
    req.on('error', reject);
  });
}

function serveStatic(req, res, pathname) {
  if (pathname === '/GUIDE.md' || pathname === '/TERMS.md' || pathname === '/README.md') {
    const rootDoc = path.join(__dirname, '..', pathname.slice(1));
    fs.readFile(rootDoc, (err, data) => {
      if (err) {
        res.writeHead(404);
        return res.end('Not found');
      }
      res.writeHead(200, { 'Content-Type': 'text/markdown; charset=utf-8' });
      res.end(data);
    });
    return;
  }
  let file = pathname === '/' ? '/index.html' : pathname;
  const full = path.normalize(path.join(PUBLIC_DIR, file));
  if (!full.startsWith(PUBLIC_DIR)) {
    res.writeHead(403);
    return res.end('Forbidden');
  }
  fs.readFile(full, (err, data) => {
    if (err) {
      // SPA fallback for unknown non-API paths
      fs.readFile(path.join(PUBLIC_DIR, 'index.html'), (err2, index) => {
        if (err2) {
          res.writeHead(404);
          return res.end('Not found');
        }
        res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' });
        res.end(index);
      });
      return;
    }
    const ext = path.extname(full).toLowerCase();
    res.writeHead(200, { 'Content-Type': MIME[ext] || 'application/octet-stream' });
    res.end(data);
  });
}

const server = http.createServer(async (req, res) => {
  const url = new URL(req.url, `http://localhost:${PORT}`);
  req.url = url;

  if (url.pathname.startsWith('/api/')) {
    let body = {};
    if (['POST', 'PUT', 'PATCH', 'DELETE'].includes(req.method)) {
      try {
        body = await readBody(req);
      } catch (e) {
        return send(res, 413, { error: e.message });
      }
    }
    const result = await api.handle(req, res, body);
    if (result === null) return send(res, 404, { error: 'Not found' });
    return send(res, result.status, result.json);
  }

  serveStatic(req, res, url.pathname);
});

// Boot: load the state (database when DATABASE_URL is set, otherwise the local
// file) BEFORE opening the port, so no request is served against an empty market.
(async () => {
  await engine.start();
  seedAdmin();
  server.listen(PORT, () => {
    console.log(`AGROTRADE running on http://localhost:${PORT}`);
    console.log(`Storage: ${engine.storage === 'postgres' ? 'database (DATABASE_URL)' : 'local state file'}`);
  });
})();

// Seed admin account if missing. The admin's password is a 12-word phrase,
// printed to this console exactly once (or supplied via AGRO_ADMIN_PHRASE).
function seedAdmin() {
  const crypto = require('crypto');
  const { generatePhrase, hashPhrase, PHRASE_LENGTH } = require('./auth');
  const s = engine.state;
  if (!Object.values(s.users).some((u) => u.role === 'admin')) {
    let phrase = null;
    const envPhrase = (process.env.AGRO_ADMIN_PHRASE || '').trim().split(/\s+/).filter(Boolean);
    if (envPhrase.length >= PHRASE_LENGTH) {
      phrase = envPhrase.slice(0, PHRASE_LENGTH).map((w) => w.toLowerCase());
    } else {
      phrase = generatePhrase();
    }
    const salt = crypto.randomBytes(16).toString('hex');
    const id = `usr_${crypto.randomBytes(8).toString('hex')}`;
    s.users[id] = {
      id,
      username: 'admin',
      role: 'admin',
      salt,
      phraseHashes: hashPhrase(phrase, salt),
      balance: 0,
      positions: [],
      pendingOrders: [],
      liquidity: {},
      txs: [],
      createdAt: Date.now(),
    };
    engine.save();
    console.log('=== ADMIN ACCOUNT CREATED ===');
    console.log('Username: admin');
    console.log('Recovery phrase (WRITE THIS DOWN - shown only this once):');
    phrase.forEach((w, i) => console.log(`  ${i + 1}. ${w}`));
    console.log('=============================');
  }
}

function shutdown() {
  engine.stop();
  server.close(() => process.exit(0));
  setTimeout(() => process.exit(0), 1500);
}
process.on('SIGINT', shutdown);
process.on('SIGTERM', shutdown);
