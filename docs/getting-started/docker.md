# Run REA in a container

The repository ships a root [`Dockerfile`](https://github.com/morluto/rea/blob/main/Dockerfile)
that runs the REA **MCP server** over stdio, and the `rea` **CLI**, on a supported
Node.js. Every analysis tool beyond REA's built-in parsers is opt-in through a
`WITH_<tool>=1` build arg, so a plain image stays small and you pay only for the
tools you turn on.

## Build

A minimal image (REA plus its built-in parsers, no engines):

```bash
docker build -t rea .
```

Enable the modules you need. Each is a build arg that defaults to `0`:

| Build arg           | Adds                                                    | Enables                                                                                                                    |
| ------------------- | ------------------------------------------------------- | -------------------------------------------------------------------------------------------------------------------------- |
| `WITH_JDK=1`        | `default-jdk-headless`                                  | explicit JDK (JADX/Apktool/Ghidra auto-pull it)                                                                            |
| `WITH_APKTOOL=1`    | Apktool wrapper + `apktool.jar` (pulls JDK)             | `decode-android-resources`, `inspect-apktool-client`                                                                       |
| `WITH_JADX=1`       | `jadx-headless-mcp` 0.8.0 (pulls JDK, SHA-256 verified) | `inspect-android-package`, `inspect-android-class`, `inspect-android-method`, `inspect-android-jni-bindings`               |
| `WITH_ADB=1`        | `android-tools-adb`                                     | every `*-adb-*` tool                                                                                                       |
| `WITH_GDB=1`        | `gdb` + `gdb-multiarch`                                 | `debug-with-gdb`                                                                                                           |
| `WITH_YARA=1`       | `yara`                                                  | `inspect-yara-matches`                                                                                                     |
| `WITH_PLAYWRIGHT=1` | Playwright + Chromium                                   | `capture-browser-scenario`, `capture-web-screenshot`, `inspect-web-*`, `discover-webmcp-tools`, `inspect-playwright-trace` |
| `WITH_GHIDRA=1`     | Ghidra 12.2 (pulls JDK)                                 | `analyze`, `decompile`, `function`, `inspect`, native call-graph tools                                                     |

Example — an image with the full Android stack and Ghidra:

```bash
docker build -t rea:android \
  --build-arg WITH_APKTOOL=1 \
  --build-arg WITH_JADX=1 \
  --build-arg WITH_ADB=1 \
  --build-arg WITH_GHIDRA=1 \
  .
```

REA's Frida support ships through its npm binding and is always available —
there is no `WITH_FRIDA` flag. If you also want the Python Frida CLI
(`frida-ls-devices`, `frida-trace`), install `frida-tools` yourself inside the
running container.

Pin a specific REA release with `--build-arg REA_VERSION=x.y.z`. Overridable
tool versions: `APKTOOL_VERSION`, `JADX_VERSION`, `JADX_SHA256`,
`PLAYWRIGHT_VERSION`, `GHIDRA_URL`, `GHIDRA_SHA256`. Pin the base image by
digest with `--build-arg BASE_DIGEST=sha256:...` for reproducible rebuilds.

## Run

Mount the directory that holds your target at `/work` (read-only is recommended),
and run any `rea` subcommand. The image's entrypoint is `rea`, so arguments are
passed straight through.

```bash
docker run --rm -v "$PWD:/work:ro" rea doctor
docker run --rm -v "$PWD:/work:ro" rea analyze-javascript-application /work/app --json
```

### As an MCP server

The default command (`rea mcp`) speaks MCP over stdio, so point your agent's
server command at a `docker run -i` invocation:

```jsonc
{
  "mcpServers": {
    "rea": {
      "command": "docker",
      "args": [
        "run",
        "--rm",
        "-i",
        "-v",
        "/absolute/path/to/targets:/work:ro",
        "rea",
      ],
    },
  },
}
```

The client launches one container per session and talks to it over stdin/stdout.
Everything the server should analyze must be reachable under the mounted `/work`.

## Isolation

The container runs as a non-root user and needs no privileges for static
analysis. For untrusted targets, drop the network and extra capabilities:

```bash
docker run --rm -i --network none --cap-drop ALL --security-opt no-new-privileges \
  -v "$PWD:/work:ro" rea
```

## Bring-your-own engines

Build args above wire in JADX, Apktool and Ghidra. If you prefer to keep them on
the host (or already have a licensed install), build without the flag and mount
the tool in at run time:

| Engine | Build without, mount at run time                                                                                                                                                                                                                                                           |
| ------ | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| Ghidra | Ghidra 12.2 requires JDK 25. Easiest path: build with `WITH_GHIDRA=1` to ship the pinned JDK 25 Temurin at `/opt/jdk`, then overlay your own Ghidra tree: `-v /opt/ghidra:/opt/ghidra:ro -e GHIDRA_INSTALL_DIR=/opt/ghidra`. Otherwise mount a JDK 25 at `/opt/jdk` in addition to Ghidra. |
| JADX   | Mount `jadx-headless-mcp-0.8.0-all.jar` and set `-e REA_JADX_MCP_JAR=/path/in/container.jar` (needs a JDK; `WITH_JDK=1` ships Debian's `default-jdk-headless` which works for JADX)                                                                                                        |
| Kuna   | `-e REA_KUNA_COMMAND=/path/to/kuna` (mount the binary)                                                                                                                                                                                                                                     |
| IDA    | `-e REA_IDA_MCP_CONFIG=...` (see [IDA provider](../providers/ida-provider.md))                                                                                                                                                                                                             |

Run `rea doctor` inside the container to print the exact version and remediation
for each provider:

```bash
docker run --rm rea doctor
```

## Dynamic analysis

REA's Frida support uses the npm `frida` binding shipped with `rea-agents`, so
`instrument-with-frida` works in any image. Frida still needs an Android target
it can reach: either a device exported into the container (USB passthrough or
`adb connect` to a device on your network) or an Android container such as
[redroid](https://github.com/remote-android/redroid-doc) on the same Docker
network — see [`docker-compose.yml`](https://github.com/morluto/rea/blob/main/docker-compose.yml)
for a setup that wires both together.

## Notes

- `rea setup` configures a **client** on the host; it is not needed inside the
  container, because your agent launches the container directly as the MCP server
  (see the snippet above).
- `node:24-bookworm-slim` and the Debian package index move over time. Pin
  `BASE_DIGEST` and the `*_VERSION` build args if byte-identical rebuilds matter.
- Apple-native tools (Mach-O codesign, assetutil, Swift demangle, AX capture)
  require macOS and cannot be installed in a Linux container.
