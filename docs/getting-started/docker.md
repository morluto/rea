# Run REA in a container

The repository ships a root [`Dockerfile`](../../Dockerfile) that runs the REA
**MCP server** over stdio, and the `rea` **CLI**, on a pinned, supported Node.js.
Use it when you want to run REA without installing Node/npm on the host, or to
give everyone on a team the same REA version.

The image installs the published `rea-agents` release (it does not build from the
working tree), so a build is reproducible and version-pinned.

## Build

```bash
docker build -t rea .
# pin a specific release:
docker build -t rea:7.0.0 --build-arg REA_VERSION=7.0.0 .
```

## Run

Mount the directory that holds your target at `/work` (read-only is recommended),
and run any `rea` subcommand. The image's entrypoint is `rea`, so arguments are
passed straight through.

```bash
# environment / engine check
docker run --rm -v "$PWD:/work:ro" rea doctor

# analyze a local artifact (example: a JavaScript/Electron app tree)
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
        "run", "--rm", "-i",
        "-v", "/absolute/path/to/targets:/work:ro",
        "rea"
      ]
    }
  }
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

## Native analysis engines (optional)

Static JavaScript, archive, package and binary-parsing tools work out of the box.
Deep **native** analysis uses an external engine that REA does not download or
bundle. `rea doctor` reports what is configured; wire an engine by mounting it and
setting its environment variable:

| Engine | Enable with |
| --- | --- |
| Ghidra | `-v /opt/ghidra:/opt/ghidra:ro -e GHIDRA_INSTALL_DIR=/opt/ghidra` (Ghidra 12.x, >=12.2) |
| JADX (Android) | mount the `jadx-headless-mcp` JAR and set `-e REA_JADX_MCP_JAR=/path/in/container.jar` |
| Kuna | `-e REA_KUNA_COMMAND=/path/to/kuna` (mounted) |
| IDA | `-e REA_IDA_MCP_CONFIG=...` (see [IDA provider](../providers/ida-provider.md)) |

Run `rea doctor` inside the container to print the exact version and remediation
for each provider:

```bash
docker run --rm -e GHIDRA_INSTALL_DIR=/opt/ghidra \
  -v /opt/ghidra:/opt/ghidra:ro -v "$PWD:/work:ro" rea doctor
```

## Notes

- `rea setup` configures a **client** on the host; it is not needed inside the
  container, because your agent launches the container directly as the MCP server
  (see the snippet above).
- Dynamic Frida instrumentation needs its native binding and access to a target
  process/device, which a default container does not provide; use it from a host
  install for those workflows.
