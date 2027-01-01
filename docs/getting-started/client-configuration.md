# Client configuration and troubleshooting

Use this reference when a client's configuration paths, profiles, trust settings,
or schema limits affect REA. Start with [installation and setup](installation.md)
for the reviewed setup transaction and [client IDs](installation.md#supported-agents).
The versioned verification notes below describe their stated runs; live service
acceptance is verified only where explicitly recorded.

## Launchers and PATH

A desktop app, IDE or service can have a different `PATH` from your terminal.
Even an absolute path to `rea-agents` can depend on `PATH` to find Node.js.

Setup records the selected runtime and REA script by absolute path. On POSIX
it can use stable aliases that resolve to those same files. With a supported
Aube v2 shim, setup saves a wrapper that follows Aube upgrades and supplies the
Node.js and shell helper paths the client needs.

If a client can't start REA, check its startup error and run
`rea doctor --client <client-id> --json`. Read the registration state and
`command_identity` together.

- **Missing.** Preview a new registration with
  `rea setup --client <client-id> --skill=false --dry-run`.
- **Owned and stale.** Preview with the same command, approve the new launcher,
  and restart the client. For a deleted npm cache entry, follow the
  [package-runner repair](installation.md#repair-a-stale-package-runner-registration).
- **Unknown or foreign.** Setup leaves the entry in place. Back up the
  configuration and verify the launcher before following doctor's repair steps.

After reviewing a dry run, rerun without `--dry-run` to apply. Setup forwards
supported REA settings and preserves unrelated client configuration. For a
saved session path that still resolves, refresh before the session directory is
removed.

`rea mcp doctor --json` launches REA from the terminal. To check a client that
still disconnects after this passes, inspect its configured command and
[launch environment](../development/client-verification.md#launch-environment-verification).
If doctor fails while reading the tool list and you lowered
`REA_MCP_TOOLS_LIST_PAGE_BYTES`, remove that override and rerun the check.

## Setting launch variables in PowerShell

Shell examples that prefix a command with `REA_MCP_OUTPUT_SCHEMA_PROFILE=compact`
use POSIX shell syntax. In PowerShell, set the process environment before
launching REA:

```powershell
$env:REA_MCP_OUTPUT_SCHEMA_PROFILE = "compact"
rea mcp doctor --json
```

The assignment applies to the current PowerShell process and commands it launches.
Restore the previous value when finished, or use
`Remove-Item Env:REA_MCP_OUTPUT_SCHEMA_PROFILE` if it was previously unset. It does
not update an already running MCP server or desktop client.

To select this profile for an agent, set `REA_MCP_OUTPUT_SCHEMA_PROFILE` in that
client's existing REA registration `env` object (`environment` for OpenCode) and
restart the client, preserving its other settings. A successful terminal doctor run does not verify the client's
launch environment. See [launch-environment verification](../development/client-verification.md#launch-environment-verification)
and the client-specific instructions below. REA setup forwards supported selections,
including `REA_MCP_OUTPUT_SCHEMA_PROFILE`, from its environment into the registration;
it does not copy unrelated environment values. Restoring the shell's previous
value does not undo a selection already saved by setup.

## Runtime settings and client deadlines

Many clients stop waiting for a tool call after their own deadline. REA needs
its known provider allowance plus 120 seconds of operation headroom: 450
seconds by default, which covers a cold 330-second Ghidra start. For each client
whose deadline REA knows, setup writes that recommendation into the `rea` entry
when the client's current deadline is shorter, up to the client's maximum. Setup
never lowers a longer deadline you chose. Doctor reports the registration as
needing a refresh while the deadline is shorter, names both numbers, and says
which setting setup writes. Run `npx rea-agents@latest setup`, or ask your agent
to run it, then restart the client.

| Client                       | Setting REA writes                                  | Client default      |
| ---------------------------- | --------------------------------------------------- | ------------------- |
| Codex                        | `tool_timeout_sec`; `startup_timeout_sec` of 30     | 300 s               |
| Kimi Code                    | `toolTimeoutMs`; `startupTimeoutMs` of 30000        | not documented      |
| Grok Build                   | `startup_timeout_sec` of 30                         | not documented      |
| DeepSeek Harness             | `toolCallTimeoutMs`                                 | 60 s                |
| Cline CLI and its extensions | `timeout` (seconds, 1 to 3600)                      | 60 s                |
| Zed                          | `timeout` (seconds, at most 600)                    | 60 s                |
| Antigravity                  | `timeoutSeconds` (covers tool calls and connection) | 180 s per tool call |
| Hermes                       | `timeout` (seconds)                                 | 300 s               |
| Goose                        | `timeout` (seconds, a fixed per-call timer)         | 300 s               |
| Gemini CLI                   | `timeout` (milliseconds)                            | 600 s               |

Gemini CLI's default already covers the default recommendation, so setup writes
its `timeout` only for a longer selected provider deadline. When a client's
maximum is shorter than REA's recommendation, doctor names the REA provider
setting to lower instead. Other clients keep their own deadlines; REA does not
know them.

`update_analysis_settings` changes curated defaults inside the running REA
server. It does not edit the client registration, extend the client's tool-call
deadline, or recompute timeout values previously derived by `rea setup`. When
raising a REA startup or operation deadline, separately ensure the client allows
enough time for the full request. Use `inspect_analysis_settings` for the running
server's defaults; `rea doctor` checks launch configuration and cannot observe
another process's runtime overrides. See the
[analysis settings and recovery](../reference/limits-and-recovery.md#precedence-and-lifetime)
for precedence and lifetime.

## Client tool names and discovery

REA advertises canonical names such as `binary_session`. The MCP host decides
how to expose them to its model: a name such as `mcp__rea__binary_session` is a
client convention, not a prefix REA can enforce. Use the active client's tool
listing and server association to find the operation. A valid registration or
installed skill does not prove that those tools reached the model. Doctor reports
live-server identity as unknown; query `binary_session` through the active client
to observe the running server's identity.

If a client or fork exposes several servers under the same prefix, a wildcard
for that prefix does not isolate REA permissions. Inspect that client's actual
tool names and approval rules before selecting a permission scope. REA setup
does not repair a client's naming behavior or infer permission drift from an
unfamiliar prefix. The unavailable fork reported in
[#5512](https://github.com/morluto/rea/issues/5512) has not been reverified.

<a id="client-tool-limits"></a>

## Clients with tool limits

Run `rea mcp doctor --json` to see how much space the tool list takes. You
can also ask your agent to run it and compare two tool selections. It checks
the current terminal settings and leaves your saved registration alone.

- Compare `catalog.tools_list_json_bytes` across runs. The total counts
  UTF-8 bytes in the JSON list after the SDK combines pages. Your app can
  format tools differently. The number does not predict a model's token count.
- `catalog.largest_tool` names the largest entry. The largest input and
  output schemas can belong to different tools. An omitted schema adds zero
  bytes. The remaining bytes include names, descriptions and JSON formatting.
- With [on-demand loading](#hotcold-catalogs), the number covers the initial
  list. `catalog.complete` means the list had no continuation cursor. Check
  `healthy` separately. If discovery fails, `catalog` is null.

REA offers many tools by default (the
[generated catalog](../reference/mcp-contracts.md#generated-catalog) has the
count). Some apps limit how many tools a model can see at once:

- **VS Code (Copilot):** a chat request can include at most 128. Above that,
  VS Code groups tools into virtual tools that the model opens when it needs them
  ([VS Code docs](https://code.visualstudio.com/docs/agents/run/tools)).
- **Codex:** no tool-count limit. Codex can hide MCP tools behind its tool search
  until the model asks for them, and `enabled_tools` or `disabled_tools` in its
  config choose which REA tools it keeps
  ([Codex MCP docs](https://developers.openai.com/codex/mcp)).
- **Cline:** no tool-count limit; it offers every tool of each enabled server
  ([Cline source](https://github.com/cline/cline)).
- **Windsurf (Devin Desktop):** at most 100 in total across all servers. Turn
  individual tools on or off on each server's settings page
  ([Windsurf docs](https://docs.windsurf.com/windsurf/cascade/mcp)).

If your app sends every tool to the model, a smaller set can leave more room
for your conversation. For example, to work on web and Electron apps in
Cursor, run the following command or ask your agent to run it for you.

```sh
npx rea-agents@latest setup --client cursor --tool-pack web
```

Replace `cursor` with your app's setup ID. For a Windows, Mac or Linux
program file, use `--tool-pack native`. It reads file details and text strings
and can run objdump, Rizin or GDB if you have them; Rizin and GDB commands can
run code and change files. It leaves out deep analysis with tools such as
Ghidra, so keep all tools if you want pseudocode or cross-references. To look
inside an archive or installer, use `--tool-pack files`.
To reopen a saved Evidence bundle and read selected pages of results,
use `--tool-pack evidence`. You can also choose `android`, `web`, `dotnet`
or `firmware`.

Setup does not ask about this on its own. A new setup starts with all tools.
Use `--tool-pack choose` for a guided choice in a terminal.

Review the change, save any work you need from your session and restart your
app. To switch back, rerun the command with `--tool-pack all`. Each choice
replaces the previous set. For a mix of tasks, use
[`--tool-families`](../reference/mcp-contracts.md#tool-family-advertising-scope)
instead. If your app refreshes its tool list during a task, you can also use
a [hot/cold catalog](#hotcold-catalogs).

To look through large saved results during a .NET investigation, you can
add just the tool for reading them a page at a time. For Cursor, run

```sh
npx rea-agents@latest setup --client cursor --tool-families managed,session,views
```

You can also ask your agent to run it. Review the changes and restart Cursor.
For a different set of tools, add `views` to the list you want to keep.

<a id="hotcold-catalogs"></a>

## Hot/cold catalogs

Use this mode if your client can refresh its tool list during a task. Setup can
save `REA_MCP_TOOL_CATALOG_PROFILE=hot-cold` in the registration.

```bash
rea setup --client codex --tool-catalog-profile hot-cold --dry-run
rea setup --client codex --tool-catalog-profile hot-cold
```

Review the plan and reconnect after applying it. REA lists a small initial
catalog. If an in-scope tool is still unloaded, the tool call returns the
`discover_tools` arguments to load it. You can load several tools in one call.
Refresh the client's tool list if needed, then retry the original call. See the
[discovery contract](../reference/mcp-contracts.md#hotcold-catalog-discovery).

Codex CLI 0.165.0 requires the experimental `mcp_tool_list_changed` feature.
Merge these entries into your existing `~/.codex/config.toml`.

```toml
[features]
mcp_tool_list_changed = true

[mcp_servers.rea.env]
REA_MCP_TOOL_CATALOG_PROFILE = "hot-cold"
```

If discovery succeeds but the tool is still missing, check the client's refresh
support and tool allow or deny lists. Use `--tool-catalog-profile full` and
reconnect if the client cannot refresh. New registrations use `full` by
default. Either profile keeps the current tool families. Use `--tool-pack all` to restore every family.

Setup accepts `full` and `hot-cold`. If a wrapper passes the option more than
once, remove any invalid value. When all values are valid, the last one wins.

## FastMCP and Unsloth SSE catalog limits

If an SSE event exceeds the client's size limit, check that the client follows
`nextCursor` through every `tools/list` page. Keep
`REA_MCP_OUTPUT_SCHEMA_PROFILE=off` when the client can work without output
schemas. If it needs them, use `compact`. See
[output schemas](../reference/mcp-contracts.md#output-schemas).

FastMCP 4.1.6 hit its 1 MiB SSE limit in the trial under
[#9093](https://github.com/morluto/rea/issues/9093). Compact schemas let the call
succeed, and the trial verified hot/cold loading with explicit refresh calls.
Unsloth behavior remains unverified.

## Fiddler Everywhere alongside REA

Connect Fiddler Everywhere's MCP server separately for HTTP traffic debugging,
preserving your REA client entry. See the
[setup instructions and public skills](../guides/web/web-network-captures.md#fiddler-everywhere-mcp-and-public-skills).

## VS Code

Setup detects the native Copilot integration from VS Code's user directory.
`rea setup --client github-copilot` and `rea setup --client copilot_cli`
select it explicitly. Setup writes `mcpServers.rea` in
`$COPILOT_HOME/mcp-config.json` or `~/.copilot/mcp-config.json` when
`COPILOT_HOME` is unset. `rea doctor --client` accepts the same client names.
Plain `rea uninstall` scans supported clients for REA registrations and takes
no `--client` flag.
Run these commands on the host where the Copilot harness runs. See the
[VS Code MCP configuration reference](https://code.visualstudio.com/docs/agents/reference/mcp-configuration).

Use `--client vscode_local` or `--client vscode` for the deprecated Local harness.
Setup keeps `vscode` as the client ID so older updaters can refresh the existing
registration. The target is the default VS Code user profile's `mcp.json`,
with `VSCODE_PORTABLE` and `VSCODE_APPDATA` overrides. Configure named profiles
and custom `--user-data-dir` paths separately. `rea mcp add --agent vscode`
also targets the editor-managed configuration.

## GitHub Copilot CLI

Setup preserves an existing `tools` selection in the REA registration, including
an empty list. New registrations default to `["*"]`. A restricted selection is
aligned configuration; doctor does not widen it to expose every REA tool. See
[Copilot's MCP configuration](https://docs.github.com/en/copilot/how-tos/copilot-cli/customize-copilot/add-mcp-servers)
for tool-selection settings.

Doctor reports the `rea` server Copilot CLI loads, and project uninstall removes
it. Setup reports the project path and leaves that file unchanged. From the
Git root down to the working directory, each directory contributes
`.github/mcp.json` and then `.mcp.json`, so `.mcp.json` wins in that directory
and a closer directory wins over the root. A project `rea` server replaces the
user entry in `mcp-config.json`. Outside a Git repository, only the working
directory is read.

In a bare Copilot project map, a valid `rea` server stays visible alongside
metadata or an invalid sibling. REA updates its own entry in place. When the file
has an explicit `mcpServers` table, REA reads project servers from that table.
If the file also has a top-level `rea` server, `mcp add` consolidates the two
locations only when REA can verify ownership of the entries it would change.
Otherwise, review the launchers and keep the one you want before retrying.
An entry without a command or URL leaves valid lower-priority servers visible.
Project uninstall removes only REA-owned registrations. It retains a
declaration when ownership cannot be verified.

For GitHub Copilot CLI 1.0.95, `gpt-4.1` model metadata blocked ordinary
chat with REA's former full input-schema profile before sending a model request
(`compaction_static_context_blocked`; [#1554](https://github.com/morluto/rea/issues/1554)).
That profile was removed. For the native offline OpenAI-compatible BYOK adapter,
chat and analysis with it also passed with a distinct `COPILOT_PROVIDER_MODEL_ID` such as
`rea-gpt-4.1`, `COPILOT_PROVIDER_WIRE_MODEL=gpt-4.1`, and that distinct ID selected
through `copilot --model rea-gpt-4.1`. The local fixture requested
`COPILOT_PROVIDER_MAX_PROMPT_TOKENS=1000000`; configure the limit supported by
your backend. This keeps every full schema and the actual wire model intact.
It does not establish the effective client budget or fix the built-in-ID path.
The compact input schemas passed native chat and analysis with the complete
tool inventory on Linux using a loopback model fixture. Compact advertisements
can reduce nested schema constraints; REA still validates complete canonical
inputs. Live model API acceptance and
Windows remain unverified; see [native client verification](../development/testing.md).

## Claude Desktop

Setup registers `mcpServers.rea` in `claude_desktop_config.json`: under
`~/Library/Application Support/Claude` on macOS, under
`$XDG_CONFIG_HOME/Claude` (default `~/.config/Claude`) on Linux, and on Windows
in the file the installed app reads:

- Without Claude Desktop's MSIX package storage, setup uses
  `%APPDATA%\Claude\claude_desktop_config.json`.
- The legacy MSIX storage layout (package family `Claude_pzs8sxrjxfjjc`, installed under
  `C:\Program Files\WindowsApps\Claude_<version>_x64__pzs8sxrjxfjjc`)
  virtualizes AppData writes. Once it has saved its configuration, it reads
  the package-private copy
  `%LOCALAPPDATA%\Packages\Claude_pzs8sxrjxfjjc\LocalCache\Roaming\Claude\claude_desktop_config.json`
  and ignores the `%APPDATA%` file. Setup, doctor and uninstall use that
  private copy when it exists. Before the package has saved one, they use the
  `%APPDATA%` file it still reads; with neither file, setup creates the
  private copy.
- Current builds of that package and of the Microsoft Store package
  (package family `AnthropicPBC.Claude_fnn82j28hfe8t`) move their data to
  `%LOCALAPPDATA%\Claude-Data\<package family in lowercase>`, such as
  `%LOCALAPPDATA%\Claude-Data\claude_pzs8sxrjxfjjc`, and read
  `claude_desktop_config.json` there
  ([#8968](https://github.com/morluto/rea/issues/8968)). Once that folder
  exists, setup and doctor use that file and no longer create or read the
  package-private copy; uninstall removes REA's entry from it and from the
  package-private and `%APPDATA%` files that older setups wrote. Setup, doctor
  and uninstall report an unresolved location instead when
  `%LOCALAPPDATA%\Claude-3p\claude_desktop_config.json` also exists (a
  third-party deployment; an empty `Claude-3p` folder, which the Store package
  creates either way, does not count), or when neither package is installed
  for your Windows account but a known `Claude-Data` folder remains.
- Which file the Store package reads before it moves its data has not been
  observed; it has been reported using the `Claude-3p` deployment directory
  ([#4432](https://github.com/morluto/rea/issues/4432)). REA reports an
  unresolved location until
  `%LOCALAPPDATA%\Claude-Data\anthropicpbc.claude_fnn82j28hfe8t` exists. If
  Claude Desktop has never been started, start it once, quit it fully, then
  rerun setup.
- If both packages are installed, or `%LOCALAPPDATA%\Packages` holds another
  `Claude_<publisher ID>` or `AnthropicPBC.Claude_<publisher ID>` package, or
  cannot be read, REA cannot establish which file Claude Desktop reads. Setup,
  doctor and uninstall report that instead of falling back to `%APPDATA%`.
  Doctor then reports `claude_desktop` as invalid, and uninstall stops before
  removing anything for any client.

The Store package's identity, its `Claude-Data` folder and that folder's
exclusion from write virtualization were observed on Windows 11 with Store
build 18.19841.1.0. Claude Desktop's MCP log showed REA starting from the
`mcpServers.rea` entry in that folder's `claude_desktop_config.json`, the only
Claude Desktop configuration holding one. REA resolved that file both inside
the app, where it reported the redirected view, and with read-only `doctor`.
Setup and uninstall against the real Store app are unverified.

Quit Claude Desktop fully before approving setup; closing its window is not
enough. A running Claude Desktop can rewrite its configuration from memory and
drop the registration. This was observed with the Windows MSIX build. Start
Claude Desktop again after setup. If the package saves its private copy after
setup plans to write the `%APPDATA%` file, setup asks you to rerun it without
writing. If `rea mcp add` reports that Claude Desktop can overwrite a change,
quit the app fully, rerun the command, and start the app again.

A process that the MSIX app started, such as a terminal in Claude Desktop's
Code tab, sees the package's private files at their `%APPDATA%` paths even
though it reports no package identity. Setup compares one of those files at
both paths: first one from the package's private `Claude` folder, and when
that folder has none (some installations keep writing the real
`%APPDATA%\Claude`), one from the package's other private roaming folders,
which the package redirects in the same way. When it finds that redirected
view, the app is running, so setup and uninstall refuse to change Claude
Desktop's configuration; rerun them from a terminal that Claude Desktop did not
start. If the package keeps no private roaming file at all, setup and
uninstall cannot rule that out and also refuse. With Claude Desktop fully
quit, add REA's entry by hand to the file setup names, which is the one the
app reads, or remove it from both the private copy and the `%APPDATA%` file.
Doctor reads the same file from either kind of process.

The same process also writes everything under `%APPDATA%` and
`%LOCALAPPDATA%` into the package's private storage, where other apps never
read it. From that redirected view, setup and uninstall refuse to change other
clients' files there (VS Code, Trae, Devin and Hermes) and skill directories
there. `npm install -g` run from such a process installs into the package's
`LocalCache\Roaming\npm`, which other processes cannot see at the `%APPDATA%`
path. Setup and the default `rea mcp add` launcher reject runtimes and REA
scripts stored in any MSIX package's private storage. Install REA from an
ordinary terminal and retry the registration there.

Uninstall removes REA's entry from both the private copy and the `%APPDATA%`
file, including registrations that earlier releases wrote to `%APPDATA%`.

REA recognizes only the MSIX packages. A non-MSIX Claude Desktop installed
beside them, which would read the `%APPDATA%` file, is not detected.

The package identity, both file locations, the redirected view, and these
setup and doctor results were observed on Windows 11 with the MSIX build
2.31226.1.0, using read-only `doctor` and `setup --dry-run` runs both inside
and outside the app. On that host, setup run from an ordinary terminal with
the app quit wrote the package-private copy; after the app restarted, the
entry was still present, doctor reported it aligned, and Claude Desktop's MCP
log showed REA starting and answering `tools/list`. Uninstall against the real
app is unverified.

On macOS, Claude Desktop starts MCP servers through
`Claude.app/Contents/Helpers/disclaimer`, which disclaims TCC responsibility.
macOS then attributes Hopper's Apple Events to REA's runtime (`node` or `bun`)
instead of Claude Desktop and denies them without prompting, although Claude
Desktop itself has the Apple Events entitlement. Hopper-backed analysis from
this registration therefore fails; static and non-Hopper operations still work.
When a Hopper launcher is configured or detected, or the registration records
`HOPPER_LAUNCHER_PATH`, doctor reports a non-blocking
`registration_apple_events:claude_desktop` advisory. For Hopper work in Claude
Code, run `npx rea-agents@latest setup --client claude_code`. You can ask an
agent with terminal access to run it and show you the setup plan before you
approve it. This was observed on macOS 26.6.2 with Claude Desktop
5.11492.5; see [#11597](https://github.com/morluto/rea/issues/11597).

## Claude Code

Claude Code's local `managed-mcp.json` controls which MCP servers it loads.
An empty managed server map still supersedes the user registration. Doctor
names that file when it applies, and setup leaves managed files alone. REA also
checks the local `managed-settings.json` for a provided `rea` server and
literal name or command denies. These files are in
`/Library/Application Support/ClaudeCode` on macOS, `/etc/claude-code` on
Linux and WSL, and `C:\Program Files\ClaudeCode` on Windows. Use the client's
own status for cloud and device policy or rules that expand environment
variables. [Claude Code managed MCP](https://code.claude.com/docs/en/managed-mcp)

Claude Code normally defers MCP tool definitions through tool search. It
[turns tool search off](https://code.claude.com/docs/en/mcp#configure-tool-search)
when `ANTHROPIC_BASE_URL` points to a non-first-party host, such as DeepSeek's
Anthropic-compatible endpoint. It then sends every REA tool's name, description
and input schema with every request
([#2019](https://github.com/morluto/rea/issues/2019)). On main at 04089d5be,
that payload measured about 496 KB with the default profile and about 290 KB
with `compact`. By the o200k and cl100k tokenizers, that is roughly
120k and 68k tokens. Compaction cannot remove tool definitions. If they nearly
fill the window Claude Code assumes, the context refills after every compaction
and Claude Code reports that autocompact is thrashing. To avoid this:

- Make Claude Code assume the model's actual context window. DeepSeek's Claude
  Code guide selects `deepseek-flash[1m]`; the `[1m]` suffix makes Claude Code
  assume a one-million-token window. For other unrecognized model IDs, set
  `CLAUDE_CODE_MAX_CONTEXT_TOKENS` to the window the provider documents.
- If the endpoint forwards `tool_reference` blocks, set `ENABLE_TOOL_SEARCH=true`
  to restore deferred loading. DeepSeek's Anthropic API guide does not list
  `tool_reference` among its supported content blocks, so this setting may cause
  its requests to fail.
- To remove entire tool families from the upfront catalog, run
  `rea setup --client claude_code --tool-families <ids>` with the families the
  workflow needs (see [the advertising scope contract](../reference/mcp-contracts.md#tool-family-advertising-scope)).
  Out-of-scope tools are not advertised and their calls fail with the SDK's
  disabled-tool error, so widen the selection when a task needs another
  family. Setup writes the scope into the entry's `env` as
  `REA_MCP_TOOL_FAMILIES`; rerun setup with a different selection to refresh
  it, then restart Claude Code.

The sizes above come from REA's own `tools/list`. A live Claude Code session
against DeepSeek's API is unverified.

Output schemas are omitted by default (`"REA_MCP_OUTPUT_SCHEMA_PROFILE": "off"`).
`"compact"` bounds every advertised output schema. Both profiles keep canonical
result validation and complete structured results; `compact` keeps a widened
root shape and `off` advertises nothing. See [MCP output schema
profiles](../reference/mcp-contracts.md#output-schemas).

## Kimi Code

Setup registers `rea` in `~/.kimi-code/mcp.json`, or
`$KIMI_CODE_HOME/mcp.json` when set, while preserving unrelated settings and
creating a `.rea.backup` before updating an existing file. Kimi Code infers
stdio from the `command` entry, so setup does not add a `type` field. New
registrations include `startupTimeoutMs = 30000` and a `toolTimeoutMs` derived
from REA's known provider allowance plus 120 seconds of operation
headroom. The default is 450000 ms, covering the default 330-second Ghidra
startup; an explicit Ghidra startup timeout of 2700000 ms produces a 2820000 ms
tool timeout. The startup allowance follows an explicitly selected Ghidra or
Hopper provider, and otherwise uses the larger known Ghidra/Hopper deadline.
An explicit `REA_JEB_MCP_TIMEOUT_MS` deadline, shared by catalog discovery and
each tools/call, also contributes to that maximum. An explicit `REA_GHIDRA_DECOMPILE_TIMEOUT_SECONDS` is added to the Ghidra startup allowance, because a single-decompile call can import the target and then decompile up to that limit; setup forwards it into the registration. For `ida` or `auto` selection, a valid IDA registration's parsed
`timeoutMs` also contributes to that maximum; its default is 300000 ms.
The derived value is a single-decompile estimate, not a deadline for an
unbounded batch. For example, startup 330 seconds plus two 600-second
decompiles and 120 seconds of headroom needs an estimated 1650 seconds,
before any additional listing or output work. Select the client tool deadline
for the intended workload, split `batch_decompile`, use `decompile_all`
limit/resume, or reduce `trace_native_values` `max_functions`. The trace can
decompile several functions serially; its depth and graph budgets do not
make the single-decompile allowance a whole-traversal deadline. Setup raises a shorter existing deadline and keeps a longer one.
Setup forwards these explicitly selected REA deadlines and the input schema
profile into the registration; unrelated process values are omitted. An
explicit `REA_JADX_OPERATION_TIMEOUT_MS` is forwarded with the JADX
registration but does not contribute to the derived tool timeout; raise
`toolTimeoutMs` to cover a longer selected JADX deadline.
This headroom is a practical default, not a guarantee for every analysis
duration.

Setup also forwards explicitly selected input/output schema profiles,
`REA_MCP_MAX_RESPONSE_BYTES`, `REA_MCP_MAX_INPUT_ELEMENTS`, the Windows ChangeTime runtime settings `windows.change_time_drift_ms` (`REA_WINDOWS_CHANGE_TIME_DRIFT_MS`), `windows.change_time_settle_poll_ms` (`REA_WINDOWS_CHANGE_TIME_SETTLE_POLL_MS`), and `windows.change_time_settle_max_polls` (`REA_WINDOWS_CHANGE_TIME_SETTLE_MAX_POLLS`), provider paths and supported Ghidra, JADX and Kuna
settings. It also forwards explicit executable and resource selections for ADB,
apktool, packet capture, GDB/Rizin/objdump, Cutter, WABT, Wakaru, firmware and
signal tools, browser inspection, and pwntools/pwndbg. This includes their
supported prlimit overrides, Darwin Swift compiler/SDK/module-cache selections,
and compile timeout, logging level and explicitly configured reference-secret
patterns. A provider being unavailable does not discard its selected paths;
doctor reports its readiness separately. Explicit selections override discovered
defaults, including when setup runs again with a changed selection. Unrelated
environment variables, process ownership tokens and one-shot target paths are not
copied. For an explicitly configured startup target, see the
[initial-target settings](../reference/mcp-contracts.md#initial-target-at-startup). Existing
client environment overrides remain intact unless setup supplies the same key.
You can raise `startupTimeoutMs` and `toolTimeoutMs` there. Doctor reports a
shorter value as needing a refresh, and setup raises it to REA's
recommendation.
The server advertises compact input schemas, which avoids a Moonshot Kimi Code
2.2.0 failure observed with uncompacted schemas: its request was rejected
because a single tool schema exceeded the provider's size limit. The limit is
provider-specific and not an MCP protocol limit.
Kimi Code also discovers personal skills in `~/.agents/skills` and project-local
`.agents/skills`, so no separate skill root is required; setup still installs
and verifies the matching skill files through the normal shared-skill flow.
Start a new Kimi Code session to pick up MCP and skill changes.

## LM Studio

For [LM Studio](https://lmstudio.ai/docs/app/mcp), setup writes `mcpServers.rea`
into `mcp.json` in the LM Studio home directory. Setup finds that directory as
LM Studio does: the path stored in `~/.lmstudio-home-pointer`, otherwise
`~/.cache/lm-studio` when it exists, otherwise `~/.lmstudio`. Setup only reads
the pointer file. LM Studio parses `mcp.json` as strict JSON, so setup rejects
a file with comments, trailing commas, or a byte order mark without a backup
or a write. The entry carries `command`, `args`, and `env`, and setup keeps
every other server. Local models often have small context windows; the default
compact input schemas keep each advertised tool within a bounded size. LM Studio 0.4.26 on macOS loaded
this registration, and a local model called an REA tool through it. Linux and
Windows remain unverified.

## Muse Code

For Muse Code, setup writes `mcpServers.rea` into
`$XDG_CONFIG_HOME/muse/settings.json`, defaulting to
`~/.config/muse/settings.json`. Muse Code documents only that location, so setup
does not look for a second one. The entry sets `type: "stdio"` and records
the selected runtime as `command` and its launcher arguments as `args`.
Existing rows can also select stdio through `command` alone or the legacy `transport:"stdio"`
selector. A row with both selectors, or with both `command` and `url`, is
ambiguous and is not reported as aligned. Rewriting a legacy stdio row uses
the canonical `type` selector while preserving its environment and policy.

Muse Code requires `schema_version: 1` in `settings.json`. Setup supplies it
when absent and refuses an unsupported existing version before writing.
The reader requires strict JSON: comments, trailing commas, and a byte
order mark are reported instead of rewritten.

A document already using the legacy `mcp_servers` table keeps that table.
Setup refuses documents containing both tables because Muse disables MCP
for that configuration. `rea uninstall` can still remove an owned REA row
from either table while preserving unrelated rows and settings, including
an unsupported version.

These rules follow the [upstream MCP configuration guide](https://meta-models.github.io/muse-code-sdk/1.4/guides/extend/mcp-servers/).
A native Muse Code session and trusted project overlay behavior remain unverified.

## Pi

For [Pi](https://github.com/earendil-works/pi/blob/main/packages/coding-agent/docs/mcp.md),
setup writes a `type: "stdio"` entry under `mcpServers.rea` in the user-level
`~/.pi/agent/mcp.json` and installs the bundled skill under `~/.agents/skills`.
Use `rea setup --client pi --dry-run --json` to inspect the plan, then
`rea setup --client pi --yes --json` to approve it. Check the registration with
`rea doctor --client pi --json`. Pi reads `mcp.json` as strict JSON, like its
own loader: comments, trailing commas, a byte-order mark, or an empty existing
file are invalid, and setup reports them instead of rewriting the file. Repair
such a file to plain JSON first, then rerun setup.

Setup follows Pi's `PI_CODING_AGENT_DIR`: unset or empty selects the default;
`~` and `~/` expand to the home directory; absolute paths and file URLs select
that directory; relative paths stay relative to the command's working directory.
On Windows, native paths, `~\`, and Git Bash/MSYS, Cygwin, and WSL drive paths
are normalized as Pi does. Run REA and Pi from the same working directory when
using a relative override. Pi has no profiles: `OMP_PROFILE`, `PI_PROFILE`,
`PI_CONFIG_DIR`, and OMP's `enabledServers`/`disabledServers` lists do not affect
Pi registration. Doctor accepts an omitted `type` for stdio but reports a
non-stdio type as invalid; `enabled: false` stays disabled.

REA setup configures only the user scope. Pi also reads `.pi/mcp.json` in
trusted projects; when a project directory has not been approved (including
the default with no recorded trust decision or when default trust is not
`always`), Pi does not load `.pi/mcp.json`, and doctor falls back to inspecting
user configuration. In trusted projects, a project entry replaces the user
entry if it defines a launcher or type, or overrides only its enabled state and
exposure when omitting those fields. Doctor discovers project-scoped
registrations in `.pi/mcp.json` for the current working directory in trusted
projects and evaluates them with project precedence; its remediation text
points to the project file. Plain `rea uninstall` removes user registrations.
Use `rea uninstall --project DIR` to select a trusted Pi project's
`.pi/mcp.json`. REA verifies ownership and the effect of removal, backs up the
file before changing it, and verifies the write. Project flags that only
override a user registration are preserved.
An extension that registers `/mcp` can replace Pi's built-in MCP support and use
its own configuration instead. Run `/reload` in an existing Pi session after
changing servers outside the session.

## Qwen Code

For Qwen Code, setup registers `rea` in the `mcpServers` table of the
user-level `~/.qwen/settings.json`, or `$QWEN_HOME/settings.json` when configured.
Setup and doctor follow Qwen Code's tilde and working-directory-relative home
overrides. Qwen Code also discovers personal skills in `~/.agents/skills`,
where setup installs the bundled workflow.

Doctor checks the effective MCP entry in Qwen Code's order: system defaults,
user settings, trusted workspace settings in `.qwen/settings.json`, and system
settings. It honors `QWEN_CODE_SYSTEM_DEFAULTS_PATH`,
`QWEN_CODE_SYSTEM_SETTINGS_PATH`, and matching `mcp.excluded` patterns. If a
workspace entry wins, run `qwen mcp list` in that workspace to check the server's
separate approval. Setup writes user registrations. When the effective
entry comes from system defaults, update the defaults or create a user
override that retains the settings you need.

If an existing direct-script registration fails with `env: node: No such file or
directory`, refresh it through setup as described under [Launchers and PATH](#launchers-and-path).
For an immediate Qwen-specific workaround, when Node is installed in
`/opt/homebrew/bin`, add `"PATH": "/opt/homebrew/bin:${PATH}"` to that server's
existing `env` object and restart Qwen. Qwen expands `${PATH}` from its parent
environment; other clients can use different substitution syntax. Qwen's stdio
launcher inherits the parent `PATH` and applies server overrides; a reduced
parent environment does not establish that Qwen removed Homebrew from it.

## Antigravity

For Antigravity, setup writes `mcpServers.rea` into the user-level
`~/.gemini/config/mcp_config.json` (`%USERPROFILE%\.gemini\config\mcp_config.json`
on Windows). Antigravity also loads `<workspace>/.agents/mcp_config.json` from
the working directory up to the repository root, or only the working directory
outside a Git repository. A same-named server there overrides the user entry,
and doctor reports that workspace file. Use
`rea mcp add --no-global --agent antigravity` to write the working directory's
`.agents/mcp_config.json`, and `rea uninstall --project DIR` to remove REA's row
from `DIR/.agents/mcp_config.json`.
Antigravity 2.0 discovers personal skills in `~/.gemini/config/skills`.
Setup installs its selected skill copy there.

## Cursor

For Cursor, setup writes `mcpServers.rea` into the user-level `~/.cursor/mcp.json`
(`%USERPROFILE%\.cursor\mcp.json` on Windows). Entries carry `command`, `args`,
and `env`; stdio is the default transport. Setup manages only this user-scope
file. Cursor has no client-specific skill directory, so setup installs the
bundled skill under the shared `~/.agents/skills`.

## Windsurf

Windsurf Cascade opens the same user MCP file as Devin. Setup and
`rea mcp add --agent windsurf` write `mcpServers.rea` to
`$XDG_CONFIG_HOME/devin/mcp_config.json` on macOS and Linux (default
`~/.config/devin/mcp_config.json`) or `%APPDATA%\devin\mcp_config.json` on
Windows. Selecting Windsurf and Devin together produces one setup action.
See [Windsurf Cascade MCP configuration](https://docs.devin.ai/windsurf/plugins/cascade/mcp).

The editor discovery folders are `~/.codeium/windsurf` for stable and
`~/.codeium/windsurf-next` for Next. If an earlier REA setup registered only
with editor discovery, rerun `rea setup --client windsurf` to register with
Cascade. Setup leaves editor discovery settings in place, so review any custom
options you want in Cascade separately. Doctor reports owned entries still in
the former stable file, independently of the Cascade registration. If you
still use editor discovery, update its `rea` launcher separately. Otherwise,
remove that row after verifying Cascade. Uninstall can remove owned REA entries
from both files. Windsurf uses the shared `~/.agents/skills` directory for the
bundled skill.

## Command Code

For Command Code, setup writes `mcpServers.rea` into the user-level
`~/.commandcode/mcp.json` (`%USERPROFILE%\.commandcode\mcp.json` on Windows).
Entries carry `transport: "stdio"`, `enabled: true`, `command`, `args`, and
`env`. Doctor reads the entry's transport from `transport`, falling back to
`type`, case-insensitively. An entry with `http` or `sse`, or with a `url` and
no `command`, selects a remote connection rather than REA's stdio launcher, so
its alignment is reported as unknown. A transport tag that is not text is
invalid.
Setup manages only this user-scope file, and installs the bundled skill under
the shared `~/.agents/skills`.

## Gemini CLI

Gemini CLI uses `$GEMINI_CLI_HOME/.gemini/settings.json` when that home override
is nonempty, including its shared personal skills at
`$GEMINI_CLI_HOME/.agents/skills`. Automatic detection uses Gemini CLI's own
settings, trusted-folder records or `.gemini/tmp` session state; the `.gemini`
directory alone does not identify it, because Antigravity keeps its
configuration there too. Select `--client gemini_cli` explicitly before those
files exist. Setup and doctor check MCP allow/exclude
policies from system defaults, user settings, trusted workspace settings, and
system overrides. Workspace trust follows `GEMINI_CLI_TRUST_WORKSPACE`,
`GEMINI_RESTRICTED_MODE`, the effective `security.folderTrust.enabled` setting,
and the selected `trustedFolders.json` (including
`GEMINI_CLI_TRUSTED_FOLDERS_PATH`). Settings in an untrusted workspace do not
participate. A workspace or system `mcpServers.rea` replaces the entire user
entry; setup stops if the winning definition conflicts with its planned entry.
Setup checks user policy against the file snapshot it is inspecting or about to
update, including confirmed absence; an earlier discovery snapshot does not veto
a repaired user policy. Independent system and workspace sources are still checked.
Review those files manually: setup never edits administrator/workspace settings
or grants workspace trust. Trust supplied only by a running IDE is outside this
standalone CLI check.

A model API's `400 INVALID_ARGUMENT` alone does not identify a rejected schema,
tool-count limit or skill defect. Preserve the response's parameter path and
diagnostic, the running REA version, Gemini CLI version, and selected model.
If the registration sets `REA_MCP_INPUT_SCHEMA_PROFILE=full`, remove the setting
and restart Gemini CLI. REA accepts the
[compact input schema profile](../reference/mcp-contracts.md#compact-input-schema-profile).
The generic error in [#4620](https://github.com/morluto/rea/issues/4620) does not establish
which constraint failed, and local schema checks do not prove live API acceptance.

## Codex and Devin

REA manages its launcher and selected provider settings in the client
registration. Codex's server and per-tool approval policies are user choices.
A project `.codex/config.toml` is the registration only when the user file
marks that directory with `[projects."<absolute path>"]` and
`trust_level = "trusted"`. REA walks those files from the Git root down to the
working directory and uses the nearest trusted file. A directory without that
trust decision stays on the user file. Setup reports a trusted project file
and leaves it unchanged.
Setup patches REA's connection fields in the selected file and retains other
server settings, including `default_tools_approval_mode`, nested
`[mcp_servers.rea.tools.<name>]` tables, tool allow/deny lists, and unrecognized
client settings. Doctor also checks the working directory type, the bootstrap flags `required` and
`supports_parallel_tool_calls` and the `env_vars` list. Each list item can be a
variable name or a table with `name` and optional `source` (`local` or
`remote`). Setup retains these references without expanding them. Known malformed
policy values block setup before it writes the configuration or a backup, and
the diagnostic identifies the setting to repair. See the
[Codex configuration reference](https://developers.openai.com/codex/config-reference/)
for the supported policy values.

When direct launcher paths prove the same executable or Node entrypoint,
setup retains an existing spelling outside known session directories. An otherwise aligned
registration therefore needs no rewrite or recovery backup merely because
REA was invoked through another symlink. Setup also retains that spelling when
another field, such as an invalid timeout, needs repair. Unresolved identity
does not prove equivalence.

| Settings                                    | Setup ownership                                                                 |
| ------------------------------------------- | ------------------------------------------------------------------------------- |
| Launcher, transport and activation          | Refreshes the REA stdio connection and enables it.                              |
| Explicit server environment                 | Preserves configured overrides and merges selected provider settings.           |
| Codex timeouts                              | Keeps longer deadlines, raises shorter or missing ones, flags malformed values. |
| Codex approval policies and tool selections | Retains caller choices; refuses known malformed values.                         |
| Unrelated or future server settings         | Retains their parsed values.                                                    |

Dry-run applies the same policy validation and writes no files. A successful
refresh keeps an exact recovery snapshot of the original configuration;
repeating setup with the same settings performs no write. Uninstall removes
the owned REA entry, including its policy, while retaining other servers and
the recovery snapshot. A green registration check establishes known
configuration alignment; it does not prove that a particular client or fork
successfully exposes every REA tool.

Codex treats an unset or empty `CODEX_HOME` as `~/.codex`. Its MCP server
registration accepts `startup_timeout_sec` or the integer `startup_timeout_ms`
for connection initialization and `tool_timeout_sec` for each tool call.
When both startup settings exist, Codex uses seconds. Setup keeps a
milliseconds-only timeout of at least 30 seconds in its original unit. REA registrations use at least a 30-second
startup timeout and a tool timeout derived from the known provider
allowance plus 120 seconds of operation headroom. This yields 450 seconds for
the default Ghidra allowance; an explicit Ghidra startup timeout of 2700
seconds yields 2820 seconds. That 30-second Codex figure is client guidance.
REA's own phase budgets are `REA_MCP_INITIALIZE_BUDGET_MS` (default 15000),
`REA_MCP_TOOLS_LIST_BUDGET_MS` (default 5000),
`REA_MCP_FIRST_CATALOG_BUDGET_MS` (default 20000), and
`REA_MCP_DOCTOR_DEADLINE_MS` (default 30000). Each is a positive decimal
integer of milliseconds from 1 to 2147483647. Unset keeps the default.
Invalid values fail configuration and name the setting. Setup copies a
caller-selected value into the registration, and a change is read from the
environment that starts REA, so it needs a restart. Doctor and packaged
startup probes name the effective milliseconds, whether they came from the
default or the setting, the default, the floor, and the maximum. REA does
not enforce Codex's 30 seconds as the doctor deadline. The 120000 ms
tool-operation headroom and the 64 KiB doctor stderr cap stay fixed. Setup keeps
longer caller-selected timeout values in the REA entry and raises shorter ones;
doctor reports a shorter value as needing a refresh. An explicitly selected
JEB request budget also contributes to the allowance, and an explicit
`REA_GHIDRA_DECOMPILE_TIMEOUT_SECONDS` is added to the Ghidra startup
allowance. A configured IDA
registration's parsed `timeoutMs` contributes for `ida` or `auto` selection.
An explicit `REA_JADX_OPERATION_TIMEOUT_MS` is forwarded with the JADX
registration but does not contribute; raise `tool_timeout_sec` to cover a
longer selected JADX deadline.
These values are client-side deadlines, so increase them in `~/.codex/config.toml` if a
workload needs more time. Devin honors `XDG_CONFIG_HOME` for its
`devin/mcp_config.json` on non-Windows systems.

REA setup configures only Devin's user file. Devin also reads
`.devin/mcp_config.json` and `.devin/mcp_config.local.json` from the working
directory up to the project root (the nearest `.git` or `.jj`). A nested
directory outranks its ancestors, and the local file wins within the same
directory. The highest `rea` entry replaces lower ones. Doctor reports the
file that supplies the entry. Use `rea uninstall --project DIR` to remove an
owned entry from a project's `.devin` files.

### ChatGPT Work on macOS

If Work shows tools outside the families you selected, check the REA entry in
the trusted project's `.codex/config.toml`. On macOS build 30866, Work started
REA without the literal `REA_MCP_TOOL_FAMILIES` value from
`[mcp_servers.rea.env]`, so REA advertised its default catalog. The Codex CLI
bundled with that app delivered the same setting correctly.

For a non-sensitive family selector, replace the existing REA entry's
`command` and `args` with the launcher below. Substitute the absolute Node and
REA paths from your registration, then open a fresh Work window in that project.

```toml
[mcp_servers.rea]
command = "/usr/bin/env"
args = [
  "REA_MCP_TOOL_FAMILIES=electron,javascript-runtime",
  "/absolute/path/to/node",
  "/absolute/path/to/rea.mjs",
  "mcp",
]
```

REA treats this wrapper as manually managed. Doctor reports foreign launcher
ownership and setup leaves the entry alone. Command arguments are visible to
local process inspection, so keep credentials out of the launcher.

If the server is missing altogether, check its `env_vars` list. On the same
build, a server with `env_vars = [{ name = "LANG", source = "local" }]` did
not finish initialization. Using `env_vars = ["LANG"]` for that local variable
allowed it to start. The bundled CLI accepted both spellings.
[Literal environment report](https://github.com/openai/codex/issues/64622) ·
[Structured environment report](https://github.com/openai/codex/issues/64625)

Work returned a final answer in all three paired checks, including the runs
with a missing server. If you're reporting an “Error in message stream,”
include the desktop build and which configuration produced the error in a fresh
window. [Desktop test results](https://github.com/morluto/rea/issues/15077#issuecomment-7259889703)

### Codex with Moonshot or Kimi models

An older REA input containing acyclic local references was rejected by a
Responses-compatible Kimi gateway as “infinite recursion”; expanding those
references succeeded. A separate input under REA's former full input profile
failed the provider's schema-size limit. These are distinct reported failures, not proof that the
canonical schema is recursive. Current REA inputs are already self-contained;
see [schema advertisement](../reference/mcp-contracts.md#schema-advertisement).

For this failure, inspect the active MCP launch command and refresh the REA
installation that command actually runs. A configured package selector or the
installed skill version alone does not identify a cached or still-running
server. Follow [installation and update guidance](installation.md#diagnose-update-and-remove).
REA advertises compact input schemas. A registration that still sets
`REA_MCP_INPUT_SCHEMA_PROFILE = "full"` in `$CODEX_HOME/config.toml`
(`~/.codex/config.toml` by default) fails at startup, so remove that key and
restart/reconnect Codex. Compact advertisement preserves the
tool inventory and canonical server validation while reducing advertised input
detail. The probes in [#5160](https://github.com/morluto/rea/issues/5160) covered
individual tools through one gateway, not the entire current catalog or a
model-driven analysis workflow.

## OMP

For OMP, setup writes a `type: "stdio"` entry to the user-level
`~/.omp/agent/mcp.json`. A relative `PI_CONFIG_DIR` selects a configuration root
under the home directory. For the default profile, `PI_CODING_AGENT_DIR`
overrides the agent directory; a relative value uses the setup working
directory. A named profile selected by `OMP_PROFILE` or `PI_PROFILE` instead
uses `<configuration-root>/profiles/<name>/agent/mcp.json` and ignores
`PI_CODING_AGENT_DIR`. Setup also removes
`rea` from that file's `disabledServers` list, which would otherwise hide the
registration. Doctor treats an `enabled: false` entry as active when
`enabledServers` lists `rea`, as OMP does, unless `disabledServers` also lists
it. Run setup under each profile that should load REA.

## Hermes

For Hermes, setup writes a `mcp_servers.rea` entry to `config.yaml`, preserving
comments and unrelated settings. It resolves that file from `HERMES_HOME`, else
from the platform default Hermes itself uses — `%LOCALAPPDATA%\hermes` on
Windows, `~/.hermes` elsewhere — including any `HERMES_DATA_DIR_SUFFIX`. Hermes
connects an entry unless `enabled` is false, so setup states `enabled: true`.
Aliases whose anchor is defined in the `rea` entry retain their original resolved
values when setup refreshes or uninstall removes that entry. Setup does not
redirect another server's alias to REA's new launcher or policy.
This also covers an anchor on the removed registration key. References to
definitions outside the entry keep sharing the original value, including when
another definition later reuses the same anchor name.

Hermes personal skills install under the active Hermes home's `skills` directory.
Setup, doctor and uninstall share REA's override-root resolver.
If the selected profile's deletion marker cannot be checked, REA reports the
profile as unresolved. Restore access to the reported path and retry.
The configured override root owns its sticky selection: an override inside
the platform default home reads its own `active_profile` and resolves the
named profile beneath itself, including when the final override directory
does not yet exist. The default home's selection never determines an
override's destinations.

For example, with `HERMES_HOME=~/.hermes/sub` and
`~/.hermes/sub/active_profile` set to `other`, setup selects
`~/.hermes/sub/profiles/other/config.yaml` and that profile's skills
directory. Without a selection in the override root, this override uses
`~/.hermes/sub/config.yaml`. A `~/.hermes/active_profile` naming `coder`
does not change either outcome.

To use a profile from the default home, set `HERMES_HOME` to its
`profiles/<name>` directory before running setup.

REA validates the override root before reading its selection, resolving
existing ancestor directories, including symlinks and junctions, even when
the override directory does not exist. An unreadable path or dangling alias
leaves the home unresolved; repair that path before configuring Hermes.
Previewed destinations retain the configured path spelling. Inspect setup's
previewed destinations before applying changes.

An explicit `HERMES_HOME` pointing to `profiles/<name>` selects that named
profile directly, bypassing sticky selection. An invalid, missing or deleted
sticky profile is reported instead of writing into the default home; repair the
profile or run `hermes profile use default` before retrying. It also remains an
unresolved skill selection, so setup cannot report a successful empty installation.
REA follows `HERMES_HOME` whitespace trimming, environment-variable expansion,
and home expansion before resolving that profile. Setup previews the resolved
configuration and skill destinations; doctor and uninstall use those same paths.

## Qoder CLI

For [Qoder](https://docs.qoder.com/cli/mcp-reference), setup writes
`mcpServers.rea` into the user-level `~/.qoder/settings.json` (the
`QODER_CONFIG_DIR` override is honored). Entries carry `command`, `args`, and
`env`; stdio is the default transport. Qoder CLI discovers personal skills
from `~/.qoder/skills` (following `QODER_CONFIG_DIR` when set), so setup
installs its skill copy there.

## Factory Droid

For [Factory Droid](https://docs.factory.com/harness/mcp), setup writes
`mcpServers.rea` into the user-level `~/.factory/mcp.json` (the
`FACTORY_HOME_OVERRIDE` override replaces the home that contains `.factory`).
Entries carry `command`, `args`, and `env`. Droid discovers personal skills
from `~/.factory/skills` ([skills](https://docs.factory.com/harness/skills),
following `FACTORY_HOME_OVERRIDE` when set), so setup installs its skill copy
there.

## Trae

For [Trae](https://docs.trae.ai/ide/add-mcp-servers), setup writes
`mcpServers.rea` into the user-scope `mcp.json` under Trae's VS Code-style
user directory (`%APPDATA%\Trae\User` on Windows,
`~/Library/Application Support/Trae/User` on macOS, and
`~/.config/Trae/User` elsewhere). Entries carry `command`, `args`, and
`env`; stdio is the default transport. Trae discovers personal skills from
`~/.trae/skills` (`%userprofile%\.trae\skills` on Windows), so setup
installs its skill copy there.

The user-level MCP paths follow the editor's VS Code layout. Trae's official
documentation describes the raw JSON editor without specifying those paths;
loading this registration in Trae remains unverified.

## CodeBuddy

For CodeBuddy, setup writes `mcpServers.rea` into the global
`~/.codebuddy/mcp.json` (a standard `mcpServers` JSON file at the user home
root on every platform). Entries carry `command`, `args`, and `env`; stdio is
the default transport. CodeBuddy discovers personal skills from
`~/.codebuddy/skills`, so setup installs its skill copy there.

The global MCP path is a plain JSON file; setup preserves every other server
and top-level key when it upserts `rea`. Loading this registration, the
bundled skill, and real REA tool calls through CodeBuddy are verified.

## Cline

MCP registration already supports both clients: `rea mcp add --agent cline`
(or `cline-vscode`) configures the VS Code extension, while
`rea mcp add --agent cline-cli` configures the CLI. The setup lifecycle uses
`rea setup --client cline` and `rea doctor --client cline` for the CLI.
`rea uninstall` also removes its REA-owned Cline CLI entry.

For Cline's CLI, setup writes `mcpServers.rea` into
`~/.cline/data/settings/cline_mcp_settings.json`; set `CLINE_MCP_SETTINGS_PATH`
to select another file. Otherwise `CLINE_DATA_DIR` selects the data directory,
then `CLINE_DIR` selects the root containing `data`; blank overrides are ignored.
Cline resolves a relative override against its own working directory, so REA
refuses one until it is made absolute; on Windows it must also name a drive or
UNC share, because a path such as `\cline` follows Cline's current drive.
Setup and `mcp add --agent cline-cli` share this native path selection. Entries carry
`command`, `args`, and `env`; stdio is the default transport. Setup preserves
every other server and top-level key when it upserts `rea`, and refuses a
`rea` entry it did not write rather than adopting or overwriting it.

Existing nested `transport` registrations retain their representation during
setup. In that shape, launch `env` and `cwd` belong inside `transport`;
setup preserves those values and other nested metadata separately from outer
registration policy.

Ownership depends on launcher evidence, including for a hand-written `rea`
entry. A launcher of another installed `rea-agents` package or runtime remains
owned with a stale state, so setup can migrate it to the selected installation;
setup backs the settings file up before replacing the entry. When the other
package is a complete copy of the same build and uses the same runtime, doctor
reports the entry as aligned, because it starts the same server. Foreign or
unresolved launchers remain unchanged. For a missing launcher, follow the
recovery guidance under [Launchers and PATH](#launchers-and-path). For a
foreign entry, verify the launcher, then rename or remove the entry and rerun
setup; doctor's remediation names the file and entry.

Cline discovers skills in the shared `~/.agents/skills` directory. Setup
installs the bundled skill there,
and `--skill-client cline` resolves to that shared directory; setup does not
write a second copy under `~/.cline/skills`.

The IDE extension keeps its own MCP settings, reached from the Cline panel's
**Configure MCP Servers** action. Use `rea mcp add --agent cline` for that
registration; `rea setup --client cline` configures the CLI only.

Restart Cline after setup so the client reloads `mcpServers`. Cline's default
MCP tool-call timeout is 60 seconds, and its per-server `timeout` is in seconds,
clamped to 1 to 3600. Setup writes REA's recommended `timeout` (450 by default)
so a cold Ghidra, Hopper, or IDA start is not cut off; see
[client deadlines](#runtime-settings-and-client-deadlines).

Setup, doctor's alignment report, foreign-registration refusal, and uninstall
removal are covered by `tests/acceptance/setup/clineClientSetup.test.ts`.

### If Cline or REA runs out of memory

A `JavaScript heap out of memory` error in VS Code's logs, including
`~/.vscode-server/data/logs/<time>/remoteagent.log` over Remote-SSH, usually
comes from VS Code's extension host, where Cline keeps every tool result from
the current task. It is not usually REA. Start a new Cline task to free that
memory. To give the extension host more memory over Remote-SSH, add
`export NODE_OPTIONS="--max-old-space-size=8192"` (8 GB, for example) to the
remote user's shell profile, then run **Remote-SSH: Kill VS Code Server on
Host** and reconnect.

If REA itself runs out of memory, Cline shows the `rea` server as disconnected.
Add `"NODE_OPTIONS": "--max-old-space-size=8192"` to the `env` of the `rea` entry
in Cline's MCP settings, keeping the values already there; if the entry has a
nested `transport`, its `env` is inside `transport`. Then restart the server;
you can ask your agent to call
`inspect_analysis_settings` and read `node.parent_heap` to confirm the new
limit. This also raises the limit for REA's regex worker, which runs inside the
same process.

## Cline VS Code extension, Kiro, Mastra Code, Zed and Amp

Setup, doctor, update, uninstall and `rea mcp add` share one definition for each
of these clients. Setup offers a client when its directory exists.

| Client                  | `--client`     | User configuration                                                                                                                                                                      | Server table      |
| ----------------------- | -------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ----------------- |
| Cline VS Code extension | `cline_vscode` | `<VS Code user directory>/globalStorage/saoudrizwan.claude-dev/settings/cline_mcp_settings.json`                                                                                        | `mcpServers`      |
| Kiro                    | `kiro`         | `~/.kiro/settings/mcp.json`, or `$KIRO_HOME/settings/mcp.json` when `KIRO_HOME` is absolute and not a filesystem root, the home folder, or an ancestor of it; shared by the IDE and CLI | `mcpServers`      |
| Mastra Code             | `mastracode`   | `~/.mastracode/mcp.json`                                                                                                                                                                | `mcpServers`      |
| Zed                     | `zed`          | `~/.config/zed/settings.json` on macOS, `%APPDATA%\Zed\settings.json` on Windows, `$XDG_CONFIG_HOME/zed/settings.json` on Linux                                                         | `context_servers` |
| Amp                     | `amp`          | `~/.config/amp/settings.json`, or `settings.jsonc` when that is the only one                                                                                                            | `amp.mcpServers`  |

The Cline extension keeps a separate settings file in each editor that runs
it. `cline_vscode_insiders`, `cline_vscodium`, `cline_cursor` and
`cline_windsurf` manage the same file under that editor's user directory
(`Code - Insiders`, `VSCodium`, `Cursor` or `Windsurf` in place of `Code`), and
setup offers each where that editor's Cline settings folder exists.
`VSCODE_APPDATA` applies to all of them; `VSCODE_PORTABLE` only to VS Code.
`rea mcp add --agent cline` keeps add-mcp's meaning, VS Code. A same-named server
in a Zed project file overrides the user registration; doctor reports the user
file for Zed. Kiro uses one `rea` server: a workspace agent file in
`.kiro/agents`, otherwise a profile agent file in `~/.kiro/agents` or
`$KIRO_HOME/agents`, otherwise `.kiro/settings/mcp.json` in the working
directory, otherwise the user file. That entry replaces the whole lower
server, including `disabled: true`. Setup rewrites a profile agent file when
that file is the registration, and it reports a workspace file without
rewriting it. When more than one agent file defines `rea`, doctor and setup
name those files and leave the registration unchanged, because Kiro follows
the selected agent. Uninstall removes `rea` from each file that defines it. For Mastra Code, doctor checks
`.mastracode/mcp.json` and then `.mcp.json` at the Git worktree root, or in the
working directory outside Git, before the user file. Each higher-priority file
replaces the complete same-named server entry. Setup writes the user file.
Run `rea mcp add --agent mastracode --no-global` from the project root to write
its `.mastracode/mcp.json`.

Mastra Code keeps per-server enabled state outside `mcp.json`. Doctor
checks the environment-wide disable flag separately.

Mastra Code skips all MCP sources when `MASTRACODE_DISABLE_MCP` is `1`,
`true`, `yes`, or `on`, ignoring case and surrounding whitespace. Run setup
or `rea mcp add` with the flag unset or false to prepare a registration the
client will load.

Amp reads the nearest `.amp/settings.json` or `.amp/settings.jsonc` from the
working directory up to the Git root, or only the working directory outside a
Git repository. A same-named server there overrides the user entry, and doctor
reports the workspace file. Run `rea uninstall --project DIR` to remove REA's
row from the workspace file in `DIR`.

REA can inspect and remove an existing Amp workspace entry, but
`rea mcp add --agent amp --no-global` cannot create one. Including Amp in a
project-only request rejects the entire selection with
`AMP_PROJECT_SCOPE_UNSUPPORTED` before any client settings change. Keep
`--no-global` and omit `--agent amp` to register the other project clients.
If you want a user-wide Amp registration, run `rea mcp add --agent amp`
separately.

Amp's managed settings, `amp.mcpPermissions` and workspace-server approval can
block a server. Doctor reports workspace approval as unknown. Run
`amp mcp doctor rea` from the project to check approval and startup. When a
workspace has both settings files, Amp uses `settings.json`. At user scope,
REA asks you to consolidate the two files before editing either one.
On Linux, `FLATPAK_XDG_CONFIG_HOME` selects Zed's folder as Zed itself does,
and a Flathub Zed's `~/.var/app/dev.zed.Zed/config/zed` is used when only that
folder exists; with both it and the native folder present, REA cannot tell which
Zed you use and refuses. Zed's comments and formatting are preserved. These
locations follow each client's documentation and source; no installed client
was run to verify loading.

## MCPorter

`rea setup --client mcporter` and `rea mcp add --agent mcporter` write
`mcpServers.rea` into MCPorter's home file: the file `MCPORTER_CONFIG` names,
otherwise the first existing of `$XDG_CONFIG_HOME/mcporter/mcporter.json[c]`
(an absolute `XDG_CONFIG_HOME` only) and `~/.mcporter/mcporter.json[c]`. A new
file goes to the XDG path when `XDG_CONFIG_HOME` is set, as
`mcporter config add --scope home` does. A relative `MCPORTER_CONFIG` depends on
the directory each MCPorter command runs from, so REA refuses writes to
MCPorter and doctor and update report its registration as `unknown` while
still covering every other client. Uninstall stops until it is repaired,
because it cannot tell whether that file holds REA's row.

MCPorter imports Claude Code, Claude Desktop, Codex, Cursor, Windsurf, OpenCode
and VS Code registrations by default, so setup never selects it from detection,
and doctor reports it only when its file holds a `rea` row or you select it.
Update and uninstall refresh and remove the row REA wrote. A project
`config/mcporter.json` entry with the same name overrides the home file.

## fx

Setup and `rea mcp add` write `mcpServers.rea` into fx's profile,
`~/.fx/mcp.json`, or `$FX_HOME/mcp.json` when `FX_HOME` is set. fx accepts only
an absolute `FX_HOME` other than the root and home folders, so REA refuses other
values before writing. An existing profile that still uses fx's older `mcp`
table keeps it; a profile with both tables is refused. Both commands publish the
profile privately: the folder is 0700 and the file 0600 on POSIX systems, and
setup repairs those modes even when the registration is otherwise current.
Windows ACLs cannot be verified through mode bits. fx reloads its MCP servers
with `/mcp reload`; its project `.mcp.json` files need fx's own approval and are
not written by REA.

## Junie

Setup and `rea mcp add` write `mcpServers.rea` into `~/.junie/mcp/mcp.json`, or
`$JUNIE_HOME/mcp/mcp.json` when `JUNIE_HOME` is set (Junie CLI honors it; the
JetBrains plugin reads `~/.junie`). A relative `JUNIE_HOME` depends on Junie's
working directory, so REA refuses it until it is made absolute (on Windows,
with a drive letter or UNC share). Junie loads that
file only while its default MCP locations are enabled. Setup, `rea mcp add` and doctor all refuse or report
a registration Junie would not load: `JUNIE_MCP_DEFAULT_LOCATIONS=false`, or
`mcp-default-locations: false` in `~/.junie/config.json` unless
`JUNIE_CONFIG_DEFAULT_LOCATIONS=false` skips that file. While
`JUNIE_CONFIG_LOCATION` names extra configuration, REA cannot tell and refuses.
A `--mcp-default-locations=false` command-line option is not visible to REA.
Project registration writes `.junie/mcp/mcp.json`.

## Goose

Setup and `rea mcp add` write `extensions.rea` into Goose's user file:
`~/.config/goose/config.yaml` (an absolute `XDG_CONFIG_HOME` replaces
`~/.config`), `%APPDATA%\Block\goose\config\config.yaml` on Windows, or
`$GOOSE_PATH_ROOT/config/config.yaml` when that root is absolute. Goose also
loads `/etc/goose/config.yaml` (`%PROGRAMDATA%\goose\config.yaml` on Windows)
and each `GOOSE_ADDITIONAL_CONFIG_FILES` entry beneath the user file, merging
each extension one field deep. Doctor reports the effective registration across
those layers, for example `enabled: false` from a lower layer. Setup, update and
uninstall change only the user file; a `timeout`, `enabled`, `name`,
`description` or environment map only a lower layer sets is left to that layer
rather than overridden with setup's default. Lower layers are read where Goose
reads them, even when another user, such as an administrator, owns them. A
relative additional entry depends on
Goose's working directory, so REA refuses it. Goose reads its configuration at
startup; restart it after setup.

## Kilo Code

For [Kilo Code](https://kilo.ai/docs/automate/mcp/using-in-kilo-code), setup
and `rea mcp add` write `mcp.rea` into the last user-scope file Kilo loads.
Kilo's config root is `$XDG_CONFIG_HOME/kilo` when `XDG_CONFIG_HOME` is set,
otherwise `~/.config/kilo`, on every OS including Windows. Kilo reads that
root's `config.json`, `kilo.json`, `kilo.jsonc`, `opencode.json` and
`opencode.jsonc`, then the `KILO_CONFIG` file, then `~/.kilocode`, `~/.kilo` and
`KILO_CONFIG_DIR`, each for `kilo.jsonc`, `kilo.json`, `opencode.jsonc` and
`opencode.json`. When none of those files exists, setup creates `kilo.json` in
the root (or in an empty `KILO_CONFIG_DIR`). A relative Kilo path depends on
Kilo's working directory, so REA refuses it. The entry is
`{ "type": "local", "command": [exe, ...args], "enabled": true }`, plus
`environment` only when it is non-empty. `rea mcp add` preserves an existing
`enabled: false`; `rea setup` sets `enabled: true`.
`KILO_CONFIG_CONTENT` is Kilo's highest layer. If it changes the effective
`rea` entry, setup asks for manual repair and doctor reports the entry Kilo
loads. Uninstall leaves the files alone if another layer would keep or reveal
a `rea` entry. See [CLI registration](cli.md#output-and-exit-status) for
project settings. Kilo also reads its legacy extension MCP files
(`mcpServers` in the VS Code extension's `mcp_settings.json`, and the project
`.kilocode/mcp.json` and `.kilo/mcp.json`) at the lowest precedence, below any
`kilo.json` layer. REA neither inspects nor removes them, so a `rea` entry added
there by hand stays in effect after uninstall.

## MiMo Code

For MiMo Code, `rea setup --client mimo_code` and `rea mcp add --agent
mimo-code` write `mcp.rea` into the last existing global file MiMo Code loads:
`config.json`, then `mimocode.json`, then `mimocode.jsonc`, creating
`mimocode.jsonc` when none exists. The config directory is
`$MIMOCODE_HOME/config` when `MIMOCODE_HOME` is set (it must be absolute),
otherwise `$XDG_CONFIG_HOME/mimocode`, or `~/.config/mimocode` when
`XDG_CONFIG_HOME` is unset. MiMo Code loads the `MIMOCODE_CONFIG` file after
the global files, and `~/.mimocode/` and then `MIMOCODE_CONFIG_DIR` after every
project file. Setup writes the last existing file among them, so it repairs a
stale or disabled entry there rather than reporting the global file as
current. The entry is
`{ "type": "local", "command": [exe, ...args], "enabled": true }`, plus
`environment` only when it is non-empty. Comments and unrelated settings are
preserved, and a second setup leaves a single REA entry.

Project files (`mimocode.json`, `mimocode.jsonc`, and the same names under
`.mimocode/`) are read-only in this integration: doctor reports when a project
entry disables or replaces the user registration, and setup and uninstall do
not edit project files. When a project entry only overrides settings such as
environment values, timeout, or activation, setup and `rea mcp add` keep those
project settings in force inside the project: values that would otherwise be
lost are saved in the last global file that loads before project files, and a
stale entry in a later-loading user file is refreshed without copying the
project-overridden values above it. That includes a recorded
`XDG_CONFIG_HOME` fallback when the project entry overrides that variable, so
the fallback still identifies the saved REA settings outside the project. If
that later-loading user file instead defines a remote or otherwise
non-REA-owned `rea` registration, setup and
`rea mcp add` stop and name that file rather than saving a local entry below
it that MiMo Code would not use. The same applies when an earlier
later-loading user file defines such a registration and no project entry
exists: writing the last file would replace it, so setup and `rea mcp add`
stop and name the earlier file. When setup updates the global file and then
cannot refresh the later-loading file, the failure names the file already
updated and its backup instead of reporting that nothing changed. When no
native file defines `rea`, MiMo Code imports the same-name entry from Claude Code settings (`~/.claude.json`, then the
project `.claude.json`); doctor identifies that source and its activation.
Setup does not shadow an imported registration REA does not own, carries an
owned import's environment and timeout into the native entry, without
copying values above settings an earlier later-loading user file already
overrides, and stops when the import file cannot be read instead of treating
it as absent. When the home
and project imports differ in environment, timeout, or activation, setup and
`rea mcp add` stop instead of collapsing both scopes into one global entry.
Uninstall reports when removing the native entry would expose an imported
one instead of changing either file. Setting `MIMOCODE_DISABLE_CLAUDE_CODE_MCP` or
`MIMOCODE_DISABLE_CLAUDE_CODE` to `true` or `1` turns the import off in MiMo
Code and in REA's reporting. `MIMOCODE_MIMO_ONLY` leaves it on.

## Mistral Vibe CLI

For [Mistral Vibe CLI](https://docs.mistral.ai/vibe/code/cli/mcp-servers),
`rea setup --client vibe` writes a named `[[mcp_servers]]` stdio entry (`name = "rea"`,
`transport = "stdio"`, `command`, `args`, and `[mcp_servers.env]` when provider
overrides are set) into `~/.vibe/config.toml`, or `$VIBE_HOME/config.toml` when
`VIBE_HOME` is set. Leading `~` in `VIBE_HOME` expands to the user's home; a
relative or Windows drive-less `VIBE_HOME` depends on Vibe's working directory
and is refused until made absolute.

Setup and `rea uninstall` preserve sibling `[[mcp_servers]]` entries (including
nested tables such as `[mcp_servers.env]` and `[mcp_servers.auth]`), unrelated
TOML settings, and comments. Re-running setup keeps a single REA entry. A
user-owned `name = "rea"` entry (or duplicate `rea` rows where any entry is not
REA-owned) is reported as a collision and left unchanged. Malformed TOML or a
non-array `mcp_servers` value blocks setup and uninstall before any write.

If `rea` is on `PATH`, Vibe's manual registration command is:

```bash
vibe mcp add rea --transport stdio --command rea --arg mcp
```

Mistral Vibe CLI's `enable_mcp = false` setting blocks MCP tools and native
registration commands. When `enable_mcp = false` appears in `config.toml` or
`VIBE_ENABLE_MCP` is set to a falsy value (`0`, `false`, `f`, `n`, `no`, `off`),
setup refuses to report a usable registration and `rea doctor --client vibe`
reports why MCP is unavailable. A non-boolean `enable_mcp` value is reported as
malformed. Setup edits only the user-level `config.toml`; project-level
`.vibe/config.toml` overrides and remote organization/workspace admin
configurations (cached by Vibe in `managed_config_cache.json`) are outside
setup's scope and are not verified offline unless reflected in `config.toml`.

Vibe discovers user skills from `~/.agents/skills` (as well as `~/.vibe/skills`),
so setup uses the shared `~/.agents/skills` destination instead of writing a
second copy. Disposable-profile TOML round trips, collisions, malformed files,
and `enable_mcp = false` checks are covered by REA's tests. With Mistral Vibe
3.2.0 on Linux, Vibe's configuration schema loaded this registration and its
MCP integration discovered REA's tools over stdio; after `vibe mcp add`
rewrote the file, setup left it unchanged and `rea uninstall` removed only the
REA entry. Other Vibe releases and platforms are unverified.

## WorkBuddy

For [WorkBuddy](https://www.workbuddy.cn/docs/workbuddy/From-Beginner-to-Expert-Guide/Function-Description/MCP-Guide), setup writes `mcpServers.rea` into the
global `~/.workbuddy/mcp.json` (a standard `mcpServers` JSON file at the user
home root on every platform). Entries carry `command`, `args`, and `env`;
stdio is the default transport. WorkBuddy discovers personal skills from
`~/.workbuddy/skills` (`%userprofile%\.workbuddy\skills` on Windows), so
setup installs its skill copy there.

The global MCP path is a plain JSON file; setup preserves every other server
and top-level key when it upserts `rea`. WorkBuddy also reads a project-level
`<project>/.workbuddy/mcp.json`, which setup does not touch: it registers the
user-level file only. Loading this registration and real REA tool calls
through WorkBuddy are verified.

For CodeBuddy and WorkBuddy, REA's write checks cover their documented stdio
entries. If an existing `rea` row contains fields whose native interpretation is
unclassified, setup preserves it and reports unknown write applicability before
changing the file. Doctor retains any established launcher ownership while
reporting alignment as unknown. This does not prevent safe removal of a row
whose REA ownership is established.

## ZCode

For [ZCode](https://zcode.z.ai/en/docs/mcp-services), setup registers `rea` in the nested `mcp.servers` table of the
user-level `~/.zcode/cli/config.json`. Entries carry `command`, `args`, and
`env` without a transport discriminator. ZCode discovers personal skills from
`~/.zcode/skills` rather than the shared directory, so setup installs its
skill copy there.

ZCode reads the user-scope `~/.agents/mcp.json` fallback only while the native
`.zcode` config defines no servers at all, with no merging. When setup writes
the first native server into an empty table, it copies the fallback's
`mcpServers` entries into the native table so they keep loading, and leaves
the fallback file untouched. Existing REA environment overrides are preserved
when refreshing its command. A malformed or unreadable fallback file fails setup instead of
being silently suppressed; repair or remove it and rerun. Uninstall removes an
REA-owned `rea` entry from both the native table and the fallback, backing up
each changed file. If removing the last native server would activate a retained
fallback server, uninstall refuses before changing either file; review the
fallback configuration before retrying. Other fallback servers, settings and a
foreign `rea` entry are kept. ZCode disables a
server with `enable: false` on its entry; doctor reports such a registration
as stale, and rerunning setup removes the flag to repair it. In shared storage
that setup preserves (the fallback file), the flag binds every reader, so doctor
reports the stale row with `manual_conflict: "shared_disabled_activation"`:
re-enable it in the product that disabled it rather than rerunning setup. Native configuration
uses strict JSON; setup refuses comments, trailing commas and a BOM rather than
writing a registration ZCode cannot load.

## FreeBuff

For FreeBuff, `rea setup --client freebuff` writes `mcpServers.rea` into the
user-scope `~/.agents/mcp.json` shared-agent file. Entries carry `command`,
`args`, and `env`; stdio is the default transport. The personal skill location
is `~/.agents/skills`, so setup installs its skill copy there. Because the same
file doubles as ZCode's user-scope fallback (see above), a `freebuff`
registration is also in the file ZCode uses until ZCode defines its own native
server. Setup and doctor detect FreeBuff from its own profile directory
(`~/.config/freebuff-desktop`), not from the shared `.agents` folder that REA's
skill installs create for every client.

FreeBuff MCP loading and skill discovery have not been verified with an
installed native FreeBuff client/version; filesystem tests cover REA's editing,
discovery, and ownership behavior only. Automatic applicability requires the
FreeBuff profile directory even when the shared MCP file exists.
When uninstall cannot establish FreeBuff or another shared-storage reader from
product discovery, a malformed or unreadable shared MCP file is retained
unchanged and does not stop other REA removals, including `--purge-data`. When
FreeBuff or ZCode product applicability is established or unresolved, the same
malformed shared file stops uninstall before removals. See
[Diagnose, update, and remove](installation.md#diagnose-update-and-remove).

FreeBuff setup support requires `rea-agents@6.8.0` or later (including the
current npm `latest` release). Older versions reject
`rea setup --client freebuff` as an unsupported client. See the
[installation guide](installation.md#supported-agents) for client availability.

## DeepSeek Harness

DeepSeek Harness registers MCP clients through a Cordis YAML patch sequence
rather than a `mcpServers` object. `rea setup --client dsh` appends (or
replaces) the REA entry in the home patch `$DSH_HOME/cordis.patch.yml`
(`~/.dsh/cordis.patch.yml` when `DSH_HOME` is unset), preserving unrelated
patches and comments. `rea doctor --client dsh` checks that same entry id.
`rea uninstall` removes it by scanning supported clients; uninstall takes no
`--client` flag. The home patch applies to every Harness profile, so the
registration is written once and no per-profile edit is needed.

Setup, doctor and uninstall resolve `DSH_HOME` and `DSH_AGENTS_HOME` as Harness
does: unset, empty or whitespace-only values use `~/.dsh` and `~/.agents`,
respectively. Bare `~`, `~/` and `~\` expand to the user home; other relative
values resolve against the command's working directory. Nonblank values retain
their original spaces, and the agents root is independent of the Harness home.
Run REA and Harness from the same working directory when using relative overrides.
The written entry is:

```yaml
- insert:
    - id: rea-mcp
      name: "@deepseek-ai/dsh-mcp-client"
      config:
        serverName: rea
        transport: stdio
        command: /absolute/path/to/node
        args: ["/absolute/path/to/rea/scripts/rea.mjs", mcp]
        toolCallTimeoutMs: 450000
```

The `toolCallTimeoutMs` field is derived from REA's known provider allowance
plus 120 seconds of operation headroom, with the same derivation as the Kimi
Code tool timeout above. The default is 450000 ms, covering the default
330-second Ghidra startup; without the field, DeepSeek Harness applies its own
60000 ms tool-call default, which a native provider startup alone can exceed.
Setup keeps a longer `toolCallTimeoutMs` and Cordis expressions. It writes the
recommended literal when the field is missing, malformed or shorter, and doctor
reports those registrations as stale with the reason. Doctor's advisory
identifies a timeout whose effective value is unknown because it is an
expression.

Setup preserves caller-owned Cordis expressions and replaces launcher fields
with literal values that doctor can verify. It refuses to edit an expression
that produces the entire REA config, or a group-targeted REA insertion. Use a
literal config and a root-level insertion as shown above.

For a global npm installation, the launcher is under
`$(npm root -g)/rea-agents/scripts/rea.mjs`. Restart Harness after setup.
It exposes tools as `mcp__rea__<tool_name>`. Run
`rea setup --skill-client dsh --dry-run` and review the destination.
Then run `rea setup --skill-client dsh --yes` to install the workflow in
`~/.agents/skills` (`$DSH_AGENTS_HOME/skills` when configured). Harness
discovers that directory, and its native `skill` tool can load
`reverse-engineer-anything`.

Keep the default `full` catalog with Harness 0.2.0-rc.2. In a headless
loopback-model probe, `discover_tools` activated the requested tool. Harness
re-fetched `tools/list` and received the new definition, but its next model
request still omitted that tool. Verify that an active task can call a newly
listed tool before opting into hot/cold on another Harness version. To restore
upfront advertisement, run `rea setup --client dsh --tool-catalog-profile full`
and restart Harness.

### If a new chat hits its token limit after adding REA

If your [DSH MCP client supports on-demand tool loading](https://github.com/deepseek-ai/deepseek-harness/blob/bb6cdc38265d7e445b9ae6e18ff025cc918a9b87/packages/mcp/mcp-client/README.md#model-experience),
run the following command and review the setup plan.

```sh
rea setup --client dsh --dsh-tool-loading on-demand --no-skill
```

Setup sets `toolLoading: on-demand` in the `rea-mcp` entry and selects REA's
`full` catalog for DSH. DSH lists short summaries, loads complete definitions
when needed and reuses them in the same conversation. Fully restart DSH,
start a new chat and ask your agent to use an REA tool twice.

Setup keeps any tool family filter. Add `--tool-pack all` to restore every
family. To load definitions up front again, use `--dsh-tool-loading eager`.
Omit the option to keep the saved loading mode.

If your DSH version does not support that option, run
`npx rea-agents@latest setup --client dsh --tool-families session --no-skill`
or ask your agent to run it for you. Review the setup plan before applying
it, then fully restart DSH. This smaller catalog is suitable for testing
session tools. Use the tool families your task needs, such as `artifact`
for file identification.

REA also advertises [tool-family metadata](../reference/mcp-contracts.md#identity-and-discovery)
that a compatible client or gateway can use to group definitions. Those labels
do not establish support for loading tools during an active task.

REA's optional [native client verification](../development/testing.md#end-to-end-integration-and-golden-evidence)
checks headless chat, skill loading, all tool input schemas and actual analysis
using the installed Harness and a local model fixture. This establishes the
Harness integration, with live DeepSeek API compatibility remaining unverified.
See the [Harness MCP guide](https://github.com/deepseek-ai/deepseek-harness/blob/639ed015397290b3745d163aafe02ffee4aa3f84/packages/mcp/mcp-client/README.md)
for its native configuration contract.

<a id="llamacpp"></a>

## llama.cpp

Use REA from llama.cpp's local Web UI through `llama-server`'s native stdio
MCP support. REA supplies the analysis tools; llama.cpp runs your chosen model.
It is not a replacement for a native analysis provider such as Ghidra or Hopper.

Install REA in a persistent location so the configuration below can use a stable
entrypoint. For a project-local installation, run this in your chosen directory:

```bash
npm install --save-exact rea-agents
```

Or install it globally:

```bash
npm install --global rea-agents
```

See [package runners and global installation](installation.md#package-runners-and-global-installation)
for runtime requirements and installation options. Running `npx rea-agents setup`
alone does not create either installation; do not use its temporary package-cache path.
Use a llama.cpp build whose `llama-server --help` lists
`--mcp-servers-config`; older builds without that option cannot use this route.
The configuration below uses an already installed REA package, so tool discovery
does not depend on downloading an npm package during server startup.

Save a JSON file, for example `rea-mcp.json`:

```json
{
  "mcpServers": {
    "rea": {
      "command": "/absolute/path/to/node",
      "args": ["/absolute/path/to/rea-agents/scripts/rea.mjs", "mcp"],
      "timeout_ms": 450000
    }
  }
}
```

Replace both paths with your installation's actual paths. For a project-local npm
installation, run `npm root` in that project; the script is under
`$(npm root)/rea-agents/scripts/rea.mjs`. For a global installation, use
`$(npm root -g)/rea-agents/scripts/rea.mjs` instead. Write the resulting absolute
paths as JSON strings; llama-server does not expand shell expressions there.
On Windows, use forward slashes, such as `"C:/Program Files/nodejs/node.exe"`,
or double each backslash, as in `"C:\\Program Files\\nodejs\\node.exe"`.
Apply this to both `command` and the script path in `args`. Single backslashes
can make the JSON invalid or change the path through escape sequences.
`node -p "JSON.stringify(process.execPath)"` prints your current Node.js executable
as a quoted, escaped JSON string that can be used as the `command` value.
Use the version supported by REA. Preserve any other
servers if you are adding REA to an existing configuration. `timeout_ms` is
llama.cpp's per-tool-call timeout, including cold engine startup. The example
allows REA's default 330-second Ghidra startup budget plus 120 seconds for the
operation. Increase it if you configure a longer provider allowance or need more
operation time; see [provider deadlines](../reference/mcp-contracts.md#ghidra-first-query-deadlines-and-recovery).

Start the server with your own tool-capable GGUF model:

```bash
llama-server -m /absolute/path/to/model.gguf \
  --host 127.0.0.1 --port 8080 --parallel 1 --ctx-size 16384 \
  --mcp-servers-config /absolute/path/to/rea-mcp.json
```

Open `http://127.0.0.1:8080`. REA tools appear with a `rea_` prefix, such as
`rea_analyze_javascript_application`. Select only the tools needed for the
conversation in the Web UI's tool settings: discovery of REA's complete catalog
does not mean that its schemas and results fit the selected model's context.
Choose a context size your model and machine support. For a first check, enable
`rea_analyze_javascript_application` and ask it to inspect a small JavaScript
directory you own. This task needs no native analysis engine. Inspect the
returned Evidence and limitations rather than relying only on the model's summary.

If the model prints a proposed call as ordinary text, REA has not been called.
Check the selected model and its chat template against llama.cpp's function-calling
guidance. A working MCP connection does not establish reliable tool selection by
every model.

`--tools all` is not needed; it enables llama.cpp's separate built-in tools.
`--ui-mcp-proxy` is also not needed for this server-side stdio connection.
REA's setup wizard does not register llama.cpp automatically; pass the JSON
file to llama-server explicitly and restart it after changes.

The MCP child runs with llama-server's permissions. Loopback binding does not
sandbox it or make every REA operation read-only. Enable only trusted commands,
keep the server local, and select targets and operations you are authorized to use.

See llama.cpp's [MCP server configuration](https://github.com/ggml-org/llama.cpp/blob/master/tools/server/README.md#mcp-servers)
and [function-calling guidance](https://github.com/ggml-org/llama.cpp/blob/master/docs/function-calling.md).
The [verification record](../development/client-verification.md#llamacpp) distinguishes connection
checks from model behavior and lists the tested versions.

## Hosted OpenAI-compatible models

If your agent runs locally but uses a hosted model, enter the service's base
URL, model ID and API key in the agent's model settings, not in REA's provider
settings. Keep REA's [local stdio registration](installation.md#mcp-registry)
unchanged. The agent may send prompts and tool results to the hosted service,
so use a sample you can share.

A successful `tools/list` means the client can discover tools. The model must
also support the client's tool-calling protocol and have room in its context
window for the [selected tool schemas](#client-tool-limits) and results.

For a first check, ask the agent to run `analyze_javascript_application`
([shown by some clients](#client-tool-names-and-discovery) as
`rea_analyze_javascript_application`) with `input_path` set to the absolute
path of a small JavaScript project you own. Check the client's tool history
for a real call and inspect the returned Evidence for coverage and unknowns.
A proposed call printed in chat is not a tool result.

## Other client settings

For OpenCode, setup writes the V1 `mcp.rea` entry, which OpenCode V1 and V2
both load. If the configuration already uses OpenCode V2's native
`mcp.servers` table, setup registers REA there instead and replaces any earlier
`mcp.rea` entry from REA. Setup honors `OPENCODE_CONFIG_DIR` and
`OPENCODE_CONFIG`, preferring the later-loaded JSONC file when both JSON and
JSONC exist. The ordinary XDG global configuration still participates when a
custom directory is selected. OpenCode V2 discovers project configuration
from the filesystem root to the current working directory. It loads
`opencode.json` and `opencode.jsonc` across those directories first, then the
files in their `.opencode` directories. When a loaded file uses the native
`mcp.servers` table, REA applies V2's whole-row replacement rule. If the files
use only legacy `mcp.NAME` tables, REA merges server fields across layers. An
explicit legacy `enabled` value overrides an earlier one. Setup writes a
native row in the selected upper file whenever a loaded layer uses
`mcp.servers`. Lower files and peer servers stay intact. A legacy server
named `servers` that conflicts with the native table requires manual repair.
Doctor checks the effective registration and reports its scope. For a project
registration, run provider probes separately with settings you explicitly
select in the terminal. Plain `rea uninstall` removes user
registrations. Use `rea uninstall --project DIR` to select a project; REA
can remove an owned registration defined in that directory and checks whether
removal would expose another launcher. Ancestors remain read-only.

OpenCode's system `opencode.json` and `opencode.jsonc` override user and project
files: `/etc/opencode` on Linux, `/Library/Application Support/opencode` on macOS
and `%ProgramData%\opencode` on Windows. On macOS, managed preferences for
`ai.opencode.managed` in `/Library/Managed Preferences` override them; the
current user's profile replaces the machine-wide one. REA reads these files and
never edits them. When they set `rea`, doctor reports that file, setup refuses a
write they would override, and uninstall leaves the client unchanged. A file REA
cannot read or parse leaves OpenCode unresolved. A user or project path that
links to one of them is refused. On Windows, `%ProgramData%` lets any local user
create files by default, so check who owns a system file there before trusting
it. REA does not check the owner; its doctor, setup and uninstall messages about
these files say so.

An OpenCode V2 server replaces the same-named lower server. V1 can combine
fields from both. When complete legacy registrations would produce different
settings across versions, REA reports the ambiguity and leaves the files alone.
Confirm the running version and inspect the system registration before making
changes.

An `mcp.use` policy that denies `rea` in a user, system or managed file makes
doctor report the registration stale and stops setup and `rea mcp add`. The last
matching statement wins, with user files evaluated before system and managed
ones. Project and OpenCode Console policies are not read.

Grok Build loads `[mcp_servers.rea]` from `$GROK_HOME/config.toml`, or from
`~/.grok/config.toml` when `GROK_HOME` is unset or empty. Setup edits that server
table, `[mcp_servers.rea.env]`, and a root `disabled_mcp_servers` entry that
names `rea`. It raises `startup_timeout_sec` to 30 seconds when it is missing or
shorter, keeps a longer one, and leaves every other name in that list.
Running `rea mcp add --agent grok-build` refreshes the launcher and preserves
the disabled list. To re-enable a paused server, run `rea setup --client grok_build`.
[Grok supports longer startup timeouts](https://docs.x.ai/build/features/mcp-servers)
for cold package-runner launches. The shared skill installed under `~/.agents/skills` is already
on Grok Build's skill path.

Grok Bot (`grok_bot`) is detected from `~/.grokbot`, or from `SAND_DATA_ROOT`
when that value is an absolute path. A relative or empty `SAND_DATA_ROOT`
stays on `~/.grokbot`. That directory is not the connector store. Grok Bot
keeps connectors in the signed-in account and runs them on its hosted
computer. It does not import `mcp.json` from the data directory, and it does
not attach a stdio server running on this machine. Setup does not call the
account connector API, does not write a registration file, and does not report
the data directory as aligned. Ask the Grok Bot chat to add a custom MCP
server named `rea` that runs on the Bot's computer. To keep that server on one
release, replace `latest` with its version.

```bash
npx -y rea-agents@latest mcp
```

Do not put credentials in that command or its arguments. `rea doctor --client grok_bot`
reports this manual step. `rea uninstall` does not remove the account connector.

## Skill selection and maintenance

Use `rea setup --skill-client shared --skill` for the shared skill under
`~/.agents/skills`, or `--skill-client claude_code --skill` for a client-specific
copy. See [skill destinations](installation.md#skill-destinations) for scope
and verification.

Doctor reports each selected copy that is missing or stale and gives a repair
command for that location. If setup can't write a file, check the reported
path, operation and recovery backup. Correct any path or permission problem
before retrying. Unresolved profiles stay out of the write plan.

## Persisted provider settings

Use `rea config --set NAME=VALUE` to save a provider path in
`${XDG_CONFIG_HOME:-~/.config}/rea/rea.json`. `rea config --get NAME --json`
shows the value and its source. A missing value has source `none`. For Hopper
on macOS and Linux, it reports the launcher path the provider would try when
no value is set.
`rea config --unset NAME` removes the saved value. Environment variables override the file, and absent settings
use provider discovery. When setup relies on saved defaults from a non-default
`XDG_CONFIG_HOME`, it records that directory only if the client registration
does not already define `XDG_CONFIG_HOME`. Each MCP start reads the saved
file from the selected directory. Setup uses its saved IDA request budget
when recommending client deadlines and preserves any existing client deadline.
When one client is selected, doctor uses that registration's configuration
location for provider probes. The JSON report lists the effective settings
and their source (`env`, `config`, or `auto`) under
`providerInspections[].providerSettings` and `staticProviderSettings` for
Hopper and ILSpy. Setup leaves values from the saved file in that file so a
later edit takes effect at the next MCP start.

REA accepts UTF-8 JSON with or without a single leading byte order mark
(BOM). If `rea config --get NAME --json` reports `configuration_invalid`
after an editor change, check for a second BOM or one after whitespace.
A leading U+FEFF inside a setting's string is part of its value. If a path
fails an exact comparison, check the effective value before editing the file.
Setting a value to its current value leaves the original bytes untouched
and creates no backup. A change to an existing file preserves its original
bytes, including any BOM, in `rea.json.rea.backup` and writes UTF-8 JSON
without a BOM.

You can repeat `--set` to save several settings in one command. If two
assignments give the same setting different values, REA rejects the entire
edit and leaves the file and its backup untouched. Keep one value per
setting and retry. Repeating an identical assignment is allowed.

If a manual merge leaves two declarations of the same setting, reads still
use the last value. A `--set` or `--unset` that would rewrite the file stops
before changing the file or its backup. Keep one declaration for each
setting in `rea.json` and retry the edit.

If doctor reports malformed or unreadable configuration,
repair the named file or restore the verified backup. MCP startup reports the
same file error.
