# syntax=docker/dockerfile:1
#
# REA (Reverse Engineer Anything) in a container.
#
# Runs the REA MCP server over stdio -- and the `rea` CLI -- on a pinned, supported
# Node.js, so any MCP client can launch REA without a local Node/npm install.
#
#   docker build -t rea .
#   # MCP server (stdio) -- point your agent's server command at this:
#   docker run --rm -i -v "$PWD:/work:ro" rea
#   # CLI:
#   docker run --rm -v "$PWD:/work:ro" rea doctor
#   docker run --rm -v "$PWD:/work:ro" rea --help
#
# Deep NATIVE analysis (Ghidra/Hopper/IDA/Kuna) needs an external engine; static
# JavaScript, archive, package and binary-parsing tools work without one. See
# docs/getting-started/docker.md to mount a target and enable engines.

FROM node:24-bookworm-slim

# OS tools REA's non-engine analyzers may invoke (type detection, objdump, unzip,
# and python3 for some bundled bridges).
RUN apt-get update && apt-get install -y --no-install-recommends \
      ca-certificates git file binutils xxd unzip python3 \
    && rm -rf /var/lib/apt/lists/*

# Pin the REA release. Override at build time: --build-arg REA_VERSION=x.y.z
ARG REA_VERSION=7.0.0
RUN npm install --global "rea-agents@${REA_VERSION}" && npm cache clean --force

LABEL org.opencontainers.image.title="REA" \
      org.opencontainers.image.description="Reverse Engineer Anything -- CLI and MCP server" \
      org.opencontainers.image.source="https://github.com/morluto/rea" \
      org.opencontainers.image.licenses="MIT"

# Non-root. Mount analysis targets read-only at /work.
RUN mkdir -p /work && chown node:node /work
USER node
WORKDIR /work

# Default launches the MCP server over stdio; override with any `rea` subcommand.
ENTRYPOINT ["rea"]
CMD ["mcp"]
