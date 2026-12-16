# A bot's computer with Claude Code and Codex on it. Build it once, then point bott at it:
#   docker build -t bott-computer docker/computer
#   BOTT_DOCKER_IMAGE=bott-computer
FROM node:22-bookworm-slim

RUN apt-get update \
 && apt-get install -y --no-install-recommends git curl ca-certificates python3 ripgrep procps \
 && rm -rf /var/lib/apt/lists/*

RUN npm install -g @anthropic-ai/claude-code @openai/codex && npm cache clean --force

# Claude Code and Codex keep their settings and sign-in here; bott mounts a volume of its own on it.
ENV CLAUDE_CONFIG_DIR=/claude
ENV CODEX_HOME=/claude/codex
RUN mkdir -p /claude/codex /workspace
WORKDIR /workspace
