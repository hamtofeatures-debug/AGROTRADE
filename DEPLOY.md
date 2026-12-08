# Deploying AGROTRADE without losing user data

## Where the data lives

All users, balances, positions, history, pools and vaults are stored in one JSON file:

- default: `data/state.json` (created automatically, written atomically)
- a daily snapshot is rotated in `data/backups/` (the last 14 days are kept)

`data/` is in `.gitignore`, so pushing to GitHub **never** touches or deletes the server's data. If your user data disappears after a deploy, the cause is the hosting platform, not the code:

- Free tiers (Render free instance, Heroku basic dynos, most container platforms) use an **ephemeral disk**: every new deploy starts from a clean file system, so `data/state.json` is wiped.

## The fix: put the state file on a persistent volume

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

## Keeping the bots trading while everyone is offline

The market engine runs entirely on the server: the 10 ms bot loop, the background house flow and the candle recorder all keep working whether or not any user has the app open. Users who log back in find the market exactly where the bots carried it to, and the app shows the trends that were printed while they were away (offline snapshot).

Two things can stop the bots — both are hosting settings, not code:

1. **Idle sleep.** Free tiers (Render free instance, most similar platforms) put a service to sleep after ~15 minutes with no incoming requests. While asleep, no trading happens — the market freezes at its last state and resumes from there on the next visit. To keep the market alive 24/7, set the environment variable:

   ```
   AGRO_KEEPALIVE_URL=https://your-app.onrender.com
   ```

   The server then pings itself every 10 minutes so the host never sleeps it. Alternatively, point a free external monitor (UptimeRobot, cron-job.org) at the app's URL every 5–10 minutes, or use a paid instance, which never sleeps.

2. **Market hours.** By design the market is open Monday 00:00 → Saturday 00:00 EAT. During the weekend close the bots rest and prices hold flat until Monday open.

## Restoring from a backup

1. Stop the server.
2. Copy the backup over the state file:

   ```bash
   cp data/backups/state-2025-01-31.json data/state.json
   ```

3. Start the server again.

## What resets and what never resets

On every boot the app re-applies the hardcoded market seeds (pair microstructure: theta, depth, spread, impact) from the code — that is by design and does not lose anything. User accounts, balances, positions, deposits, withdrawals, KYC records, vaults and history are read from the state file and are preserved as long as the file itself is on persistent storage.
