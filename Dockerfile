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

# ---------------------------------------------------------------------------
# base: core OS + REA. Everything else is additive.
# ---------------------------------------------------------------------------
FROM node:24-bookworm-slim@${BASE_DIGEST} AS base
SHELL ["/bin/sh", "-euxc"]
RUN --mount=type=cache,target=/var/cache/apt,sharing=locked \
    --mount=type=cache,target=/var/lib/apt,sharing=locked \
    apt-get update && apt-get install -y --no-install-recommends \
      ca-certificates curl git file binutils xxd unzip procps python3
ARG REA_VERSION
RUN --mount=type=cache,target=/root/.npm,sharing=locked \
    npm install --global "rea-agents@${REA_VERSION}"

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
# runtime: the shipped image. Every WITH_<tool>=1 enables one feature.
# ---------------------------------------------------------------------------
FROM base AS runtime

ARG WITH_JDK=0
ARG WITH_APKTOOL=0
ARG WITH_JADX=0
ARG WITH_ADB=0
ARG WITH_FRIDA=0
ARG WITH_GDB=0
ARG WITH_YARA=0
ARG WITH_PLAYWRIGHT=0
ARG WITH_GHIDRA=0

# One apt layer for every selected OS tool.
RUN --mount=type=cache,target=/var/cache/apt,sharing=locked \
    --mount=type=cache,target=/var/lib/apt,sharing=locked \
    apt-get update && apt-get install -y --no-install-recommends \
      $([ "$WITH_JDK$WITH_APKTOOL$WITH_JADX" != "000" ] && [ "$WITH_GHIDRA" != "1" ] && echo default-jdk-headless) \
      $([ "$WITH_ADB" = "1" ] && echo android-tools-adb) \
      $([ "$WITH_FRIDA" = "1" ] && echo python3-pip) \
      $([ "$WITH_GDB" = "1" ] && echo gdb gdb-multiarch) \
      $([ "$WITH_YARA" = "1" ] && echo yara) \
      ; apt-get clean

# JDK — Ghidra 12.2+ needs JDK 25 (Temurin). Otherwise use Debian default-jdk.
RUN if [ "$WITH_GHIDRA" = "1" ]; then \
      ln -sfn /opt/jdk-temurin /opt/jdk; \
    elif [ "$WITH_JDK$WITH_APKTOOL$WITH_JADX" != "000" ]; then \
      ln -sfn /usr/lib/jvm/default-java /opt/jdk; \
    fi

# Pull each selected tool from its downloader stage.
COPY --from=fetch-apktool /out/apktool     /tmp/with-apktool/apktool
COPY --from=fetch-apktool /out/apktool.jar /tmp/with-apktool/apktool.jar
COPY --from=fetch-jadx    /out/jadx-headless-mcp.jar /tmp/with-jadx/jadx-headless-mcp.jar
COPY --from=fetch-temurin /out/jdk         /tmp/with-ghidra/jdk-temurin
COPY --from=fetch-ghidra  /out/ghidra      /tmp/with-ghidra/ghidra
RUN if [ "$WITH_APKTOOL" = "1" ]; then mv /tmp/with-apktool/apktool /usr/local/bin/ && mv /tmp/with-apktool/apktool.jar /usr/local/bin/; fi \
 && if [ "$WITH_JADX"    = "1" ]; then mv /tmp/with-jadx/jadx-headless-mcp.jar /opt/; fi \
 && if [ "$WITH_GHIDRA"  = "1" ]; then mv /tmp/with-ghidra/jdk-temurin /opt/ && mv /tmp/with-ghidra/ghidra /opt/; fi \
 && rm -rf /tmp/with-*

RUN if [ "$WITH_FRIDA" = "1" ]; then \
      pip3 install --no-cache-dir --break-system-packages frida-tools; \
    fi

ARG PLAYWRIGHT_VERSION
RUN if [ "$WITH_PLAYWRIGHT" = "1" ]; then \
      mkdir -p /ms-playwright \
      && npx --yes "playwright@${PLAYWRIGHT_VERSION}" install --with-deps chromium \
      && chmod -R a+rX /ms-playwright; \
    fi

ENV JAVA_HOME=/opt/jdk \
    PATH=/opt/jdk/bin:/usr/local/bin:/usr/bin:/bin \
    REA_APKTOOL_COMMAND=/usr/local/bin/apktool \
    REA_JADX_MCP_JAR=/opt/jadx-headless-mcp.jar \
    REA_JADX_HEAP_MIB=8192 \
    ADB_SERVER_SOCKET=tcp:adb:5037 \
    PLAYWRIGHT_BROWSERS_PATH=/ms-playwright \
    GHIDRA_INSTALL_DIR=/opt/ghidra

LABEL org.opencontainers.image.title="REA" \
      org.opencontainers.image.description="Reverse Engineer Anything — CLI and MCP server" \
      org.opencontainers.image.source="https://github.com/morluto/rea" \
      org.opencontainers.image.licenses="MIT"

RUN mkdir -p /work && chown node:node /work
USER node
WORKDIR /work

ENTRYPOINT ["rea"]
CMD ["mcp"]
