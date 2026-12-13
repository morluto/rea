# REA: Reverse Engineer Anything

Analyze native binaries, JavaScript and Electron applications, .NET assemblies,
Android packages, firmware images, browsers, and recorded network or process
captures directly in Antigravity.

## What this plugin bundles

- **MCP server (`rea`)**: Runs the pinned `rea-agents` release (from
  `.antigravity-plugin/plugin.json` and `mcp_config.json`) over stdio via
  `${PLUGIN_ROOT}/scripts/antigravity-mcp-launcher.mjs` with
  `timeoutSeconds: 450` to accommodate cold Ghidra and Hopper analysis startups.
- **Skill (`reverse-engineer-anything`)**: Guides target routing, summary-first
  Evidence paging, retained references, and recovery
  (`/reverse-engineer-anything`).
- **Agent (`rea-analyst`)**: Specialized reverse-engineering agent and subagent
  configured to cite `evidence_id` values and separate observations, derivations,
  inferences, and unknowns.

## Runtime resolution

When the plugin starts, `scripts/antigravity-mcp-launcher.mjs` runs an exact
version-matched local build when available (such as an npm installation or built
source checkout) and otherwise installs the pinned `rea-agents` release into a
version-specific directory under `${PLUGIN_DATA}/runtimes/<version>` without
modifying `${PLUGIN_ROOT}` or disturbing active sessions on another version.

## Bring-your-own analysis engines

JavaScript and Electron recovery, ZIP/ASAR/ELF/PE/Mach-O structural inspection,
.NET metadata, and capture inspection work with no external disassembler.

For deep native or Android code decompilation, install your external engine and
ensure Antigravity inherits its environment variables:

- **Ghidra**: Set `GHIDRA_INSTALL_DIR` and `JAVA_HOME`.
- **Hopper (macOS / Linux)**: Install Hopper or set `HOPPER_LAUNCHER_PATH`.
- **IDA Pro**: Configure an `ida-pro-mcp` backend (`provider_id: "ida"`).
- **Kuna**: Set `REA_KUNA_COMMAND`.
- **JADX (Android)**: Set `REA_JADX_MCP_JAR` and `JAVA_HOME`.

Check server engine readiness anytime through `binary_session` (`{}`) or from
a shell using the version pinned in `.antigravity-plugin/plugin.json`:

<!-- x-release-please-start-version -->

```bash
npx -y rea-agents@7.0.0 doctor --json
```

<!-- x-release-please-end -->

If your installed plugin is older, use the `version` in its
`.antigravity-plugin/plugin.json` instead.

> This plugin manages its own `rea` MCP server and skill. Do not run
> `rea setup --client antigravity` while the plugin is enabled, as that
> registers a duplicate `rea` entry.
