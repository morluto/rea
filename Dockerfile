# syntax=docker/dockerfile:1.7
#
# REA (Reverse Engineer Anything) container image.
# Multi-stage: each heavy download runs in its own cached stage; the runtime
# stage pulls only what each WITH_<tool>=1 build arg enables.

ARG BASE_DIGEST=sha256:f3690d9da7fcdea20facb2f14f08cbd0f6e442164d8b4bae44f11e850597b48f
ARG REA_VERSION=latest
ARG APKTOOL_VERSION=2.11.1
ARG JADX_VERSION=0.8.0
ARG JADX_SHA256=4b9a01c23845c123c217840182d2b5f2c26a7ca20dec3d08810b310fc80a2372
ARG PLAYWRIGHT_VERSION=1.56
ARG TEMURIN_JDK_MAJOR=25
ARG GHIDRA_URL=https://github.com/NationalSecurityAgency/ghidra/releases/download/Ghidra_12.2_build/ghidra_12.2_PUBLIC_20261016.zip
ARG GHIDRA_SHA256=

# Selector args must exist at global scope so they can parameterise FROM.
ARG WITH_APKTOOL=0
ARG WITH_JADX=0
ARG WITH_GHIDRA=0

# ---------------------------------------------------------------------------
# base: core OS + REA. Everything else is additive.
# ---------------------------------------------------------------------------
FROM node:24-bookworm-slim@${BASE_DIGEST} AS base
SHELL ["/bin/sh", "-euxc"]
RUN --mount=type=cache,target=/var/cache/apt,sharing=locked \
    --mount=type=cache,target=/var/lib/apt,sharing=locked \
    apt-get update \
 && apt-get install -y --no-install-recommends \
      ca-certificates curl git file binutils xxd unzip procps python3 netcat-openbsd \
 && apt-get clean \
 && rm -rf /var/lib/apt/lists/*
ARG REA_VERSION
RUN --mount=type=cache,target=/root/.npm,sharing=locked \
    npm install --global "rea-agents@${REA_VERSION}"

# ---------------------------------------------------------------------------
# empty-src: the "tool is off" source for conditional COPY. Keeps /out empty
# so the runtime COPY can always succeed without materialising a downloader.
# ---------------------------------------------------------------------------
FROM base AS empty-src
RUN mkdir -p /out

# ---------------------------------------------------------------------------
# Tool downloaders. Each stage caches on its own build args — flipping
# JADX_VERSION rebuilds only fetch-jadx, not the rest.
# ---------------------------------------------------------------------------
FROM base AS fetch-apktool
ARG APKTOOL_VERSION
RUN mkdir -p /out \
 && curl -fsSLo /out/apktool https://raw.githubusercontent.com/iBotPeaches/Apktool/master/scripts/linux/apktool \
 && curl -fsSLo /out/apktool.jar "https://bitbucket.org/iBotPeaches/apktool/downloads/apktool_${APKTOOL_VERSION}.jar" \
 && chmod +x /out/apktool /out/apktool.jar

FROM base AS fetch-jadx
ARG JADX_VERSION
ARG JADX_SHA256
RUN mkdir -p /out \
 && curl -fsSLo /out/jadx-headless-mcp.jar \
      "https://github.com/1013503897/jadx-headless-mcp/releases/download/v${JADX_VERSION}/jadx-headless-mcp-${JADX_VERSION}-all.jar" \
 && echo "${JADX_SHA256}  /out/jadx-headless-mcp.jar" | sha256sum -c -

FROM base AS fetch-temurin
ARG TEMURIN_JDK_MAJOR
RUN mkdir -p /out/jdk \
 && curl -fsSL "https://api.adoptium.net/v3/binary/latest/${TEMURIN_JDK_MAJOR}/ga/linux/x64/jdk/hotspot/normal/eclipse" -o /tmp/jdk.tgz \
 && tar -xzf /tmp/jdk.tgz -C /out/jdk --strip-components=1

FROM base AS fetch-ghidra
ARG GHIDRA_URL
ARG GHIDRA_SHA256
RUN curl -fsSLo /tmp/ghidra.zip "$GHIDRA_URL" \
 && if [ -n "$GHIDRA_SHA256" ]; then echo "${GHIDRA_SHA256}  /tmp/ghidra.zip" | sha256sum -c -; fi \
 && mkdir -p /out && unzip -q /tmp/ghidra.zip -d /out && mv /out/ghidra_*_PUBLIC /out/ghidra

# ---------------------------------------------------------------------------
# Conditional source selectors. BuildKit only builds stages reachable from
# the final COPY --from, so when WITH_X=0 the matching fetch-X stage is
# skipped entirely and nothing is downloaded or shipped. Variable expansion
# is only supported in FROM, not in COPY --from, so we alias each selected
# stage to a static name once and let the runtime stage COPY from that.
# ---------------------------------------------------------------------------
FROM empty-src       AS src-apktool-0
FROM fetch-apktool   AS src-apktool-1
FROM empty-src       AS src-jadx-0
FROM fetch-jadx      AS src-jadx-1
FROM empty-src       AS src-temurin-0
FROM fetch-temurin   AS src-temurin-1
FROM empty-src       AS src-ghidra-0
FROM fetch-ghidra    AS src-ghidra-1

FROM src-apktool-${WITH_APKTOOL} AS apktool-source
FROM src-jadx-${WITH_JADX}       AS jadx-source
FROM src-temurin-${WITH_GHIDRA}  AS temurin-source
FROM src-ghidra-${WITH_GHIDRA}   AS ghidra-source

# ---------------------------------------------------------------------------
# runtime: the shipped image. Every WITH_<tool>=1 enables one feature.
# ---------------------------------------------------------------------------
FROM base AS runtime

ARG WITH_JDK=0
ARG WITH_APKTOOL=0
ARG WITH_JADX=0
ARG WITH_ADB=0
ARG WITH_GDB=0
ARG WITH_YARA=0
ARG WITH_PLAYWRIGHT=0
ARG WITH_GHIDRA=0

# One apt layer per selected OS tool. Build the package list first so an
# empty selection skips `apt-get install` (which errors with no args), and
# chain with && so a failing `apt-get update` fails the whole RUN.
RUN --mount=type=cache,target=/var/cache/apt,sharing=locked \
    --mount=type=cache,target=/var/lib/apt,sharing=locked \
    set -eu; \
    PKGS=""; \
    [ "$WITH_ADB"  = "1" ] && PKGS="$PKGS android-tools-adb" || true; \
    [ "$WITH_GDB"  = "1" ] && PKGS="$PKGS gdb gdb-multiarch" || true; \
    [ "$WITH_YARA" = "1" ] && PKGS="$PKGS yara" || true; \
    # Debian JDK covers JADX/Apktool when Ghidra is off; WITH_GHIDRA brings Temurin 25.
    if [ "$WITH_GHIDRA" != "1" ] && \
       { [ "$WITH_JDK" = "1" ] || [ "$WITH_APKTOOL" = "1" ] || [ "$WITH_JADX" = "1" ]; }; then \
      PKGS="$PKGS default-jdk-headless"; \
    fi; \
    if [ -n "$PKGS" ]; then \
      apt-get update \
   && apt-get install -y --no-install-recommends $PKGS \
   && apt-get clean \
   && rm -rf /var/lib/apt/lists/*; \
    fi

# JDK — Ghidra 12.2+ needs JDK 25 (Temurin). Otherwise use Debian default-jdk.
RUN if [ "$WITH_GHIDRA" = "1" ]; then \
      ln -sfn /opt/jdk-temurin /opt/jdk; \
    elif [ "$WITH_JDK" = "1" ] || [ "$WITH_APKTOOL" = "1" ] || [ "$WITH_JADX" = "1" ]; then \
      ln -sfn /usr/lib/jvm/default-java /opt/jdk; \
    fi

# Conditional COPY: the *-source aliases above resolve to empty-src when the
# matching WITH_X flag is 0, so nothing from a downloader ever enters the
# image layers in the minimal build.
COPY --from=apktool-source /out /tmp/apktool-src
COPY --from=jadx-source    /out /tmp/jadx-src
COPY --from=temurin-source /out /tmp/temurin-src
COPY --from=ghidra-source  /out /tmp/ghidra-src
RUN set -e; \
    if [ "$WITH_APKTOOL" = "1" ]; then \
      mv /tmp/apktool-src/apktool     /usr/local/bin/apktool; \
      mv /tmp/apktool-src/apktool.jar /usr/local/bin/apktool.jar; \
    fi; \
    if [ "$WITH_JADX" = "1" ]; then \
      mv /tmp/jadx-src/jadx-headless-mcp.jar /opt/jadx-headless-mcp.jar; \
    fi; \
    if [ "$WITH_GHIDRA" = "1" ]; then \
      mv /tmp/temurin-src/jdk /opt/jdk-temurin; \
      mv /tmp/ghidra-src/ghidra /opt/ghidra; \
    fi; \
    rm -rf /tmp/apktool-src /tmp/jadx-src /tmp/temurin-src /tmp/ghidra-src

# Playwright: set PLAYWRIGHT_BROWSERS_PATH in the install command itself so
# Chromium lands in the shared directory, not root's $HOME cache (the runtime
# user is `node` and would otherwise lose access).
ARG PLAYWRIGHT_VERSION
RUN if [ "$WITH_PLAYWRIGHT" = "1" ]; then \
      mkdir -p /ms-playwright \
   && PLAYWRIGHT_BROWSERS_PATH=/ms-playwright \
        npx --yes "playwright@${PLAYWRIGHT_VERSION}" install --with-deps chromium \
   && chmod -R a+rX /ms-playwright; \
    fi

# Provider-path wrapper. Lives at `/usr/local/bin/rea` itself, not as a
# separate ENTRYPOINT, because `docker compose exec rea rea <cmd>` and
# `docker exec <ctr> rea <cmd>` BYPASS the image's ENTRYPOINT — a wrapper
# at any other path would never run for them, and REA would not see the
# bundled engines. Putting the wrapper at the `rea` name on PATH means
# every invocation flows through it. The `[ -z ]` guards preserve
# caller-supplied values (`-e REA_JADX_MCP_JAR=/mounted.jar` still wins
# over the bundled jar), per AGENTS.md's rule that formatted inputs and
# paths stay the caller's choice. The `-f`/`-d` checks keep `rea doctor`
# in a minimal image reporting `not_configured` rather than "broken".
RUN mv /usr/local/bin/rea /usr/local/bin/rea-npm
COPY --chmod=0755 <<'SCRIPT' /usr/local/bin/rea
#!/bin/sh
if [ -z "${REA_APKTOOL_COMMAND-}" ] && [ -x /usr/local/bin/apktool ]; then
  export REA_APKTOOL_COMMAND=/usr/local/bin/apktool
fi
if [ -z "${REA_JADX_MCP_JAR-}" ] && [ -f /opt/jadx-headless-mcp.jar ]; then
  export REA_JADX_MCP_JAR=/opt/jadx-headless-mcp.jar
fi
if [ -z "${GHIDRA_INSTALL_DIR-}" ] && [ -d /opt/ghidra ]; then
  export GHIDRA_INSTALL_DIR=/opt/ghidra
fi
exec /usr/local/bin/rea-npm "$@"
SCRIPT

ENV JAVA_HOME=/opt/jdk \
    PATH=/opt/jdk/bin:/usr/local/bin:/usr/bin:/bin \
    REA_JADX_HEAP_MIB=8192 \
    PLAYWRIGHT_BROWSERS_PATH=/ms-playwright

LABEL org.opencontainers.image.title="REA" \
      org.opencontainers.image.description="Reverse Engineer Anything — CLI and MCP server" \
      org.opencontainers.image.source="https://github.com/morluto/rea" \
      org.opencontainers.image.licenses="MIT"

RUN mkdir -p /work && chown node:node /work
USER node
WORKDIR /work

ENTRYPOINT ["rea"]
CMD ["mcp"]
