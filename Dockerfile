# Trading agent image for Fly / Railway / Render. Run with ANTHROPIC_API_KEY and DESK_PASSWORD (DESK_URL optional; see docs/RUNBOOK.md).
FROM oven/bun:1.4.0
WORKDIR /app
COPY package.json bun.lock ./
COPY agent/package.json agent/
COPY backend/package.json backend/
COPY client/package.json client/
COPY frontend/package.json frontend/
COPY tui/package.json tui/
RUN bun install --frozen-lockfile --production
COPY PLAYBOOK.md ./
COPY agent/src agent/src
COPY backend/src backend/src
COPY client/src client/src
ENV AGENT_STATE_DIR=/data
RUN mkdir -p /data && chown bun:bun /data
USER bun
CMD ["bun", "run", "agent"]
