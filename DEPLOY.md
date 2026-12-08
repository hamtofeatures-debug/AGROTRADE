# Deploying AGROTRADE without losing user data

## Where the data lives

All users, balances, positions, history, pools and vaults are stored in one JSON file:

- default: `data/state.json` (created automatically, written atomically)
- a daily snapshot is rotated in `data/backups/` (the last 14 days are kept)

`data/` is in `.gitignore`, so pushing to GitHub **never** touches or deletes the server's data. If your user data disappears after a deploy, the cause is the hosting platform, not the code:

- Free tiers (Render free instance, Heroku basic dynos, most container platforms) use an **ephemeral disk**: every new deploy starts from a clean file system, so `data/state.json` is wiped.

## Option A (recommended): store the data in Neon Postgres

The engine can keep its entire state (users, balances, positions, history, market data) in a Postgres database instead of the server's disk — a Neon free-tier database is enough and survives every deploy with no upgrade needed.

1. In Neon, copy the **pooled connection string** (the one containing `-pooler`).
2. In Render: your service → **Environment** → add:

   ```
   DATABASE_URL=postgresql://neondb_owner:YOUR-PASSWORD@ep-xxxx-pooler...neon.tech/neondb?sslmode=require
   ```

   (The value is the whole connection string — no quotes.)

3. Save — Render redeploys. On boot the app creates two tables (`agrotrade_state`, `agrotrade_backups`) and loads the state from the database. The log shows `Storage: database (DATABASE_URL)`.

Notes:

- The local `data/state.json` keeps mirroring every save as a fallback; if the database is ever unreachable at boot, the app runs from the file instead of going down.
- One snapshot per day is written to the `agrotrade_backups` table (the last 14 days are kept), in addition to the local daily backups.
- The keep-alive variable below is still recommended: it stops the host from sleeping the service, which would pause the bots between user visits.
- Existing file data is not migrated automatically — deploy the database setting once, then register users (or copy the file content into the `agrotrade_state` row) if you need the old accounts.

## Option B: put the state file on a persistent volume

The server reads the state file path from the `AGROTRADE_STATE` environment variable (a full file path). Point it at any directory that lives on a persistent disk and the data survives every deploy — the app creates the directory automatically if it is missing.

### Render

1. Upgrade the service to a paid instance type (persistent disks are not available on the free tier).
2. Service **Settings → Disks → Add disk**, mount path `/var/data/agrotrade`.
3. Add the environment variable:

   ```
   AGROTRADE_STATE=/var/data/agrotrade/state.json
   ```

4. Redeploy once — from then on every deploy keeps all users, balances and history.

### VPS / Docker

Mount a volume over the data directory and keep the default path:

```bash
docker run -v /srv/agrotrade-data:/app/data -p 3000:3000 agrotrade
```

or simply run on the host (no container) — the file then lives at `<repo>/data/state.json` and survives deploys made with `git pull`.

### Fly.io / Railway / others

Mount a persistent volume (e.g. at `/app/data` or `/var/data/agrotrade`) and set `AGROTRADE_STATE` to the state file path inside that volume, exactly as for Render.

## Restoring from a backup

1. Stop the server.
2. Copy the backup over the state file:

   ```bash
   cp data/backups/state-2025-01-31.json data/state.json
   ```

3. Start the server again.

## What resets and what never resets

On every boot the app re-applies the hardcoded market seeds (pair microstructure: theta, depth, spread, impact) from the code — that is by design and does not lose anything. User accounts, balances, positions, deposits, withdrawals, KYC records, vaults and history are read from the state file and are preserved as long as the file itself is on persistent storage.
