# A bot's computer with the Claude and ChatGPT coding CLIs on it. Build it once, then point bott at it:
#   docker build -t bott-computer docker/computer
#   BOTT_DOCKER_IMAGE=bott-computer
FROM node:22-bookworm-slim

RUN apt-get update \
 && apt-get install -y --no-install-recommends git curl ca-certificates python3 ripgrep procps \
 && rm -rf /var/lib/apt/lists/*

RUN npm install -g @anthropic-ai/claude-code @openai/codex && npm cache clean --force

# Both CLIs keep their settings and sign-in here; bott mounts a volume of its own on it.
ENV CLAUDE_CONFIG_DIR=/claude
ENV CODEX_HOME=/claude/chatgpt
RUN mkdir -p /claude/chatgpt /workspace
WORKDIR /workspace
