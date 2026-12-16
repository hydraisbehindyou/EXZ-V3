# EXZ V3 — Discord Soundboard Panel

Web panel to control Discord bots/self-bots in voice channels: join, play an
uploaded sound library at adjustable volume, loop, disconnect/rejoin, and
mute/unmute the panel's own audio.

## Run locally

```bash
cp .env.example .env   # fill in BOT_TOKENS / SELF_BOT_TOKENS / PANEL_PASSWORD
npm install
npm start
```

Open http://localhost:3000 and log in with `PANEL_PASSWORD`.

## Deploy on Railway

1. Push this repo to GitHub.
2. In Railway: **New Project → Deploy from GitHub repo** and pick this repo.
3. **Variables** tab — add:
   - `BOT_TOKENS` and/or `SELF_BOT_TOKENS` (comma-separated tokens)
   - `PANEL_PASSWORD` (choose a strong password)
   - `DATA_DIR=/data`
4. **Volumes** — add a volume mounted at `/data` so uploads, `activity-log.json`
   and `bot-settings.json` survive redeploys.
5. **Settings → Networking → Generate Domain** to get a public URL.
   `railway.json` uses `/healthz` as the healthcheck; `PORT` is injected by Railway.
