# Agent runbook

The agent is one process: `bun run agent`. It trades through the desk API, so it can run on any host that can reach the internet. Control it from the desk's **Agent** tab (or `g` in the TUI): pause, dry-run, tick now, thresholds.

## What it needs

| Setting | Required | Notes |
| --- | --- | --- |
| bun | yes | `curl -fsSL https://bun.sh/install \| bash`, then `bun install` in the repo |
| `ANTHROPIC_API_KEY` | yes | |
| `DESK_PASSWORD` | yes | same value as the desk's `APP_PASSWORD` |
| `DESK_URL` | yes | e.g. `https://propr-desk-xi.vercel.app` |
| `AGENT_STATE_DIR` | no | where `THESIS.md` and `journal.md` live; defaults to `agent/`. Point it at a persistent volume, or the thesis and journal reset on every restart |
| `AGENT_HOST` | no | label on the status card; defaults to the hostname |
| `PORT`, `PUBLIC_URL` | no | health endpoint, and a self-ping through the public URL for hosts that pause idle servers (Ample). Not needed elsewhere |
| `DRY_RUN=1` | no | forces dry-run regardless of the desk setting |

Thresholds and intervals (`TICK_SECONDS`, `MOVE_PCT`, ...) are only the fallback until the first heartbeat reply; after that the desk's settings rule.

## Is it down?

The Agent tab shows a green pulsing dot while heartbeats arrive (every ~30s) and a red **stale** dot after 5 minutes without one. The card also shows the live `host`. If the agent loses the desk it keeps trading on its last config and retries; exchange-side stop-loss and take-profit orders keep protecting positions either way.

## Never run two agents

Two agents place duplicate orders. **Stop the old one first**, then start the new one, and check that the card's `host` is the machine you expect. To move hosts: pause from the desk, stop the old host, start the new one, wait for the dot to go green on the new host, then resume. Copy `THESIS.md` and `journal.md` to the new state dir to keep context (otherwise the thesis is re-seeded from `PLAYBOOK.md`).

## Ample (current)

```sh
cd propr-desk && bun install
export ANTHROPIC_API_KEY=... DESK_PASSWORD=... DESK_URL=https://propr-desk-xi.vercel.app PORT=8080 PUBLIC_URL=https://<app>.ample.run
bun run agent
```
Run it as an Ample service (`ample_service_start`, public) so `PORT`/`PUBLIC_URL` keep it awake.

## Fly.io (Machine with a volume)

```sh
fly launch --no-deploy --name propr-agent --dockerfile Dockerfile   # decline Postgres/Redis; remove any [http_service] block so nothing is exposed
fly volumes create agent_data --size 1
fly secrets set ANTHROPIC_API_KEY=... DESK_PASSWORD=... DESK_URL=https://propr-desk-xi.vercel.app
# fly.toml: [[mounts]] source = "agent_data", destination = "/data"   and   [env] AGENT_HOST = "fly"
fly deploy --ha=false   # one machine, always on
```

## Railway

```sh
railway init && railway up                     # builds the Dockerfile
railway variables --set ANTHROPIC_API_KEY=... --set DESK_PASSWORD=... --set DESK_URL=https://propr-desk-xi.vercel.app --set AGENT_HOST=railway
# dashboard: add a Volume mounted at /data (AGENT_STATE_DIR is already /data in the image)
```

## Plain VPS with systemd

```sh
git clone <repo> /opt/propr-desk && cd /opt/propr-desk && bun install
sudo tee /etc/propr-agent.env >/dev/null <<'ENV'
ANTHROPIC_API_KEY=...
DESK_PASSWORD=...
DESK_URL=https://propr-desk-xi.vercel.app
AGENT_STATE_DIR=/var/lib/propr-agent
ENV
sudo chmod 600 /etc/propr-agent.env && sudo mkdir -p /var/lib/propr-agent
sudo tee /etc/systemd/system/propr-agent.service >/dev/null <<'UNIT'
[Unit]
Description=propr-desk trading agent
After=network-online.target
[Service]
WorkingDirectory=/opt/propr-desk
EnvironmentFile=/etc/propr-agent.env
ExecStart=/usr/local/bin/bun run agent
Restart=always
RestartSec=10
[Install]
WantedBy=multi-user.target
UNIT
sudo systemctl daemon-reload && sudo systemctl enable --now propr-agent
journalctl -u propr-agent -f
```
