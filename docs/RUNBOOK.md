# Agent runbook

The agent is one process: `bun run agent`. It trades through the desk API, so it can run on any host that can reach the internet. Control it from the desk's **Agent** tab (or `g` in the TUI): pause, dry-run, tick now, thresholds.

## Desk prerequisite

The agent's config, heartbeats and tick history live in a **private Vercel Blob store** that only the desk touches. Before pointing an agent at a desk:

1. Connect a Blob store to the Vercel project (Storage tab); this sets `BLOB_READ_WRITE_TOKEN` for all environments.
2. Deploy this version of the desk. Without the store the Agent tab and `/api/agent` return errors, and a new agent starts paused (see "When the desk is down").

The agent itself never gets the Blob token.

## What the agent needs

| Setting | Required | Notes |
| --- | --- | --- |
| bun | yes | `curl -fsSL https://bun.sh/install \| bash`, then `bun install` in the repo |
| `ANTHROPIC_API_KEY` | yes | |
| `DESK_PASSWORD` | yes | same value as the desk's `APP_PASSWORD` |
| `DESK_URL` | no | defaults to `https://propr-desk-xi.vercel.app`; set it for any other desk |
| `AGENT_STATE_DIR` | no | where `THESIS.md`, `journal.md` and `agent-config.json` live; defaults to `agent/`. Point it at a persistent volume, or the thesis, journal and saved config reset on every restart |
| `NTFY_TOPIC` | no | phone alerts through ntfy (`NTFY_URL` overrides `https://ntfy.sh`). Without it the agent reads the trimmed contents of `AGENT_STATE_DIR/ntfy_topic`; with neither, alerts are off. Alerts carry only asset, side, quantity, prices, leverage and P&L (urgent: a position without a stop, emergency stops, failed upkeep, budget exhausted; high: position opened / closed / changed, stop-outs, breakeven moves; default: budget restricted, wake tuning) |
| `AGENT_HOST` | no | label on the status card; defaults to the hostname |
| `PORT`, `PUBLIC_URL` | no | health endpoint (answers `{"ok":true}` only) and a self-ping through the public URL for hosts that pause idle servers (Ample). Not needed elsewhere |
| `DRY_RUN=1` | no | forces dry-run regardless of the desk setting |

Thresholds and intervals (`TICK_SECONDS`, `MOVE_PCT`, ...) are only the fallback until the first heartbeat reply; after that the desk's settings rule. `bun run agent --once` does a single tick on env settings and does **not** contact the desk (no heartbeat, no pause or conflict handling): use it with `DRY_RUN=1`.

## Is it down?

The Agent tab shows a green pulsing dot while heartbeats arrive (every ~30s), an amber **degraded** dot when the last tick failed or none finished for 3x the tick interval (not shown while paused), and a red **stale** dot after 5 minutes without a heartbeat. The card also shows the live `host`. Exchange-side stop-loss and take-profit orders protect positions whatever the agent does.

## When the desk is down

- Running agent: keeps trading on its last config and retries every ~30s. Unsent tick reports are resent.
- Starting agent: retries for about a minute, then uses the last config saved in `AGENT_STATE_DIR/agent-config.json`. With no saved config it **starts paused** (no orders) and takes over as soon as the desk answers. The startup log line `config source: desk|saved|paused` says which happened.

## Never run two agents

Two agents place duplicate orders. The desk detects it: if a second `host` beats while the first beat less than 5 minutes ago, the Agent tab shows a red banner and **both agents pause themselves** (journaled, sticky until restart; they keep heartbeating).

To move hosts:
1. Pause from the desk. Open positions keep their exchange-side stops.
2. Stop **and disable** the old agent so nothing restarts it (see each host below). Wait for the dot to turn red (stale, up to 5 minutes). Starting the new host sooner makes it pause itself.
3. Move the state (below), start the new host, check the card shows the new `host` and a green dot.
4. Resume from the desk.

After a conflict: stop the host that should not run, then restart the other one.

## Moving state

Copy `THESIS.md` and `journal.md` from the old `AGENT_STATE_DIR` (default `agent/`) to the new one before starting, e.g. `scp old:/opt/propr-desk/agent/{THESIS.md,journal.md} .` and put them in the new state dir. `agent-config.json` is optional.

If the old host is dead and its disk is gone: the Agent tab keeps the last reported thesis and the last ~40 journal lines. Copy the **Thesis** text into `THESIS.md` and the **Journal tail** into `journal.md` in the new state dir. If you have neither, the thesis is re-seeded from `PLAYBOOK.md` and the journal starts empty.

## Rollback

Pin what you deploy: a git tag or sha for source hosts, an image tag (`propr-agent:<sha>`, never `latest`) for container hosts. To roll back:
1. Pause from the desk.
2. Check out the previous ref (`git checkout <tag> && bun install`) or redeploy the previous image (`fly deploy --image registry.fly.io/propr-agent:<previous>`, Railway: redeploy an earlier deployment).
3. Restart, confirm host and green dot, resume.

The desk (Vercel) rolls back separately via its deployments; the agent tolerates an older desk by keeping its last config.

## Ample (current)

```sh
cd propr-desk && bun install
export ANTHROPIC_API_KEY=... DESK_PASSWORD=... PORT=8080 PUBLIC_URL=https://<app>.ample.run
bun run agent
```
Run it as an Ample service (`ample_service_start`, public) so `PORT`/`PUBLIC_URL` keep it awake. To retire it: `ample_service_delete`, not just stop, or it comes back.

GitHub `main` is the source of truth. The service runs from `/srv/desk`, a git checkout of `main` with `AGENT_STATE_DIR=/data`. Never edit files there by hand. To ship a change:

1. Commit and push to `main`. Vercel deploys the desk from the push.
2. Sync the agent, then restart the service (`ample_service_restart`):
   ```sh
   cd /srv/desk && git fetch -q origin main && git reset --hard origin/main && /root/.bun/bin/bun install --frozen-lockfile
   ```
3. Check the Agent tab: the dot is green and `git -C /srv/desk rev-parse --short HEAD` matches the pushed commit.

`/data` (thesis, journal, saved config) is outside the checkout, so a sync never touches it.

## Fly.io (Machine with a volume)

```sh
fly launch --no-deploy --name propr-agent --dockerfile Dockerfile   # decline Postgres/Redis; remove any [http_service] block so nothing is exposed
fly volumes create agent_data --size 1
fly secrets set ANTHROPIC_API_KEY=... DESK_PASSWORD=...
# fly.toml: [[mounts]] source = "agent_data", destination = "/data"   and   [env] AGENT_HOST = "fly"
fly deploy --ha=false   # one machine, always on
fly ssh console -C "chown 1000:1000 /data"   # once: the image runs as the non-root bun user
```
Retire: `fly machine destroy <id> --force` (a stopped machine can be restarted by Fly).

## Railway

```sh
railway init && railway up                     # builds the Dockerfile
railway variables --set ANTHROPIC_API_KEY=... --set DESK_PASSWORD=... --set AGENT_HOST=railway --set RAILWAY_RUN_UID=0
# dashboard: add a Volume mounted at /data (AGENT_STATE_DIR is already /data in the image)
```
`RAILWAY_RUN_UID=0` lets the container write to the volume. Set the restart policy to "On failure" with a retry limit, not "Always", if you want a stopped service to stay stopped. Retire: delete the service.

## Plain VPS with systemd

```sh
git clone <repo> /opt/propr-desk && cd /opt/propr-desk && git checkout <tag> && bun install
sudo tee /etc/propr-agent.env >/dev/null <<'ENV'
ANTHROPIC_API_KEY=...
DESK_PASSWORD=...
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
Retire: `sudo systemctl disable --now propr-agent` (stop alone would come back on reboot).
