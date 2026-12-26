# Installation and setup

Run REA, connect your selected agents, and check the tools needed for your task.
Setup previews configuration changes and asks for approval before applying them.
New to REA? The [step-by-step guide on rea.tools](https://rea.tools/get-started/)
walks through setup for your computer and agent. Check [host compatibility](../reference/supported-targets.md#host-compatibility)
for Node.js versions on older Macs, Windows on ARM, WSL2 and provider requirements.

| Task                                  | Section                                                                                                             |
| ------------------------------------- | ------------------------------------------------------------------------------------------------------------------- |
| Connect an agent                      | [Start setup](#start-setup), then [review changes](#review-setup-changes)                                           |
| Run REA without registering MCP       | [One-off CLI use](#one-off-cli-use)                                                                                 |
| Install with Nix                      | [Nix profile](#nixos) or [NixOS configuration](#declarative-nixos-installation)                                     |
| Install a Claude Code/Codex plugin    | [Agent plugins and marketplaces](#agent-plugins-and-marketplaces)                                                   |
| Install the Cursor Marketplace plugin | [Cursor Marketplace](#cursor-marketplace)                                                                           |
| Run unreleased code                   | [Run REA from a checkout](#run-rea-from-a-checkout)                                                                 |
| Diagnose one task                     | [Scoped readiness checks](#check-readiness-for-your-task)                                                           |
| Configure an analysis engine          | [Hopper](#hopper), [Ghidra](#ghidra), the [IDA guide](../providers/ida-provider.md), or [Kuna](../kuna-provider.md) |
| Update or remove REA                  | [Maintenance](#diagnose-update-and-remove)                                                                          |
| Resolve a client-specific problem     | [Client configuration](client-configuration.md)                                                                     |

## Start setup

```bash
npx rea-agents setup
```

REA can inspect files on its own. For deeper analysis of compiled programs,
it uses a separate tool such as [Ghidra](#ghidra).

npm may ask to download REA before setup starts. REA then asks you to
[review and approve its setup plan](#review-setup-changes).

During package resolution, npm may print a deprecation warning for `prebuild-install`
from transitive native dependencies (such as Frida). This warning originates from
the upstream dependency tree and does not affect REA or indicate setup failure.

For the latest published release, use `npx rea-agents@latest setup`.
[Package-runner and global-installation options](#package-runners-and-global-installation)
cover explicit versions, Bun, runtime requirements, and the curl wrapper.

If you use npx, replace `rea` at the start of the commands below with the
same npx launcher, such as `npx rea-agents` or `npx rea-agents@latest`.

## Review setup changes

Setup preselects agents it detects or has already registered. Select the ones
you want to use. It adds REA to those agents and installs the bundled workflow
unless you choose `--skill=false`. With no agent selected, setup can install
just the [shared skill](#skill-destinations).

The plan shows which files will change, where backups go, and any steps you
need to take yourself. Hopper installation needs separate approval. Setup can
also save paths for an existing Ghidra installation. Press Ctrl-C before
approval to leave the plan unapplied.

Setup keeps unrelated settings and valid overrides. It stops before writing
if the configuration is unsafe or it cannot verify that an existing `rea`
entry belongs to REA. For an old npm cache path, follow the
[stale registration repair](#repair-a-stale-package-runner-registration).
If a file changes while setup is running, check the
reported path and rerun setup. After an interrupted or failed apply, read the
reported outcomes before retrying. Setup keeps the first `.rea.backup` and names
the recovery copy when it needs to save newer bytes. Quit clients before
editing their configuration.

Quit Claude Desktop fully before approving its setup plan. If it stays open,
it can overwrite the registration. On Windows, see
[where Claude Desktop reads its configuration](client-configuration.md#claude-desktop).

After approval, follow the completion message. It tells you which agents to
restart, which already work, and whether an analysis tool is missing. See
[available providers](cli.md#choose-a-provider) if your task needs another
analysis tool. Then [check readiness for your task](#check-readiness-for-your-task).

To preview specific changes, repeat `--client` for each agent:

```bash
rea setup --client codex --client cursor --skill=false --dry-run
```

For scripts, `rea setup --json` reports the plan without applying it and
includes a compact `.doctor` summary. Use `--yes --client <client-id>` to
apply to named clients, or `--yes --all-detected` for every detected
client. Using both scope options combines them. With neither scope flag,
`--yes` selects only existing REA-owned registrations. Add
`--install-hopper` to approve a Hopper install in a script.

Setup writes prompts and progress to stderr. Use `--accessible` for
sequential yes/no prompts or `NO_COLOR=1` to turn off color. Redirecting any
standard stream disables implicit interactive setup. A dry run reports
`planned` and a declined or cancelled plan reports `cancelled`, both with
exit code 0. A required approval that was never given reports
`needs_confirmation` and exits 1.

### Skill destinations

Setup installs the skill in each selected client's personal skill directory.
With no client selected, the standalone skill goes to `~/.agents/skills`.
See [client configuration](client-configuration.md#skill-selection-and-maintenance)
for client-specific paths and repair steps.

Use `--skill-client` to choose skill destinations separately from MCP
registrations. Repeat it to include several destinations. For example, this
previews a Codex registration and a Claude Code skill:

```bash
rea setup --client codex --skill-client claude_code --dry-run
```

Add `--skill-client codex` to include the Codex skill. To refresh just the
Claude Code skill, run `rea setup --skill-client claude_code --yes --json`.
Use `rea doctor --skill --json` to check the installed copies.
`doctor.scope.skill_clients` shows which copies setup checked, and
`identity.skill.state` reports readiness.

A symlink or a path blocked by a regular file can prevent setup from writing a
selected skill. Use a regular skill directory or rerun with `--skill=false`
to register the client alone. If installation reports a conflict or failed
recovery, check the named files and backups before retrying.

## Check readiness for your task

Run `npx rea-agents doctor` after `npx rea-agents setup`. If you installed
the `rea` command, run `rea doctor`. Doctor checks your installation
without changing it. You can also ask your agent to run the check.

| What to check                      | Command                                                  |
| ---------------------------------- | -------------------------------------------------------- |
| One analysis engine                | `rea doctor --provider ghidra --json`                    |
| One agent registration             | `rea doctor --client codex --json`                       |
| Installed workflow instructions    | `rea doctor --skill --json`                              |
| Agent and analysis engine together | `rea doctor --client qwen_code --provider ghidra --json` |

See the [client IDs](#supported-agents) and [available providers](cli.md#choose-a-provider).
To check a desktop build workflow, use `--provider desktop_build` with the
client you selected.

Without a scope option, doctor checks all detected clients and optional
engines, including ones you never set up. If the full report is unhealthy,
check `configured_scope.failing_checks` for problems with the parts you set
up. The `configured_scope.command` field gives you a command to rerun those
checks. In an explicit scope, `scope_checks` determine `healthy` and the exit
status. `--target` adds a target check. Use a scope option as well to limit
the rest of the report.

Before opening a compiled program, run `npx rea-agents doctor --json` or ask
your agent to run it. A healthy Android setup with JADX alone cannot analyze
a Windows `.exe`. Check `native_analysis.available_providers` for tools
that passed the provider and startup checks. A problem with one provider
can leave others available. For one client, use `--client cursor` or the
name of your client to check its saved settings.

If `native_analysis.status` is `blocked`, look up each name in
`blocking_checks` in the report's `checks` list and follow its guidance.
`unknown_providers` lists the tools Doctor could not verify. If no tool is
available, ask your agent to help you [choose one](cli.md#choose-a-provider)
before installing anything.

Even with `--target`, Doctor does not open your file with a provider.
`native_analysis.target_support` therefore says `not_checked`.

When you select one client, provider checks use settings from its saved
registration. If the registration points to a missing Ghidra installation,
check the `ghidra-installation` row for the path and remediation. An
`unknown` registration environment check can mean the client file omits an
environment setting present in your terminal. That check alone does not make
the report unhealthy. Preview
`rea setup --client <client-id> --skill=false --dry-run` from that terminal
to see whether setup can save the setting.

To check what the running agent can actually use, call `binary_session`
through that agent and read `result.tool_availability`. See
[MCP discovery](../reference/mcp-contracts.md#identity-and-discovery).

If more than one engine can open a native target, choose one with
`--provider` on the CLI or `provider_id` in `open_binary`. See
[provider selection](cli.md#choose-a-provider).

### Linux owned-process prerequisite

On Linux, REA's shared process supervisor requires a procps-compatible `ps`
for ownership checks before launching a child. Ghidra, JADX, firmware tools
and static JavaScript/Electron analysis use these checks. REA runs the first
executable of `/bin/ps`, `/usr/bin/ps` and `/run/current-system/sw/bin/ps`
(NixOS), and searches its own `PATH` only when none exists, so a wrapper or
agent `PATH` cannot replace the system `ps`. On macOS REA always runs
`/bin/ps`. Install your distribution's `procps` or `procps-ng` package before
running those workflows. A missing or incompatible command causes a refusal
before the supervised child starts; its message and `ps_command` and
`ps_source` diagnostics name the `ps` REA ran.

The public error code varies by caller: `capability_unavailable`,
`provider_unavailable` or `execution_failure`. Some provider adapters report
only a generic startup error. Check this prerequisite before following
provider-specific recovery advice.

`binary_session` still returns status on such a host. Providers whose
readiness check reaches the owned-child launch, such as Ghidra's Java probe,
JADX and Apktool, report themselves unavailable with a reason naming the
missing `ps`. A provider that fails an earlier configuration check, such as
JADX without `REA_JADX_MCP_JAR`, keeps that reason. The other providers keep
their own status. `open_binary` keeps the refusal described above.

## Diagnose, update, and remove

Add `--json` to [your Doctor command](#check-readiness-for-your-task) for
structured results.

To refresh a registration you created with npx, run `npx rea-agents@latest setup`.
Review the setup plan before approving it. Use `rea update` for an npm or Bun
global installation. For other installations, follow
[the update instructions for your installation](#update-the-owning-installation).

- Run `rea uninstall` to remove REA-owned user registrations and managed skills.
- Run `rea uninstall --project DIR` to remove REA-owned registrations from
  supported project files in that directory. This keeps user registrations,
  ancestor files and skills in place.
- Run `rea uninstall --purge-data` to remove user registrations and managed
  skills and clear REA's default caches and state. This option applies to
  user scope only. REA keeps a custom `REA_KUNA_CACHE_DIR` and retains cache
  paths that are symlinks.
  This includes the compiled Ghidra bridge cache at
  `~/Library/Caches/rea/ghidra-bridge` on macOS or
  `${XDG_CACHE_HOME:-~/.cache}/rea/ghidra-bridge` on Linux.

Uninstall keeps the installed package, analysis engines, Node.js, saved
provider settings, Evidence, captures, unrelated skills and other MCP servers.
If uninstall reports a registration as `retained`, check the saved launcher.
If you already removed the package, restore it at the same path and rerun
`rea uninstall`. REA leaves registrations it cannot verify in place.

If uninstall reports malformed or unreadable client configuration, fix the
named file and retry. After a partial failure, check the outcome of each
client or file and the reported recovery backups before retrying. See the
[CLI guide](cli.md#output-and-exit-status) for exit statuses.

### Missing dependencies in an npx installation

If an `ERR_MODULE_NOT_FOUND` path includes `_npx/<key>/node_modules`, repair
that npm package-runner entry. `npm cache verify` checks downloads and cannot
restore an extracted installation.

1. Stop REA and the clients using the affected entry. In the failing shell,
   run `npm cache npx ls` and `npm cache npx info REA_CACHE_KEY`. Replace
   `REA_CACHE_KEY` with the key from the error and confirm the path and
   package version. These subcommands require npm with `cache npx` support.
2. Run `npm cache npx rm REA_CACHE_KEY`, then rerun the affected version with
   registry access using `npx --yes rea-agents@VERSION doctor --json`. In
   Windows PowerShell use `npm.cmd` and `npx.cmd` if script execution is
   blocked.
3. Once doctor can start, restart the affected client. If the cached launcher
   is stale, follow the [registration repair](#repair-a-stale-package-runner-registration).

This clears only the named entry. If a fresh installation still fails, report
the error and REA, Node.js, and npm versions. On Windows, also check security
software's protection history for a quarantined file.

### Update the owning installation

Run `rea update` from the npm or Bun global installation you want to update.
If npm uses a different prefix from the Linux curl installer, run
`npm_config_prefix="$HOME/.local" rea update` or substitute your install
prefix. Bun needs version 1.2.17 or later. Update a Nix installation
[through Nix](#nixos), then run `rea setup` again.

The updater uses the manager's configured registry and verifies the new CLI
version after installation. If progress output fails, run `rea --version`
before retrying. The package manager may have finished.

Updates leave dependency lifecycle scripts disabled. Check the
`optionalProviderReadiness` result if you use Frida. It reports whether the
binding loads under Node.js. Follow the diagnostic if it fails, or reinstall
with optional dependencies if the package is absent.

Update may return a maintenance plan for existing registrations and skills.
Run the scoped setup command it reports, review the plan, and restart the
affected agents after approving it.

## One-off CLI use

For a one-off inspection, run the CLI from a trusted working directory
outside the target project and any REA source checkout. Package runners may
select a project-local executable before REA starts; see
[Package runners and global installation](#package-runners-and-global-installation).
This does not change agent registrations:

```bash
npx rea-agents@latest inspect-artifact /absolute/path/to/archive.zip --json
```

This reads the selected artifact without configuring an MCP client. npm may
prompt to install the REA package for the command; package installation is
separate from MCP registration. See [CLI and Evidence](cli.md) for other
single-command inspections.

Use MCP when the task needs retained Evidence pages, a live provider session,
or several related tool calls. A setup-created MCP registration persists after
the client session ends; stopping the session does not remove the registration.
For opt-in Claude Code use, follow the [project/profile instructions](#limit-rea-to-one-project-or-agent-profile)
and remove the scoped entry explicitly afterward. Other clients have their
own registration and removal steps; REA does not promise automatic temporary
attachment and configuration restoration across clients.

## NixOS

With flakes enabled on x86_64 or aarch64 Linux, you can install REA
and its Node.js runtime straight from this repository. The flake follows
the default branch, which can include changes since the last npm release.
To try it without installing it in your profile, run
`nix run github:morluto/rea -- --version`.

For a personal installation, run these commands as your usual user.
If you have another copy of REA, check `command -v rea` before setup.
Use the launcher from the profile you want your agents to follow.
To switch profiles, run the new profile's `bin/rea setup` by its full path.
Running `doctor` from that profile shows the same full path in its repair
command even if your shell still finds the old profile first.
The two profiles may contain the same package today and upgrade separately
later. The `rea` and `rea-agents` names in one profile are interchangeable.

```sh
nix profile add github:morluto/rea
rea setup
```

Review the proposed changes, then restart the clients you selected.

To update that profile entry, run `nix profile upgrade rea` and then
`rea setup`. If you gave the package a different name, use the name
shown by `nix profile list`.

When you run setup from a Nix profile or the NixOS system path, REA
registers that executable directly if it can verify the packaged launcher.
If you start setup through a symlink to the profile's `bin` directory,
REA saves the command in the selected profile. Removing the directory
link later leaves the saved command usable.
Running setup from the same package in the Nix store keeps the verified
profile command. A different package can still trigger a refresh.
The client follows the active generation's CLI and Node.js together after
an upgrade or rollback, including a switch to or from a prerelease.
Restart the client to pick up a changed generation.

To undo a profile upgrade, check `nix profile history` first. The command
`nix profile rollback` restores the previous generation of the entire
profile, including other packages. Check `rea --version` and rerun
`rea setup` from that profile to refresh the bundled skill.

Setup refreshes the bundled skill and any older registrations.
If Nix already removed the previous package,
`rea setup` recognizes a saved pair of REA Node.js and CLI store paths.
Preview the refresh with `rea setup --dry-run` before applying it.

An older registration can also name a symlink you have since removed,
such as `~/.local/bin/rea`. Setup leaves it alone if it cannot verify
the launcher. If you recognize the link, restore it to the selected
profile and run that profile's setup command, for example
`~/.nix-profile/bin/rea setup`. Check that the client now names the
profile command before removing the link again.

Both `rea` and `rea-agents` use the packaged Node.js
runtime and procps, including when an agent starts with a minimal search path.
Bring your own analysis tools. The package omits the optional Frida binding.
Hopper installation and individual providers need separate host checks.

For a mise installation with an Aube shim, setup can use `dirname` and
`readlink` from `/run/current-system/sw/bin` when the usual system paths
lack those tools. Rerun setup to replace an older shim registration that
depends on missing helpers.

### Declarative NixOS installation

Add `inputs.rea.url = "github:morluto/rea";` to your system flake. Include
`rea` in its output arguments and add the following entries to the
`modules` list of your `nixosSystem`.

```nix
rea.nixosModules.default
{ programs.rea.enable = true; }
```

Rebuild the system using your usual NixOS workflow. This puts both commands
on the system path. It leaves home directories and client configuration
alone. Each user can run `rea setup` to select their agents. Set
`programs.rea.package` to use a different REA derivation. To update the
default package, run `nix flake update rea` in the system flake, rebuild
and rerun setup.

To install for one user, add the package to that user's NixOS configuration.
This example assumes your module has `pkgs` and the `rea` flake input in
scope. Replace `alice` with the account name.

```nix
users.users.alice.packages = [ rea.packages.${pkgs.stdenv.hostPlatform.system}.default ];
```

After rebuilding, run `rea setup` as that user. The saved command follows
the user's profile under `/etc/profiles/per-user` when that is the launcher
on the search path.

To test the module from a REA checkout without changing your system, run
`nix build .#nixos-test --no-link -L`. This optional check boots a NixOS
guest with 3 GiB of RAM. It runs setup twice as an ordinary user, starts
the saved MCP command with an empty tool search path, inspects an ELF file
and checks that updates stay with Nix. A second user checks the per-user
launcher. A third user runs setup through a temporary symlink, removes
it and runs `nix profile upgrade rea` against a local test flake. The
saved commands must still work after the upgrade and rollback. The
guest uses `--impure` to select prebuilt packages from its offline store.
A normal installation does not need that flag.
The guest also activates a NixOS specialisation with a different REA
package and returns to the booted system. The first user's saved MCP
command must launch the selected package after each switch.
A fourth user removes an XDG profile entry before uninstalling REA.
The guest checks that rolling back the profile lets `rea uninstall` remove
the three client registrations while preserving an unrelated server.
The first run can download the NixOS system and QEMU. Software
emulation works when KVM is unavailable.

### Home Manager

Add the same `rea` input to your flake. In the `modules` list of your
`homeManagerConfiguration`, enable REA for that user.

```nix
rea.homeModules.default
{ programs.rea.enable = true; }
```

The module adds REA to `home.packages` and leaves your client files alone.
Set `programs.rea.package` to use a different derivation. With Home Manager
inside NixOS, import `rea.homeModules.default` in the user's home module.

Before running setup, compare `command -v rea` with the launcher you
want your clients to follow.

| Home Manager installation                                  | Launcher                                                    |
| ---------------------------------------------------------- | ----------------------------------------------------------- |
| NixOS with `home-manager.useUserPackages = true`           | `/etc/profiles/per-user/$USER/bin/rea`                      |
| User profile with Nix's `use-xdg-base-directories` enabled | `${XDG_STATE_HOME:-$HOME/.local/state}/nix/profile/bin/rea` |
| Default user profile                                       | `$HOME/.nix-profile/bin/rea`                                |

If your shell finds `/run/current-system/sw/bin/rea` first, run the user
profile's launcher by its full path. For example, run
`"$HOME/.nix-profile/bin/rea" setup` for the default profile. A saved
user command stays on that path even if you later remove the user
package and the shell finds the system copy.

You can also add the package directly. Pass the input to your home
module with `extraSpecialArgs = { inherit rea; };`.

```nix
{ pkgs, rea, ... }:

{
  home.packages = [ rea.packages.${pkgs.stdenv.hostPlatform.system}.default ];
}
```

Apply the configuration, check `command -v rea` and run `rea setup` as
your user. When you use the Home Manager profile launcher, the saved MCP
command follows the profile across generations. After switching packages
or returning to an earlier generation, restart the client to pick up the
selected REA and Node runtime. Rerun setup to refresh the bundled skill.

From a REA checkout, run
`nix build --no-link -L --file nix/test-home-manager.nix vm` to test
both Home Manager setups in a NixOS guest. The guest switches the
managed user to a different REA package while a system copy is on the
search path. It then removes the user's copy. The shell finds the system
copy, but the saved MCP command still points to the missing user launcher.
Restoring the original configuration makes the saved command work again
without editing the client file.

### Build from a checkout

From the repository root, build the package and check the installed commands.

```sh
nix build . -L
nix run . -- --version
./result/bin/rea mcp doctor --json
```

To keep this checkout's version, run `nix profile add .` and then run
`rea setup` from the profile. When you run `./result/bin/rea setup`
directly, REA records the verified package and runtime in the Nix store.
Removing the build link no longer breaks that command while both store
paths exist. To follow profile upgrades, run setup from the profile
instead. If a saved command still mentions `result`, rerun setup before
removing the link.

### Remove a Nix installation

To switch profiles, run setup from the new profile. To remove REA from
your agents, run `rea uninstall` while the saved launcher still works.
This removes [REA-owned user registrations and skills](#diagnose-update-and-remove)
across clients. It leaves the Nix package installed.

If you enabled Nix's `use-xdg-base-directories` setting, the profile
launcher is under `$XDG_STATE_HOME/nix/profile/bin`. With no custom state
directory, use `~/.local/state/nix/profile/bin`. Run uninstall from the
same profile you used for setup.

For a personal installation, check the entry name with `nix profile list`
and run `nix profile remove rea` if the name is `rea`. For a declarative
installation, remove the module setting or per-user package and rebuild.

If you removed the package first, restore REA at the same profile path
before running `rea uninstall`. Without that launcher, another copy of REA
can leave client registrations behind. If you used `rea uninstall --json`,
check each client for `retained` even when the overall status is `complete`.
Rerun uninstall after restoring the launcher, then remove the package.

### Updating the Nix package

Nix uses the URLs and integrity hashes in `package-lock.json`. Commit the
lockfile with dependency changes. A REA version bump alone needs no Nix
hash update. Nix skips downloads for optional packages that exclude the
target operating system, CPU or C library. The complete lockfile stays
available to npm during the offline install. The installed check compares
the selection with the platform rules in REA's pinned npm.

Edits to `src` tests and fixtures excluded by
`tsconfig.build.json` or to CI helpers under `scripts/ci` leave the package
source unchanged. The toolchain still reads the npm integrity pin from
`scripts/ci/npm-toolchain-integrity.json`.

Run `nix flake check -L` on each supported Linux architecture
to build the package and test the installed commands. The build checks the
Cursor skill against its source, then runs REA's package checks on the
unpacked files. If an asset is missing, check both the source file list in
`nix/package.nix` and the `files` list in `package.json`.

## Limit REA to one project or agent profile

Claude Code setup normally adds REA to every project in the active profile.
The options below limit which sessions discover REA. Filesystem and network
access still follow the account's permissions.

If you already ran setup for the default profile and want to remove that
copy, back up `~/.claude.json` and the REA skill. With `CLAUDE_CONFIG_DIR`
unset, run `claude mcp remove --scope user rea` and remove the REA-managed
`~/.claude/skills/reverse-engineer-anything` directory. Keep unrelated
registrations and skills.

**A separate Claude Code profile.** Open a fresh terminal for this profile.
On Linux or macOS, run:

```bash
export CLAUDE_CONFIG_DIR="$HOME/.claude-rea"
npx rea-agents setup --client claude_code
claude
```

In PowerShell, use `$env:CLAUDE_CONFIG_DIR = Join-Path $HOME ".claude-rea"`
in place of the `export` line. Keep that variable set for profile checks,
updates, and removal. Close the terminal to return to your normal environment.
Setup writes the registration to `$CLAUDE_CONFIG_DIR/.claude.json` and the
skill to its `skills` directory. A new profile may need
[Claude Code authentication](https://code.claude.com/docs/en/authentication#log-in-with-multiple-accounts).

Run `claude mcp list` in that terminal to verify the registration, or run
`npx rea-agents doctor --client claude_code --skill --json` to check the skill
too. To update the profile, run `npx rea-agents@latest setup --client claude_code` there, review the
plan, and restart Claude Code. To remove it, back up the profile's REA skill,
run `claude mcp remove --scope user rea`, and remove
`$CLAUDE_CONFIG_DIR/skills/reverse-engineer-anything`.

**One project.** Install REA without selecting Claude Code in setup. With
`CLAUDE_CONFIG_DIR` unset, run this from the project directory. Substitute the
absolute runtime and script paths from your installation or a setup dry run.

```bash
claude mcp add --scope local rea -- "/absolute/path/to/node" "/absolute/path/to/rea/scripts/rea.mjs" mcp
```

On Windows use absolute Windows paths and quote paths with spaces. Claude Code
stores `local` entries for that directory in `~/.claude.json`. Its `project`
scope writes a shareable `.mcp.json` into the repository. The local
registration does not install the bundled skill.

Run `claude mcp list` from the project to check the registration. REA's
`doctor`, `update`, and `uninstall` manage user-level Claude Code entries.
To remove a local entry, run `claude mcp remove --scope local rea` from that
project with the profile variable unset. To update it, back up the entry and
its overrides, remove it, then add it with the new absolute paths. Restore
its environment using `mcp add --env NAME=value` and retain other metadata
before restarting the project session.

## Released package and main

`@latest` selects the published npm release. The repository documents current
main, so new features may need a [source build](#run-rea-from-a-checkout).
Registrations continue to launch the installation that ran setup. Use the
connected server's tool list and schemas to see what it supports.

For a Windows x64 package with its own Node.js runtime, see
[Windows portable preparation](portable-windows.md). The destination needs
any analysis engines your task uses.

### Run REA from a checkout

Build the checkout with the Node.js version in `.nvmrc`.

```bash
git clone https://github.com/morluto/rea.git
cd rea
npm ci --include=dev
npm run build:cached
```

Use `npm run build:direct` on hosts such as FreeBSD without a Turborepo binary.
[Windows source checkouts](https://github.com/morluto/rea/blob/main/CONTRIBUTING.md#windows-source-checkouts)
need an extra step for the native addon.

Run `npm link` to put the checkout's `rea` on `PATH`, or run
`node /absolute/path/to/rea/scripts/rea.mjs` with your command. Run setup
through that same entrypoint to register the checkout. Run package-runner
commands outside it to avoid npm selecting the local package.

After pulling changes, repeat dependency installation and the build. If the
skill changed, rerun setup for the affected skill copies before restarting
the agents. For desktop builds, also repack the
[build computer's runtime archive](../desktop-build-computer.md#requirements).

## Skill-only installation

```bash
npx skills add morluto/rea --skill reverse-engineer-anything
```

This installs the agent instructions and references. Follow the skill's
[connection guide](https://github.com/morluto/rea/blob/main/.agents/skills/reverse-engineer-anything/SKILL.md#connect-only-when-needed)
when a task needs MCP. If you run REA setup, use `--skill=false` to keep the
separately installed copy under its own manager.

Check [task readiness](#check-readiness-for-your-task) if a tool is missing,
or run a [one-off CLI command](#one-off-cli-use) while MCP is unavailable.

## Supported agents

Setup can configure these clients for REA's local MCP server. Grok Bot uses a manual
hosted connector; see [its configuration](client-configuration.md#other-client-settings).

| Client                    | `--client` value        |
| ------------------------- | ----------------------- |
| Claude Code               | `claude_code`           |
| Claude Desktop            | `claude_desktop`        |
| Codex                     | `codex`                 |
| Cursor                    | `cursor`                |
| CodeBuddy                 | `codebuddy`             |
| Cline CLI                 | `cline`                 |
| Gemini CLI                | `gemini_cli`            |
| Windsurf                  | `windsurf`              |
| Devin                     | `devin`                 |
| OpenCode                  | `opencode`              |
| Antigravity               | `antigravity`           |
| GitHub Copilot            | `copilot_cli`           |
| Command Code              | `commandcode`           |
| Qwen Code                 | `qwen_code`             |
| Kimi Code                 | `kimi`                  |
| VS Code (Local harness)   | `vscode`                |
| Grok Build                | `grok_build`            |
| OMP                       | `omp`                   |
| Pi                        | `pi`                    |
| Hermes                    | `hermes`                |
| Qoder                     | `qoder`                 |
| Factory Droid             | `droid`                 |
| Trae                      | `trae`                  |
| WorkBuddy                 | `workbuddy`             |
| LM Studio                 | `lm_studio`             |
| ZCode                     | `zcode`                 |
| DeepSeek Harness          | `dsh`                   |
| FreeBuff                  | `freebuff`              |
| Cline VS Code extension   | `cline_vscode`          |
| Cline in VS Code Insiders | `cline_vscode_insiders` |
| Cline in VSCodium         | `cline_vscodium`        |
| Cline in Cursor           | `cline_cursor`          |
| Cline in Windsurf         | `cline_windsurf`        |
| Kiro                      | `kiro`                  |
| Mastra Code               | `mastracode`            |
| Muse Code                 | `muse`                  |
| Zed                       | `zed`                   |
| Amp                       | `amp`                   |
| MCPorter                  | `mcporter`              |
| fx                        | `fx`                    |
| Junie                     | `junie`                 |
| Goose                     | `goose`                 |
| Kilo Code                 | `kilo`                  |
| Mistral Vibe CLI          | `vibe`                  |

Some clients require a minimum release.
`droid`, `dsh`, `kimi`, `qoder`, `trae`, `workbuddy` and `zcode` require
`rea-agents@6.5.0` or later. `freebuff` requires 6.8.0 or later; older releases
reject `rea setup --client freebuff` as an unsupported client. `lm_studio`
requires a release after 6.8.0. `cline_vscode`, `cline_vscode_insiders`,
`cline_vscodium`, `cline_cursor`, `cline_windsurf`, `kiro`, `mastracode`, `zed`,
`amp`, `mcporter`, `fx`, `junie`, `goose` and `kilo` require a release after
6.9.0. `vibe` requires a release after 7.0.0. Setup never selects
`mcporter` from detection, because MCPorter already imports the registrations
setup writes for other clients; select it with `--client mcporter`.

See [client configuration and troubleshooting](client-configuration.md) for
configuration paths, profiles, trust policies, and schema-limit workarounds.

### Mistral Vibe CLI

`rea setup --client vibe` manages a named `[[mcp_servers]]` stdio entry in
`~/.vibe/config.toml` (or `$VIBE_HOME/config.toml`). To register REA manually
when `rea` is on `PATH`:

```bash
vibe mcp add rea --transport stdio --command rea --arg mcp
```

Setup writes user-level configuration only (not project `.vibe/config.toml` or
remote admin configuration). When `enable_mcp = false` is set in `config.toml`
(or `VIBE_ENABLE_MCP` disables MCP), Vibe blocks MCP tools and native
registration commands; setup refuses to report a usable registration and
`rea doctor` explains why it is unavailable. See
[Mistral Vibe CLI configuration](client-configuration.md#mistral-vibe-cli) for
details and limits.

### DeepSeek Harness

See [the Cordis patch and launcher setup](client-configuration.md#deepseek-harness).

### llama.cpp

llama-server can launch REA through its native stdio MCP configuration. This is
a manual connection, not an automatic setup client ID. See the
[local model setup](client-configuration.md#llamacpp).

### Other client settings

See [OpenCode, Grok Build, and Grok Bot settings](client-configuration.md#other-client-settings).

## Hopper

Hopper is separate commercial software with its own license. Its free demo has
vendor-defined limits, and a paid license is optional. REA reuses any detected
installation and preserves Hopper during uninstall.

The automated Hopper installer supports macOS 12+, subject to the minimum
macOS version of the current Hopper release, and x86_64 hosts running
Ubuntu 24.04+, Fedora 41+, Nobara 44+, Arch Linux, CachyOS, or Omarchy. The
official Linux packages are x86_64-only, so setup does not offer Hopper on other
Linux architectures. Configure [Ghidra](#ghidra) there instead. REA recognizes
NixOS and Linux distributions with an apt, dnf, or pacman package family.
On NixOS, `rea doctor` checks providers separately and setup skips automatic
Hopper installation. `HOPPER_LAUNCHER_PATH` selects an existing launcher.
On NixOS, verification still needs a matching retained signed Hopper package.
Ghidra and IDA have their own provider-specific host requirements. Windows Ghidra uses
the [experimental P0 boundary](../providers/windows-ghidra-p0.md).

Bazzite uses RPM packages, but REA does not install Hopper automatically on it.
Setup skips the Hopper offer because Bazzite is outside the supported host list,
regardless of whether Xvfb is installed. Bazzite documents
[containers for installing Linux packages](https://docs.bazzite.gg/Installing_and_Managing_Software/Containers/).
If using a container, check its distribution and architecture against the list
above. Install REA and Hopper in that container, give it access to the files you
want to analyze, and configure your agent to launch REA there. Verify installation
and analysis before relying on that workflow.

`rea doctor` checks health; it does not offer to install Hopper. Run `rea setup`
for installation. Setup cannot prompt when its output is redirected or during a
container image build. To approve Hopper installation without prompts, run
`rea setup --yes --install-hopper`.

If a Hopper request fails on macOS or Linux, the setup result's `download`
field names the request (`release_feed`, `package` or `public_key`), its `url`,
and the observed outcome `kind`: `http_status` with `httpStatus`, `timeout`,
`network`, `response_too_large`, or `url_refused`. The remediation names the
same URL and outcome. HTTP 404 or 410 means the file is missing, so an
immediate retry is unlikely to help; 5xx, 408 and 429 indicate a temporary
service failure. The status does not establish the underlying cause or guarantee
that retrying will succeed. Doctor and Linux launches report the same request
and status when publisher verification cannot download the current package.

Hopper metadata and package downloads require HTTPS throughout the redirect
chain; a redirect to HTTP or to a URL carrying credentials is refused before
that destination is requested, and those credentials are not reported.
A package download fails when no bytes arrive for 30 seconds or when it has not
finished within 15 minutes, so a slow connection that keeps delivering bytes can
complete. Release metadata and the publisher key keep a 10-second limit. A
`timeout` failure reports the `limit` it reached (`stalled` or `deadline`), its
`timeoutMs` and the `receivedBytes` before it stopped.

On macOS, approved setup downloads the official DMG, checks its published size
and digest, validates the application bundle, and atomically installs it to
`~/Applications/Hopper Disassembler.app`. REA then opens Hopper so the
operator can choose its demo mode or activate an existing license. Homebrew and
administrator access are not used.

Each Hopper release declares its own minimum macOS version, so the setup plan
cannot confirm support before approval. Setup compares this Mac's version with
the release metadata's `deployment_target` before downloading the DMG, and with
the signed application's `LSMinimumSystemVersion` before copying it. If this Mac
is older, setup fails with `incompatible_host_version`, names both versions, and
installs nothing. Update macOS, or install a Hopper release that supports this
macOS version yourself and set `HOPPER_LAUNCHER_PATH`. An existing Hopper
installation is not checked against the current release's minimum.

The Hopper launcher action used by REA creates a document from an executable;
its supported command-line interface does not attach to an already-open
document. While another live REA session owns the same target and loader
profile, a second session reports the owning run ID instead of opening a
duplicate document. On macOS, normal MCP server shutdown leaves the Hopper
document open and releases this guard if cleanup is confirmed. A document backed
by a REA-prepared image closes with that image. Explicitly closing or switching
the target also closes its bound document. If a document remains open after
shutdown, a later REA session can open another document for the same target.
The supported launcher exposes no action to attach to, focus, or reuse the
existing document.

REA currently declines saved Hopper database (`.hop`) targets on macOS because
the native `open database` launch route does not run REA's bridge script. To
analyze that program with REA, select its original executable as the target and
open it through Hopper; this starts the supported bridge route. This does not
recover database-only annotations or analysis changes. Saved-database analysis
on Linux continues to use its supported demo-launch route.

Hopper lease directories must be readable and owned by the current user.
REA validates and secures an opened directory before reserving a lease. If
opening that directory fails with a permission error, the diagnostic identifies
the path and recovery steps while leaving its permissions unchanged. Check
ownership and parent-directory access, then restore owner-only read, write, and
search permissions (`0700`) on a directory you own before retrying.

On supported Linux distributions, approved setup verifies Hopper's official
`.deb`, `.rpm`, or Arch package before invoking the native package manager.
On apt systems, Hopper's runtime dependencies are installed with
`--no-upgrade` in their own transaction, so setup does not name an
already-installed dependency as an upgrade target. apt can still upgrade a
package that the Hopper package or the Python library repair requires at a
newer version. Arch's `pacman -S --needed` still updates an outdated
dependency.
The official release feed selects the current public demo without a version
pin. REA verifies the package's detached PGP signature against Hopper's stable
primary fingerprint `7C2D73BAFAF5B9A710A69DA1A26DF815099B1BCD`, then checks
that the signed package and installed launcher agree with `main_exe_hash`.
Rotating signing subkeys remain bound to that primary identity.
The feed row itself is not PGP-signed; doctor labels its display version as
`reported_release_version`, separately from the authenticated launcher identity.

Even a correctly signed package can contain a launcher whose hash disagrees with
the feed. REA stops before installing that package. When reporting this error,
include the release version, package format and both hashes from the diagnostic.
Each format needs its own check: a matching Ubuntu DEB does not establish that
the Fedora RPM matches.

The approval plan includes the caller-selected cache location. Approved setup
retains the signed archive, public key and release metadata under
`${XDG_CACHE_HOME:-$HOME/.cache}/rea/hopper-releases/<launcher-sha256>`.
An empty `XDG_CACHE_HOME` uses `$HOME/.cache`. Approved setup can repair a
damaged caller-owned entry after authenticating a fresh package; the previous
entry is preserved beside it as `<launcher-sha256>.backup-<id>`. Ordinary doctor
and launches reject damaged evidence and never repair it implicitly.
Approved publications of the same canonical cache entry share a process-backed
lease. Concurrent setup waits without moving another writer's evidence; a
failed replacement restores the previous directory when possible and reports
any retained backup path. Unavailable reads or native inspection tools do not
authorize replacing existing evidence.
Doctor and launches authenticate this evidence for offline use; an editable
digest receipt alone cannot authorize a launcher. Verification reuses at most
eight immutable package proofs per process, keyed by the complete package,
key, signature, package format and expected launcher digest. Cached file reads
still check identity and content. Without retained evidence, inspecting an
existing install requires the matching current official package and network
access. Successful live inspection can be reused within that process after
rehashing the launcher; it does not write a persistent cache or claim that a
previously observed release is still the latest. Older uncached builds require
an approved update while the feed exposes only its current release.

REA runs the supported demo build on a private Xvfb display and selects Hopper's
offered demo mode for each analysis session; it does not require the user's
desktop display. Unattended package-manager access requires
`--yes --install-hopper`. If the host exposes `/tmp/.X11-unix` as an immutable
mount, REA first verifies the conflict and then uses an unprivileged user and
mount namespace with a private mode-1777 tmpfs over that directory only. The
host mount and the rest of `/tmp` remain unchanged; this fallback never invokes
`sudo`. `rea doctor --provider hopper --json` reports the selected
strategy and both host and effective mount facts.

You do not need to start a separate `Xvfb :99` server. REA starts and manages its
own display. After installation, run `rea doctor --provider hopper --json` and
check `hopper-demo-runtime` for display and Python problems. Setup also runs these
health checks: installing the package is only one step toward a working provider.

If an image build ends with `exit status 1`, read the setup output immediately
before that summary to find the failing step. On minimal Ubuntu images, run
`apt-get update` before setup if an earlier layer deleted the package indexes.
REA's package installation commands do not refresh those indexes.

Hopper also embeds Python; the Python executable and standard library alone
are insufficient on Ubuntu. Approved setup checks the system interpreter
at `/usr/bin/python3` and, when necessary, installs its matching
`libpython3.X` package, then verifies that its shared library can load.
APT resolves the concrete package (for example, `libpython3.12t64` on Ubuntu
24.04). Doctor includes these fresh observations in the `embedded_python`
details of its `hopper-demo-runtime` check, alongside the private-display
diagnostic. Failed inspections remain unknown rather than proving a library
absent. Run `rea setup --yes --install-hopper` to repair a supported install.
This prerequisite check does not launch the bridge or validate a custom Python
interpreter configured inside Hopper; that interpreter needs its own matching
shared runtime. Custom installation prefixes or shared-library ABIs require
manual dependency repair.

When the package-manager step fails, setup reports the failing command and its
captured output, so a package conflict is distinguishable from an authorization
failure. Hopper is optional, so setup still applies the approved client
registrations and skill, then reports `needs_human` with the Hopper failure. On
Arch Linux and CachyOS, the unversioned compatibility package `zlib-ng-compat`
may conflict with Hopper's versioned `zlib` dependency. Resolve the package
conflict yourself, install Hopper's official package manually, or use another
provider such as Ghidra; rerun `rea setup` after installing Hopper.

If setup cannot finish releasing its resources, a normally returned structured
result reports `needs_human` and includes `cleanup.reason` with the identified
paths in `cleanup.resources`. A thrown typed failure reports the same retained
paths in `details.resources`, preserving the primary failure separately. Reasons
that do not identify a resource remain explicit without guessing paths from text.
For in-process callers retaining REA's setup host, a successful retry of its close
updates the original failure's cleanup state and removes released resource labels.
Custom `SetupHost` implementations must bind returned or thrown cleanup errors
to their resource owners to provide the same live recovery. An ownerless error
remains an unconfirmed snapshot: `runSetup` does not observe later direct calls
to the caller's port or replace that port's methods.

The supported Linux demo forwards additional launches into its existing
application, even across private displays. REA therefore reserves one Linux
Hopper application per user across cooperating REA processes. A competing
CLI or MCP session receives the owning session ID before Hopper is launched,
for both the same target and a different target. Switch targets through that
MCP session, or close it before starting another session. Closing the owner
releases the reservation and stops REA's owned demo application and private
display; the headless Linux demo does not retain documents after MCP shutdown.
Its helper watches a private lifetime pipe, so an owner crash or SIGKILL also
stops those children, without relying on a reusable PID or a process-name scan.
A later session recovers the dead owner's stale lease after child cleanup;
private runtime files can remain when REA itself was killed. This does not attach to
or claim ownership of manually opened Hopper applications. An application left
running by an older REA version must still be closed before starting a new session.

Stale lease recovery is serialized. If an interrupted recovery leaves its
reservation directory, the diagnostic identifies that exact path. Stop REA
sessions before removing that recovery directory and retrying.

### Launcher paths and troubleshooting

Hopper setup distinguishes a confirmed occupied destination from a failed
destination inspection. It also reports local archive staging and installed
launcher inspection failures separately from download failure or launcher
absence. Follow the reported operation, path, and available filesystem code; an
unresolved inspection does not establish that a destination exists or a launcher
is missing.

On macOS, REA checks executable Hopper launchers in this order: the canonical
system application, the canonical application installed by `rea setup` under
`~/Applications`, then other `Hopper*.app` bundles in `/Applications` and
`~/Applications`. The Homebrew cask location is an optional `rea doctor`
diagnostic; to use a Homebrew-installed launcher for CLI/MCP startup, set
`HOPPER_LAUNCHER_PATH` to the path reported by doctor. REA does not run Homebrew
while loading runtime configuration.
Automatic discovery accepts executable regular files, including file symlinks,
and skips directories.
On Linux, it prefers executable `/opt/hopper/bin/Hopper`, then executable
`~/.local/share/rea/hopper/bin/Hopper`, followed by `/opt/hopper-v4/bin/hopper`
and `/usr/bin/hopper`; if none exists, `/opt/hopper/bin/Hopper` remains the
diagnostic fallback. `rea doctor` checks only the current platform's candidates, in the
same order; other platforms have no automatic candidates.
`HOPPER_LAUNCHER_PATH` overrides those choices:

```bash
export HOPPER_LAUNCHER_PATH=/absolute/path/to/Hopper
rea doctor --provider hopper --json
```

Hopper startup allows 120,000 ms for launch, initial analysis, and authenticated
bridge readiness. For large targets, set `REA_HOPPER_STARTUP_TIMEOUT_MS` to a
decimal integer from 1 to 2,147,483,647 milliseconds in the environment that
starts REA. CLI and MCP use the same setting; invalid values fail configuration
validation. In MCP, `update_analysis_settings` can set
`hopper.startup_timeout_ms` for the next startup attempt without restarting REA;
accepted work keeps its budget and retained cleanup must still complete. An
MCP client's own request timeout must also allow enough time.
`open_binary` validates and selects a target without waiting for native provider
readiness. During Hopper startup, `binary_session.provider_operation_health`
reports `busy` at stage `launch`; `analysis_activity` describes bridge requests
and can remain idle until the socket is ready. Cleanup work reports `busy` at
stage `connection`.

If macOS denies Apple Events, REA reports
`details.launch_rejection.boundary: "apple_events_authorization"` with
`reason: "not_authorized"`,
`responsibility: "client_or_disclaimed_runtime"`,
`settings_pane: "privacy_security_automation"`, and
`entitlement_id: "com.apple.security.automation.apple-events"`,
category `unavailable`, and `retryable: false`. The helper does not identify
the responsible process, so `responsibility` covers both an authorizable client
and a client that disclaims TCC responsibility.
Allow the application that macOS identifies as responsible for REA under
**System Settings → Privacy & Security → Automation**. Some MCP clients, including
Claude Desktop, disclaim responsibility, so macOS attributes the request to the
REA runtime, such as `node`; changing the client's Automation setting cannot
authorize that runtime. In this case start REA from a client macOS can authorize,
such as Claude Code or Terminal. A hardened-runtime application requires the
`com.apple.security.automation.apple-events` entitlement before macOS will
prompt; if the responsible client lacks it, ask its developer to add the
entitlement. Retrying from the same unauthorized client will not succeed until
authorization changes. REA releases
the target reservation when the native helper reports its complete authorization
rejection after literal argument admission. Before application handoff, REA refuses
double quotes, backslashes, or line breaks in the final launcher path or arguments,
with `details.launch_rejection.boundary: "argument_encoding"` and the affected source/index.
Select literal-safe launcher/runtime paths and loader arguments, or another
compatible provider. REA preserves original file names and evidence: a quoted
executable name can still work when its prepared image path is literal-safe;
database paths must themselves be representable. Other failed handoffs
retain ownership until document closure is confirmed. If a timed-out bridge
becomes ready later, `close_binary` connects to that run, authenticates its
identity, and requests document shutdown. Once its listener is ready, the bridge
allows 30 seconds for the first connection and capability validation. After a
connection drops, it allows the same grace period for an authenticated cleanup
reconnect, then releases Hopper's Python execution thread. Initial analysis is
outside this listener grace period, and authenticated native work is not bounded
by it. Expiry does not establish document closure, so REA
retains unconfirmed ownership. Retry close while the bridge remains available.

If a Linux launcher exists but cannot start, inspect its shared libraries:

```bash
ldd /absolute/path/to/Hopper | grep 'not found'
```

Install the missing packages and rerun the scoped check. Linux demo sessions
need Xvfb, Python 3, X11 and XTEST; approved setup installs those dependencies
on supported distributions. Add the curl installer's reported executable
directory, commonly `~/.local/bin`, to your shell `PATH` if needed.

REA starts Hopper when needed. On macOS, complete its demo or license prompt in
the same user session before the first CLI/MCP operation or unattended job. Open
Hopper manually if needed; its launcher can also bring the dialog forward.
If startup reports `Cannot launch Hopper! Connection is invalid.` or waits for
bridge readiness, check Hopper for a pending demo, license, or loader dialog.
Complete the dialog and retry. If REA reports `cleanup_incomplete`, follow the
retained-resource guidance below before reopening the target.

On macOS, Hopper embeds no Python. It runs REA's bridge bootstrap with the
library named by its `PythonPath` user default, or with a framework it finds
itself. Without one, Hopper logs `Cannot execute Python script` or shows `Python
is Unavailable`, and REA reports a startup timeout. `rea doctor` reports a
`hopper-python` check on macOS:

- `config_drift`, failing: `PythonPath` names a missing path, or a file that is
  not a complete Mach-O image for this host: its header, load commands or the
  slice for this host are missing or truncated. A freshly launched Hopper 6.6.2
  loaded no Python from such values and did not fall back to another framework;
- `unknown`, failing: `PythonPath` or the file it names cannot be read, the
  launcher is not inside an application bundle, the selected client's
  registration leaves `HOME` or `DEVELOPER_DIR` unresolved, or no compatible
  framework exists under `/Library/Frameworks/Python.framework`,
  `/usr/local/Frameworks/Python.framework` or the active developer directory's
  `Library/Frameworks/Python3.framework`. Doctor starts Hopper through
  LaunchServices, so the slice it needs follows Hopper's own executable: an
  x86_64-only Hopper needs x86_64, and a universal Hopper on Apple silicon runs
  natively unless it is set to open using Rosetta. That choice is not observed,
  so there an x86_64-only image is `unknown`. An x64 REA reads
  `hw.optional.arm64` to tell an Intel Mac from Rosetta; when it cannot, an
  image with only an arm64 slice is `unknown`. An image whose load commands
  exceed the shared 16 MiB Mach-O bound is also `unknown`;
- `unknown`, not failing: `PythonPath` names a compatible image, or it is unset
  and compatible candidates exist. Mach-O structure does not establish that
  Hopper loads Python: it refused a compatible library that is not Python.

Launcher aliases are resolved before the bundle is identified. Hopper's full
search order is not observed, so the interpreter it will load stays `unknown`.
To choose one, quit Hopper and run
`defaults write <Hopper bundle identifier> PythonPath <path to the Python library>`,
then rerun `rea doctor --provider hopper`. See
[#7954](https://github.com/morluto/rea/issues/7954).

On macOS, Hopper can show an `Executing Python Script...` overlay while the REA
bridge serves an active MCP connection. Long-lived MCP clients can keep that
connection open across agent turns, so the overlay may remain visible after the
analysis calls finish; by itself, it does not establish a stalled startup. REA
does not automatically idle-close a still-connected target. When the
investigation is finished, export an Evidence bundle first if you need to keep
the session ledger, then call `close_binary`; set `snapshot_path` to save a
provider-neutral analysis snapshot as part of closing. A successful close
shuts down the REA bridge and clears its overlay; REA does not control the
macOS Hopper application lifetime.
The Hopper GUI Cancel button's behavior for this bridge has not been verified;
`close_binary` is the supported cleanup path.

Hopper serializes analysis requests. Cancelling a wait can leave provider work
running, which the session reports. Successful decompilation is cached until
a relevant rename or comment changes it.

Analysis and annotation calls stay bound to the active target's native Hopper
document, even when GUI focus changes or other documents have the same display
name. Use `open_binary` to change targets. Byte reads stop at a segment boundary
and return the readable prefix with `complete: false`. File-offset mapping checks
the reverse lookup and original executable bounds; synthetic external-symbol
memory has no original file offset. For FAT Mach-O, offsets refer to the original
container file. Results retain Hopper's image-relative offset, the observed slice
base, and the source executable path.
Loader selection reads the Mach-O container header, including FAT files with a
single architecture. For FAT32 and FAT64 containers, REA validates the
architecture table and selected Mach-O header, prepares a private thin image,
and loads it with Hopper's native Mach-O loader instead of Hopper's implicit
FAT slice choice. Hopper reads the slice that `open_binary` admitted for the
session, the same slice other tools and the session's Evidence name; it does not
rank slices again. For arm64 targets, admission prefers subtype bases 0 (plain
arm64), then 2 (arm64e), then 1 (arm64v8), ignoring capability bits for ranking
while retaining the raw subtype for slice identity. These slices'
function-entry encodings decode under `--aarch64`, ahead of Apple's arm64e.x1
variant (base subtype 12), which is selected only when no preferred subtype is
present. REA checks the entire source's SHA-256 while copying the slice; source
identity and reported offsets still refer to the original container. When
admission cannot choose one slice, open an explicitly extracted thin image; REA
does not guess.
Set `HOPPER_LOADER_ARGS_JSON` in REA's launch environment to a JSON array of
strings to override the derived Hopper loader arguments, for example
`["-l","Mach-O"]`. Empty string elements are preserved; NUL bytes are not
accepted. An omitted setting or empty array uses the derived arguments. `rea
setup` forwards an explicitly selected setting to supported registrations;
restart the MCP server to apply a change. These arguments are Hopper-specific.
FAT64 is distinct from the CPU architecture: FAT32 containers can contain 64-bit
executable images. This preparation avoids the Raw Binary loader dialog observed
with native FAT64 loading on Hopper 6.1.0-demo.
The prepared image and its owned document close together, including on MCP exit;
if document closure is unconfirmed, REA retains the backing image and reports
`cleanup_incomplete` with its path. Ordinary documents retain their existing
MCP-exit behavior.
Startup deadlines report missing bridge readiness and preserve the launcher
outcome; a successful helper exit does not prove that a loader dialog completed.
If an owned provider process exits, request failures preserve its observed exit
code or signal and bounded output in `details.launcher`. An exit can precede
output-stream closure; `output_closed: false` keeps that uncertainty explicit.
Later requests retain the known exit instead of reducing it to socket loss.
An external GUI's helper exit does not establish that the GUI itself exited.
For cursor navigation, string decoding, symbol-name limits, and regex matching,
see [Hopper analysis behavior](../guides/native/native-investigation.md#hopper-analysis-behavior).

Explicitly closing or switching a target closes its bound Hopper document.
Normal MCP server shutdown keeps the macOS document open unless it uses a
REA-prepared image. In both cases REA shuts down the bridge and removes the
temporary socket directory. The macOS Hopper application and unrelated
documents remain open. The owned Linux demo application stops. A
`cleanup_incomplete` result identifies resources whose cleanup could not be
verified.
REA retains unresolved cleanup ownership and any confirmed shutdown phases.
After addressing the reported failure, retry `close_binary` on the same
connection. Unconfirmed document or process cleanup retains the target/application
lease and prevents another client from launching against that owned resource.
Once document and process closure are confirmed, the lease can be released even
if temporary-file cleanup fails. Another client can then launch, but the owning
client must finish its retained cleanup before starting again.
An unconfirmed external document can be retried while its authenticated bridge
remains available. The same authentication and process-identity capture apply
when the first successful handshake occurs during cleanup after a startup
timeout. REA can confirm closure if that exact authenticated process exits,
including while a shutdown request is in flight. A helper exit alone is
insufficient, and an application that never authenticated has no verified
process identity. If no matching bridge becomes available, inspect and close
the reported document in Hopper before ending the owning REA connection.
`close_binary` preserves Evidence and complete Unknown history in memory on the
same connection. Export the bundle before ending the REA process to resume later;
`reset_investigation(save_path)` checkpoints and explicitly clears those records.
`binary_session.cleanup_pending` remains true while provider cleanup is retained,
and provider health remains visible even with `open: false`; that flag alone
does not establish successful cleanup.

### Hopper in CI

REA's unattended Linux path is validated against Hopper's offered demo mode.
A paid license is not required for that path, and REA does not read, install, or
automate license credentials. Licensed Hopper installations remain supported,
but license activation is an operator-owned prerequisite rather than part of
REA setup.

macOS requires Hopper's first-run UI to be completed in the same user session
that will run REA: choose the demo mode or activate an existing license before
starting an unattended job. Ephemeral macOS runners therefore need a
pre-provisioned user session or a deliberate interactive bootstrap step.

When Hopper cannot start in CI, run
`rea doctor --provider hopper --json` in the failing runner.
Structured failures distinguish private-display dependencies, an unsupported
demo dialog or build, process-ownership conflicts, and an early lifecycle exit.
Once launcher authentication succeeds, an absent first-run dialog is reported as
`demo_dialog_absent` rather than a build or publisher rejection. The watcher
waits 10 seconds by default. Set `REA_HOPPER_DEMO_DIALOG_TIMEOUT_MS` in the
environment that starts REA to a positive decimal integer of milliseconds from
1 to 2147483647 when a slower host needs a longer window. An invalid value is
`invalid_dialog_timeout`: the error names that setting, shows the rejected
value and its source, lists the allowed range, and asks you to correct the
setting and restart REA.
If a private-display probe times out or is cancelled and its process cleanup
fails, REA retains that exact probe owner and reports `cleanup_incomplete`.
Session close retries the probe before releasing its cleanup marker; doctor
uses its own retained resource scope for the same retry. A probe timeout whose
process has already been released remains an ordinary startup diagnostic.
Apply the reported remediation rather than exposing the runner's desktop,
copying license secrets into logs, or killing unrelated Hopper processes.

## Ghidra

Use your own Ghidra installation on Linux or macOS (x64 or arm64), or see
[experimental Windows x64 support](../providers/windows-ghidra-p0.md).
REA requires Ghidra 12.x starting at 12.2, a 64-bit full JDK in the range
declared by that Ghidra release, and a native decompiler for the host. The
bridge was verified with Ghidra 12.2 and JDK 25. Match the JDK to the host OS
and CPU, including on Apple silicon. Linux also needs
[a compatible `ps`](#linux-owned-process-prerequisite).

On Linux or macOS, extract Ghidra and install the JDK, then run:

```bash
export GHIDRA_INSTALL_DIR=/absolute/path/to/ghidra_12.2_PUBLIC
export JAVA_HOME=/absolute/path/to/jdk-25 # optional if java/javac are on PATH
rea doctor --provider ghidra --json
rea setup
```

On Windows, set the paths in PowerShell:

```powershell
$env:GHIDRA_INSTALL_DIR = "C:\tools\ghidra_12.2_PUBLIC"
$env:JAVA_HOME = "C:\Program Files\Java\jdk-25"
rea doctor --provider ghidra --json
rea setup
```

Review the setup plan and restart the agents it changes. Setup can save the
verified Ghidra and JDK paths in the registration. It leaves installation and
updates of both tools to you.

If doctor reports a problem, check the named prerequisite.

- **Ghidra path.** Select the extracted root containing
  `Ghidra/application.properties` and `support/analyzeHeadless` (or
  `analyzeHeadless.bat`). Restore damaged properties from the selected release.
  An explicit `GHIDRA_INSTALL_DIR` takes precedence even if it fails validation.
  With the setting unset, REA can find a Ghidra tree from `ghidra` or
  `ghidraRun` on `PATH` without running the launcher.
- **Java.** Set `JAVA_HOME` to a matching full JDK that includes `javac`. On
  macOS, the Homebrew formula's `libexec/openjdk.jdk/Contents/Home` is one
  possible home. Doctor can list other installed JDKs in
  `details.compatible_jdks` after an admission failure. If the Java probe
  times out, retry when the host is less busy.
- **Native decompiler.** Check `Ghidra/Features/Decompiler/os/<platform>/` or
  `build/os/<platform>/`. Linux arm64 uses `linux_arm_64` and requires the
  release's [native component build](https://github.com/NationalSecurityAgency/ghidra/blob/Ghidra_12.2_build/GhidraDocs/GettingStarted.md#building-native-components).
  See [missing macOS native decompiler](#missing-macos-native-decompiler)
  for macOS recovery.

Select the engine with `--provider ghidra` on the CLI or
`provider_id: "ghidra"` in MCP. A session owns one Program in a temporary
project. Native analysis reads the executable without running it. Linux and
macOS can edit names and comments in the analysis database. Windows P0
remains read-only. See [Ghidra provider semantics](../providers/ghidra-provider.md)
for operation coverage, session limitations, and Evidence.

Ghidra 12.2.0 can miss jump-table flow for some x86-64 Clang `-O0` switches
with nonzero-based case labels ([Ghidra #9996](https://github.com/NationalSecurityAgency/ghidra/issues/9996)).
The provider reports a separate limitation for AArch64 byte-offset switches
bounded by masking alone
([Ghidra #10154](https://github.com/NationalSecurityAgency/ghidra/issues/10154)).
Check the session's limitations and disassembly before relying on that
decompilation.

The first Ghidra-backed query starts import and analysis. It has a 330-second
startup allowance by default. For a slow CLI import, allow more time:

```sh
REA_GHIDRA_STARTUP_TIMEOUT_MS=1800000 rea analyze /absolute/path/to/app.exe --provider ghidra --json
```

For MCP, use `ghidra.startup_timeout_ms` in `update_analysis_settings` and
allow enough time in the client's tool-call deadline. Resolve retained cleanup
before retrying. See
[first-query deadlines and recovery](../reference/mcp-contracts.md#ghidra-first-query-deadlines-and-recovery)
for restart and close/reopen behavior.

To limit a single decompile, use `REA_GHIDRA_DECOMPILE_TIMEOUT_SECONDS`.
Under MCP, use `ghidra.decompile_timeout_seconds` for newly accepted calls.
A bulk operation can attempt several functions in sequence. Split it into
smaller batches or allow enough time for all attempts. See
[analysis settings and recovery](../reference/limits-and-recovery.md#runtime-settings-through-mcp).

An active MCP session reuses its Program across queries. For repeated CLI
commands, use an [owned checkpoint](#automatically-checkpoint-an-owned-ghidra-program)
for supported stock imports, or [reuse an existing project](#reuse-an-existing-ghidra-project)
for a Program analyzed with custom settings. A REA `--snapshot` retains
query results, so a query it lacks still needs the provider.

### Missing macOS native decompiler

If `rea doctor --json` reports `native_decompiler` as missing on macOS x64 or
arm64, the official release archive does not ship a macOS decompiler. Ghidra
12.2's `ghidra_12.2_PUBLIC_20261016.zip` includes only `os/linux_x86_64` and
`os/win_x86_64`, the same gap tracked in
[#7018](https://github.com/morluto/rea/issues/7018) and
[#7019](https://github.com/morluto/rea/issues/7019). The archive includes the
decompiler source. For Ghidra 12.2, you can build the executable manually with
an existing Xcode Command Line Tools installation, `make`, and `bison`:

```bash
cd "$GHIDRA_INSTALL_DIR/Ghidra/Features/Decompiler/src/decompile/cpp"
make ghidra_opt
decompiler_dir="$GHIDRA_INSTALL_DIR/Ghidra/Features/Decompiler/os/mac_x86_64"
mkdir -p "$decompiler_dir"
test ! -e "$decompiler_dir/decompile" && test ! -L "$decompiler_dir/decompile" &&
  install -m 755 ghidra_opt "$decompiler_dir/decompile"
rea doctor --json
```

The copy step requires the destination to be absent and preserves an existing
decompiler. This recipe is specific to macOS x64: the
[Ghidra 12.2 Makefile](https://github.com/NationalSecurityAgency/ghidra/blob/Ghidra_12.2_build/Ghidra/Features/Decompiler/src/decompile/cpp/Makefile)
explicitly selects `-arch x86_64` on Darwin. For a Gradle
build, follow the matching release's
[native component instructions](https://github.com/NationalSecurityAgency/ghidra/blob/Ghidra_12.2_build/GhidraDocs/GettingStarted.md#building-native-components).
REA accepts the matching executable under either `os/<platform>/` or
`build/os/<platform>/`; it does not build the component during setup or diagnosis.

### macOS arm64 native decompiler

On Apple Silicon the same source build works with explicit overrides; no
Makefile edits and no Rosetta are needed. The Darwin block in the
[Ghidra 12.2 Makefile](https://github.com/NationalSecurityAgency/ghidra/blob/Ghidra_12.2_build/Ghidra/Features/Decompiler/src/decompile/cpp/Makefile)
still pins `-arch x86_64` and `OSDIR=mac_x86_64`, but `ARCH_TYPE` and `OSDIR` are ordinary make variables,
and command-line assignments replace them for every compile and link rule:

```bash
cd "$GHIDRA_INSTALL_DIR/Ghidra/Features/Decompiler/src/decompile/cpp"
make ghidra_opt ARCH_TYPE="-arch arm64" OSDIR=mac_arm_64
decompiler_dir="$GHIDRA_INSTALL_DIR/Ghidra/Features/Decompiler/os/mac_arm_64"
mkdir -p "$decompiler_dir"
test ! -e "$decompiler_dir/decompile" && test ! -L "$decompiler_dir/decompile" &&
  install -m 755 ghidra_opt "$decompiler_dir/decompile"
rea doctor --json
```

Verified on Ghidra 12.2 on macOS 26.3 arm64 with Apple clang 21: the build
produced a Mach-O arm64 `ghidra_opt`, the doctor check
`ghidra-native_decompiler` turned healthy with "reports mach-o arm64, which
matches darwin/arm64", and `rea decompile` on an arm64 Mach-O returned
decompiled C through the headless provider. The JDK is not needed for the make
step, only for the Ghidra provider. The Darwin block also sets
`ADDITIONAL_FLAGS=-mmacosx-version-min=10.6 -w`, which Apple clang 21 accepts.
If your toolchain rejects that deployment-target flag, retry the make with
`ADDITIONAL_FLAGS="-w"`.

### Automatically checkpoint an owned Ghidra Program

On Linux or macOS, choose an absolute directory private to your user:

```bash
export REA_GHIDRA_CHECKPOINT_DIR=/absolute/rea-checkpoints
rea decompile /absolute/target/app --procedure entry --provider ghidra --json
```

For MCP, set the same variable in the server environment and restart REA.
The first successful import saves a packed Program (`.gzf`). Later sessions
restore it without auto-analysis. Normal close saves changed metadata.
Recovery reaches the last successful save. First-time auto-analysis must
finish once.

This option supports stock native ELF, PE, and Mach-O imports. Unset it for
Windows, special loader profiles, existing projects, or analysis overrides
including custom language, analyzer, seed, and extension settings. Target
bytes and the analysis profile, including an admitted sibling dSYM, identify
the saved Program. Results say whether they created fresh analysis or loaded
a checkpoint. A REA query snapshot is separate. After saving metadata changes,
reopen without an older snapshot if its analysis identity no longer matches.

Each session restores a private copy. Edit a target in one session at a time.
If a competing session saves first, the later close reports
`cleanup_incomplete` and says the edits were superseded. Call `close_binary`
again to discard them, then reopen the target and reapply the edits. If a
session instead reports a busy save with retry guidance, retry that call. A
startup that finds its selected checkpoint replaced requires reopening the
target.

A failed write leaves the last saved Program available. Fix the reported
storage problem and retry close. If the checkpoint is damaged or cannot be
verified, preserve it for repair or select a fresh directory.

Save waits default to 30,000 ms. Set `REA_GHIDRA_CHECKPOINT_SAVE_WAIT_MS` to
an integer from 50 to 600,000 ms and restart REA to change the wait. Keep it
within the client's tool-call deadline. Doctor reports invalid values.

To verify real Ghidra behavior from a source checkout, run
`npm run verify:ghidra:checkpoints` for restore and save recovery, or
`npm run verify:ghidra:type-edits` for persisted types and signatures.

### Reuse an existing Ghidra project

For repeated investigations, select an expanded local project marker with
`REA_GHIDRA_PROJECT_PATH=/absolute/projects/app-analysis.gpr`. Both CLI and MCP
use this shared selection. `REA_GHIDRA_PROGRAM_NAME` selects one exact program
in the project root; when omitted it defaults to the selected target's filename.
Paths, globs and command flags are not program names. The matching `.rep`
directory must be present; restore `.grez` archives with Ghidra first.

When a Ghidra launch setting is invalid, such as a project path that is not a
`.gpr` marker, REA still starts and its other tools work. This covers
`GHIDRA_INSTALL_DIR`, `JAVA_HOME` and the `REA_GHIDRA_*` project, checkpoint,
import and analysis settings. REA applies none of them until the invalid one is
corrected: Ghidra is unavailable with `open_options_invalid`, never a fresh
import in place of the selected project. `binary_session`, an explicit Ghidra
request and `rea doctor` name the setting. Automatic selection can still use
another ready engine; each result's `provider_selection` then records that Ghidra
was refused. Correct the setting and restart REA. Invalid settings shared by the
whole server still stop startup.

Ghidra opens a project only for the user recorded as its owner, and a project
copied from another user account or machine keeps that owner. REA reports this
refusal as `configuration_invalid` for `REA_GHIDRA_PROJECT_PATH` and names the
recorded owner. To use the project, have its owner archive it in Ghidra
(**File > Archive Current Project**) and restore the archive as the user that
runs REA (**File > Restore Project**). The restoring user owns the restored
project. REA does not change the recorded owner.

For a `.gzf` packed program, first import it into a new Ghidra project in an
existing, caller-selected directory. A packed program is not a `.grez` project
archive:

```bash
"$GHIDRA_INSTALL_DIR/support/analyzeHeadless" "/absolute/new-project-directory" "new-project" \
  -import "/absolute/program.gzf" -noanalysis
```

Select the resulting `new-project.gpr` with `REA_GHIDRA_PROJECT_PATH`. If the
imported program name differs from the selected target's filename, set
`REA_GHIDRA_PROGRAM_NAME` to the name reported by Ghidra's import. REA then
opens its own read-only project copy; it does not import the packed program.

```bash
export REA_ANALYSIS_PROVIDER=ghidra
export REA_GHIDRA_PROJECT_PATH=/absolute/projects/app-analysis.gpr
export REA_GHIDRA_PROGRAM_NAME=app
rea decompile /absolute/target/app --procedure entry --provider ghidra --json
```

Set the same variables in the MCP server environment and restart/reconnect;
`open_binary` still selects the original target file. `rea setup` retains these
explicit settings in a saved registration. Fresh import remains the default
when the project setting is absent. This route supports native ELF, PE and
Mach-O programs on POSIX without provider-pinned import preparation; Windows,
raw/DOS/DOL and special pinned-language import profiles require fresh import.

REA fingerprints only the selected `.gpr`/`.rep` pair, copies it into its owned
runtime, verifies the copied content against the committed analysis profile,
and runs `-process <program> -noanalysis -readOnly`. Ghidra never opens or saves
the original database; REA reads selected files only for fingerprinting and copying.
This mode does not copy unrelated sibling projects, rerun repair scripts, or
admit bridge database edits. Cleanup removes the owned copy.
The bridge checks the program's recorded import SHA-256 against the admitted
target digest. An unavailable or malformed recorded digest is reported as an
unverified identity, distinct from a known mismatch; neither admits the program
or triggers a fresh import. Select a matching target or explicitly configure a
different project or program. Changes to the source project also fail admission;
reopen the target to resolve a new profile after intentionally changing it.

The profile records the caller path, resolved project/name, program and content
fingerprint. Original analysis settings and completeness remain **unknown**;
prior annotations or edits are caller-project state, not fresh REA discoveries.
For supported header-selected MIPS ELF targets, the profile also binds the
selected target's ELF metadata; it does not claim a fresh-import MIPS lane was
used for the saved project.
A matching recorded import digest does not claim that the database is unedited.
Caller and callee coverage therefore remains unknown. A single-direction query
with known omissions remains partial and also reports the unknown project history.
Observed call edges are still available: a path to an observed caller or callee
can be reached, but a missing path is unknown when the project's prior analysis
cannot establish completeness.
Saved REA seed/analyzer reports remain historical facts in retained source Evidence;
they are not interpreted as overrides applied by this session.
Project content participates in snapshot identity, so different project states
cannot reuse the same profile's cached observations.

If a function selector is missing, use `list_procedures` or `search_procedures`
to inspect the selected project's observed inventory. A missing entry does not
prove the function is absent from the executable. To explicitly compare with a
fresh import, start another REA process without `REA_GHIDRA_PROJECT_PATH` and
`REA_GHIDRA_PROGRAM_NAME`; the fresh analysis will not include the selected
project's annotations.

To prepare a new project explicitly, use your existing Ghidra installation in a
new directory you own (this writes that project; REA does not save it for you):

```bash
mkdir /absolute/new-projects
GHIDRA_HEADLESS_MAXMEM=1536M JAVA_TOOL_OPTIONS=-XX:ActiveProcessorCount=2 \
  "$GHIDRA_INSTALL_DIR/support/analyzeHeadless" /absolute/new-projects app-analysis \
  -import /absolute/target/app -analysisTimeoutPerFile 600 -max-cpu 2
```

Check that preparation completed successfully before selecting the project.
Preparation time, disk copy/fingerprinting, engine startup and client deadlines
are separate costs; reusing a project avoids import/analysis, not all startup.
Use the [heap/CPU controls](#ghidra-heap-and-cpu-controls) appropriate to the target.

### Ghidra import language and analysis seeds

Ghidra detects the language from the executable header. To set it (for example, Borland C++ PE images):

```bash
export REA_GHIDRA_LANGUAGE_ID="x86:LE:32:default"
export REA_GHIDRA_COMPILER_SPEC_ID="borlandcpp"   # optional; requires a language
```

REA passes `-processor`/`-cspec`, checks both against the installation's `.ldefs`, and records them in the analysis profile. DOS imports reject an override.

Language definitions must be well-formed XML encoded as UTF-8 or BOM-marked UTF-16, with any encoding declaration matching the bytes. Literal Unicode replacement characters (U+FFFD) are accepted; malformed source bytes are rejected.

Ghidra imports little-endian ARM ELF files, including Cortex-M
(`arm-none-eabi`) firmware, as `ARM:LE:32:v8`. That language defaults to ARM
state, and its ELF loader marks code as Thumb only where `$t` mapping symbols
or odd function-symbol addresses say so. Cortex-M cores run only Thumb code, so
the gap matters mainly for code without those markers, such as stripped images
and handlers reached only through the vector table. REA has no M-profile ARM
lane. As an unverified interim, select an M-profile language, which decodes in
Thumb state by default. For ARMv6-M, ARMv7-M and ARMv7E-M cores:

```bash
export REA_GHIDRA_LANGUAGE_ID="ARM:LE:32:Cortex"
```

For ARMv8-M cores, use `ARM:LE:32:v8-m` instead. REA has not verified either
language for Cortex-M analysis. While the variable is set, it applies to every
Ghidra import in the REA server:

- raw-binary, DOS, GameCube DOL and PSP opens are refused, as are opens in
  lanes that reject a different language, such as RISC-V;
- REA asks Ghidra to import everything else in the selected ARM language,
  including x86, x86-64, arm64, PowerPC and Hexagon ELF files and PE and
  Mach-O files, because it does not check that the override's processor
  matches the target.

Restart REA without the variable before you analyze other targets. A future
M-profile lane may refuse it; remove the setting then.

To seed code that auto-analysis cannot reach (computed jumps, pointers in data):

```bash
export REA_GHIDRA_SEED_FILE=/absolute/path/to/seeds.tsv
```

Each line is `address<TAB>kind[<TAB>name]`, where kind is `function`, `code` or `label` (a label needs a name). Addresses are `0x` hex in the default space; `#` lines are comments. A pre-script applies seeds before auto-analysis: functions from the highest address down, then code, then labels. The seed digest is part of the analysis profile, and the session fails if the applied seeds differ. Result limitations report the outcome counts; a seed fails when it overlaps an instruction Ghidra already decoded.

Label seeds can name mapped uninitialized storage such as `.bss`; function and code seeds require initialized bytes.

When Ghidra has no function for a requested procedure, the error's remediation names this seed recovery. A `resolve_containing_procedure` result of `not_in_procedure` carries it as a limitation, and an `inspect_native_instruction` result with status `not-in-listing` carries the `code` seed variant. None of these establishes that the address holds code. Seeds apply only to a fresh import, so a session with `REA_GHIDRA_PROJECT_PATH` or `REA_GHIDRA_CHECKPOINT_DIR` names the setting to unset first.

To skip a named Ghidra auto-analyzer (for example, when default auto-analysis
stalls in one analyzer on a Swift/Objective-C arm64 Mach-O):

```bash
export REA_GHIDRA_DISABLED_ANALYZERS="Objective-C Message Analyzer"
```

The value is a comma-separated list of exact Ghidra analyzer names. A pre-script
disables each name before analysis seeds are applied and before auto-analysis, so
seeded functions do not run it either. The analysis profile records the
override in `analyzer_preset` (for example
`ghidra-default+disabled:Objective-C Message Analyzer`), and a session fails to
open when its committed profile and the setting differ. A name starts with an
ASCII letter or digit and contains only ASCII letters, digits, spaces, periods,
underscores, hyphens, and parentheses; at most 32 names are admitted, each at
most 120 characters.

The setting applies to every import in the REA server, but Ghidra registers
format-specific analyzers, such as `Objective-C Message Analyzer` or
`Demangler Swift`, only for programs they can analyze. A name that the Ghidra
installation provides but did not register for the selected program is not
applicable: the import continues, the profile still commits the configured
names, and result limitations report the applied preset with that name marked,
for example `ghidra-default+disabled:Objective-C Message Analyzer(n/a)`. A name
that no installed analyzer provides, or an option that remains enabled, aborts
the headless import before auto-analysis and the bridge, so a misspelled override
cannot produce a session claiming that the analyzer was disabled. An unknown
name is reported as `configuration_invalid` with a
`REA_GHIDRA_DISABLED_ANALYZERS` settings entry that names the analyzer. Changing the
environment requires restarting the server; reopening a target alone keeps the
current setting. For Windows PE resource analysis, the exact name is
`WindowsResourceReference`. Disabling an analyzer skips the facts it would have
produced.

To change one option of an analyzer instead of disabling it, set
`REA_GHIDRA_ANALYZER_OPTIONS` to a JSON object keyed by exact analyzer name and
then exact option name:

```bash
export REA_GHIDRA_ANALYZER_OPTIONS='{"Non-Returning Functions - Discovered":{"Repair Flow Damage":false},"Decompiler Switch Analysis":{"Analysis Decompiler Timeout (sec)":30}}'
```

Names are the ones Ghidra shows in its Analysis Options, such as
`Decompiler Parameter ID` and `Analysis Decompiler Timeout (sec)`. A value is a
JSON boolean, number or string, and must fit the option's Ghidra type: booleans
for boolean options, integers for integer options, any finite number for float
and double options, strings for string options, and the constant name (for
example `LEN_8` for `ASCII Strings` / `Minimum String Length`) for enumerated
options. Write a 64-bit integer beyond 2^53 - 1 as a decimal string. File,
color, keystroke and other option types cannot be set. At most 32 options are
admitted; each name is at most 120 characters and a string value at most 1024.

A pre-script resolves every entry against the options Ghidra registered for the
program before it sets any, so one rejected entry changes nothing. It aborts the
import before auto-analysis when an analyzer is not installed, an option is not
registered for the program, an option type cannot be set, or a value does not
fit, and REA reports `configuration_invalid` with a
`REA_GHIDRA_ANALYZER_OPTIONS` settings entry that names the analyzer and option.
Each value is read back after it is set. Options of an installed analyzer that
Ghidra did not register for the program are not applicable: the import
continues and result limitations name them. The analysis profile commits the
options, sorted by analyzer and then option, in
`analysis_options.analyzer_options`, and `analyzer_preset` gains
`+analyzer-options`, so analysis with different options never shares a profile
or cache entry. A session whose reported options differ from the committed
profile fails to open. Like disabled analyzers, these options apply only to a
fresh import: they cannot be combined with `REA_GHIDRA_PROJECT_PATH` or
`REA_GHIDRA_CHECKPOINT_DIR`, and changing them requires restarting the server.

Ghidra's Objective-C Message Analyzer can log
`Required Objective-C data type not found in data type manager` /
`Try adding libobjc.dylib` when a Mach-O links Objective-C runtime symbols but
defines no class metadata (thin Cocoa glue in a C++ binary is a common case).
That text is non-fatal Ghidra analyzer output: auto-analysis continues, and the
analyzer simply skips `objc_msgSend` call-target recovery. REA's headless import
does not accept a "add this library" option, and on modern macOS
`/usr/lib/libobjc.A.dylib` exists only in the dyld shared cache, so there is no
on-disk library to add. Treat the line as a coverage limitation, not an REA
failure; check the session's `failure_kind` (and related provider errors) for
any real abort. To silence that analyzer, set
`REA_GHIDRA_DISABLED_ANALYZERS="Objective-C Message Analyzer"`. For large
executables that miss the startup deadline instead, raise
`REA_GHIDRA_STARTUP_TIMEOUT_MS` and the [Ghidra heap](#ghidra-heap-and-cpu-controls).

### Ghidra heap and CPU controls

Set resource controls in the environment that launches the CLI or MCP server,
before opening a new Ghidra session. On Linux and macOS, REA chooses the first
nonempty setting in this order: `GHIDRA_HEADLESS_MAXMEM`, `GHIDRA_MAXMEM`, then
`2G`. The chosen value becomes the JVM's `-Xmx` argument. Use a JVM heap-size
value such as `512M` or `2G`; an invalid value causes Java startup to fail.
The supported Ghidra 12.2 Windows headless script consumes the same settings
with the same precedence.

For a small target on a constrained host:

```bash
export GHIDRA_HEADLESS_MAXMEM=512M
```

In PowerShell:

```powershell
$env:GHIDRA_HEADLESS_MAXMEM = "512M"
```

An MCP client must pass this setting to its REA server process; changing an
unrelated terminal's environment does not reconfigure an existing server or
JVM. A 512 MiB heap was verified with small native fixtures, but larger targets
can require more memory. The Java heap limit does not bound JVM RSS, Node's
heap, or total memory used by the process family. The startup deadline controls
waiting time independently of these memory settings. A startup timeout reports
the heap the launch used and the setting that selected it; free host memory
alone does not show whether that heap slowed analysis.

REA clears `_JAVA_OPTIONS`, `JAVA_TOOL_OPTIONS`, `JDK_JAVA_OPTIONS`, and
`GHIDRA_JAVA_OPTIONS` inherited from the caller, and owns
`GHIDRA_HEADLESS_JAVA_OPTIONS`. Custom flags injected through these variables
are not supported configuration. On Windows, REA replaces `JDK_JAVA_OPTIONS`
with its own isolated home/temp settings and `-XX:-UsePerfData`; on Linux and
macOS it supplies isolated paths directly to Java. For an identified HotSpot
VM on Linux or macOS, REA also passes `-XX:-UsePerfData` to the launch helpers
and the analysis JVM. This keeps Java from leaving shared performance files
outside the temporary directory. JVM monitoring tools that rely on these
files cannot use them for these processes. Use the supported heap
settings above instead of adding a second `-Xmx` through an injection variable.

The Linux/macOS launch sets `-XX:ParallelGCThreads=2` and
`-XX:CICompilerCount=2`; the supported Windows headless script also sets these
counts. These constrain particular JVM thread pools, not all analysis threads
or CPU usage. REA does not pass Ghidra's `-max-cpu` option or expose a general
Ghidra CPU limit. For MIPS programs it sets one analysis thread to
[keep results repeatable](../providers/ghidra-mips.md#repeatable-results). When needed, apply host CPU affinity and scheduling controls
to the REA process and verify the resulting JVM's affinity. Select CPUs allowed
on the host; do not assume CPU numbers from another machine are valid.

Verify controls at their consumer after the first Ghidra-backed query starts
the JVM: inspect that owned JVM's effective `-Xmx` and GC/compiler flags, CPU
affinity, and observed memory use. Do not infer them from the parent shell's
environment or the absence of an error. On Linux, `/proc/<jvm-pid>/cmdline`
contains the launch arguments and `/proc/<jvm-pid>/status` reports
`Cpus_allowed_list` and `VmRSS`. Inspect only the process belonging to this
session and retain the resource flags needed for the measurement rather than
copying full command lines or environments into reports. Heap and affinity
settings affect cost and latency; they are not part of REA's semantic analysis
profile identity. See [real-provider testing](../development/testing.md) for bounded
verification workflows.

### Ghidra diagnostics and verification

Unexpected CLI and MCP failures include the cause in
`details.diagnostics.failure_cause`. On macOS, inspect the compiler outcome
if ownership-helper preparation fails. If compilation times out, adjust
`REA_SWIFTC_COMPILE_TIMEOUT_MS` in the launch environment and restart REA.
That deadline is separate from the Java prerequisite probe. See
[Ghidra first-query recovery](../reference/mcp-contracts.md#ghidra-first-query-deadlines-and-recovery).

From a source checkout, choose the
[real-toolchain verification lane](../testing-lanes.md#real-toolchain-verification-lanes)
for your claim. Run `npm run verify:ghidra` for host-native fixtures,
`npm run verify:ghidra:cross-format` for cross-target coverage, or
`npm run verify:ghidra:windows` on a controlled Windows x64 host with the
native controls. The Windows package lane also checks the installed CLI
and MCP server under an ordinary user.

## Agent plugins and marketplaces

REA's npm package is the shared Claude Code and Codex plugin artifact. It
contains `.claude-plugin/plugin.json`, `.codex-plugin/plugin.json`, and the
canonical generated `skills/` tree. Both manifests select `./skills` and run a plain Node bootstrap pinned to
that exact package version. The client must have a supported standalone `node`
on its PATH. Claude expands its documented `CLAUDE_PLUGIN_ROOT` in the script
argument; Codex resolves `cwd: "."` from the installed plugin root before
launching the relative script. The bootstrap verifies the package version and runs its bundled runtime in
the same process, preserving stdio and REA's provider/worker cleanup. It does
not start another package runner or download a different runtime. The existing release skill
generator also pins CLI recovery commands to the same version.

The repository's single-plugin marketplaces are declared in
`.claude-plugin/marketplace.json` and `.agents/plugins/marketplace.json`.
Both select an exact `rea-agents` npm version instead of mutable source-checkout
contents. Release Please updates their selectors alongside the plugin manifests.
Claude Code and Codex do not need plugin-only publication or generated skill
files committed to Git. The Cursor Marketplace plugin is the exception in
[Cursor Marketplace](#cursor-marketplace): its skill copy is committed because
that install is a Git checkout.
The qualified release archive contains a runtime-only manifest and
`npm-shrinkwrap.json` plus bundled runtime dependencies, including PTY packages
for each supported OS and CPU; development dependencies and development-only overrides
stay in the source manifest and lockfile. Both clients receive this same archive.

The npm package includes the Claude Code and Codex plugin manifests.
For local source development, run
`npm ci --include=dev && npm run build:cached` to generate
the runtime and packaged skill before loading the repository as a plugin.
A source plugin uses the locally built runtime and generated skill; rebuild after
source changes. Missing builds and mismatched version pins fail with an actionable
error. The authored `.agents/skills/` tree is not the plugin's shipped skill layout.
Windows source workflows that need native controls still require the
[Windows source-checkout build](https://github.com/morluto/rea/blob/main/native/windows/README.md#build).

In Claude Code:

```text
/plugin marketplace add morluto/rea
/plugin install rea@rea
```

In Codex CLI, add the marketplace and install REA:

```bash
codex plugin marketplace add morluto/rea
codex plugin add rea@rea
```

Each release updates both manifest versions and their pinned server version
together, which is when installed copies refresh the bundled skill and move to
the new server. A plugin does not run `rea setup`, so provider
configuration still follows the sections above. Use the plugin or a
`rea setup` registration for a client, not both, to avoid two `rea` servers.

`rea doctor` does not see plugin-owned state. Its client and skill checks read
only the registrations and skill locations that `rea setup` manages, so for a
plugin-only install `rea doctor --client <id>` and `rea doctor --skill` report
`missing` and recommend `rea setup`. Do not follow that remediation. Check the
plugin with the client instead (`claude plugin list` and `/mcp` in Claude
Code, `codex plugin list` in Codex, Cursor's plugin settings for a Marketplace
install).

For analysis engines, ask the connected server: have the agent call
`binary_session` and read `result.tool_availability`, which reports what the
server the plugin started can use, with reasons and remediation. See
[MCP contracts](../reference/mcp-contracts.md).

A plugin does not put `rea` on your `PATH`. To check an engine from a
terminal, use the package runner at the version the plugin pins:

<!-- x-release-please-start-version -->

```bash
npx -y rea-agents@7.1.0 doctor --provider ghidra --json
```

<!-- x-release-please-end -->

If your installed plugin is older, use the version in its manifest instead.
That report describes the terminal's environment, not the plugin server's.
The server inherits the client's environment, so a setting such as
`GHIDRA_INSTALL_DIR` that exists only in your terminal does not reach it.

### Cursor Marketplace

Cursor's Marketplace installs this public repository as one plugin. The
install includes both the `reverse-engineer-anything` skill and the `rea` MCP
server. REA does not publish an MCP-only "Add to Cursor" install link, because
that link would register the server without the skill.

The manifest is `.cursor-plugin/plugin.json`. Cursor discovers `mcp.json` at
the repository root and the skill directory named by `skills`. The committed
skill is `.cursor-plugin/skills/reverse-engineer-anything`, a copy of the
authored skill at `.agents/skills/reverse-engineer-anything`.
`node scripts/generate-cursor-plugin-skill.mjs --check` fails when that copy
drifts, including in `npm run docs:check` and package prepack. Marketplace
installs are a Git checkout and do not contain `dist/`. The server entry
therefore runs the published package instead of a local build:

<!-- x-release-please-start-version -->

```json
{
  "mcpServers": {
    "rea": {
      "command": "npx",
      "args": ["-y", "rea-agents@7.1.0", "mcp"]
    }
  }
}
```

<!-- x-release-please-end -->

Release Please updates that pin with `.cursor-plugin/plugin.json` and
`package.json`. The skill text can describe capabilities newer than the pinned
server until the next release; follow the connected server's tool list. The
same pin is what `rea doctor --provider <id>` should use when you inspect an
engine from a terminal, as shown above.

A Marketplace install gives you:

- the `reverse-engineer-anything` skill and its references
- an `rea` MCP server launched with `npx -y rea-agents@<pinned version> mcp`
  (Cursor shows it as `plugin-rea-rea`)
- the shared plugin logo at `assets/rea-plugin.png`

It does not install analysis engines, put `rea` on `PATH`, or write
`~/.cursor/mcp.json`. `rea setup --client cursor` remains the direct
registration path and still writes that file plus the setup-owned skill. Use
the Marketplace plugin or that registration, not both, so Cursor does not
start two `rea` servers.

Node.js and npm must be available to Cursor. The plugin does not install them.
Restart Cursor after the plugin is listed. If tools stay missing, read the
plugin server's launch error. `rea doctor --client cursor` does not see
Marketplace state and can report `missing`; do not run setup to repair a
plugin-only install.

## MCP Registry

REA is published in the official MCP Registry as `io.github.morluto/rea`. Registry
clients can discover the server and install the existing public `rea-agents` npm
package; the Registry entry does not introduce a second distribution artifact.

For a client that supports Registry discovery, search for `io.github.morluto/rea`
and select the npm package. The published metadata launches the existing stdio
server through `npx` with the `mcp` command.

For supported clients, prefer `rea setup`: it records the absolute JavaScript
runtime and entry script of the REA installation performing setup. Client starts
then use that installation directly, keeping the client's working directory
without running npm or Bun package resolution there. Registry clients control
their own package acquisition; Registry metadata cannot name local absolute paths.

For manual stdio configuration, substitute the absolute paths of an existing
installation (use the command shown in a setup dry-run):

```json
{
  "mcpServers": {
    "rea": {
      "command": "/absolute/path/to/node",
      "args": ["/absolute/path/to/rea/scripts/rea.mjs", "mcp"]
    }
  }
}
```

Run current setup to migrate recognized older `npx`/`bunx` registrations, with
backups, then restart the client. Unrelated or unidentified registrations remain
untouched. Setup does not prewarm a separate package-runner command.

If the saved launcher stops working after a package or runtime is removed, see
[package-runner registration recovery](#repair-a-stale-package-runner-registration).

## Package runners and global installation

Package runners can read project configuration. Acquire REA from a trusted
working directory outside the target project and any REA source checkout, and
pass absolute target paths to analysis commands. To run REA from its checkout,
use the [source checkout instructions](#run-rea-from-a-checkout).
REA cannot validate package acquisition that happens before its entrypoint starts.
To request the latest release explicitly, use:

```bash
npx rea-agents@latest setup
```

REA runs the version npm selects. To update older agent registrations, run the
latest-version command and review its setup plan. For unattended package
downloads, add `--yes` before the package name; this does not approve REA's
setup changes.

For an intentional rollback, make the package request explicit:

```bash
npm exec --yes --package=rea-agents@2.4.0 -- rea setup
```

Setup binds persistent MCP registrations to the installation that performed setup.
Running current setup later migrates recognized legacy package-runner registrations
through the normal reviewed setup transaction.

With Bun, `bunx rea-agents setup` (or `bunx rea-agents@latest setup`) is the
equivalent acquisition entry point. Managed registrations use the selected Bun
executable and REA entry script directly. Windows registrations likewise use
absolute runtime and script paths, without a package-runner command shim.

On macOS 12 through 13.4, choose Node.js 22.x (>=22.23.4).
[Official Node.js 24 and 26 builds](../reference/supported-targets.md#host-compatibility)
require macOS 13.5 or newer.

REA supports Node.js 22.x (>=22.23.4), 24.x (>=24.22.1), and 26.12.1+. Node.js 23, 25, earlier 26.x releases, and prereleases are unsupported. It uses the npm already paired with that runtime and never upgrades Node.js, npm, or Homebrew.

When REA runs on Bun, the `rea doctor` `node` check reports the Bun version and
the Node.js compatibility version Bun declares, and passes when that
compatibility version is in the supported range. Bun does not enforce the V8
heap flags REA gives its owned helper processes, so Evidence that reports those
limits on Node.js records them as unavailable under Bun. On Windows, the owned
Job Object of each JavaScript helper (source analyzer, source-map codec and HAR
decoder) instead limits its committed memory to that helper's heap budget plus
a 512 MiB reserve for Bun itself, and Evidence reports that limit. This needs
the matching bundled Windows native artifact; an artifact without the control
refuses to start the helper rather than running it unlimited. CI tests Node.js
only.

Running `npm install rea-agents` without `--global` installs the executable only
in the current project's `node_modules/.bin`; it does not make `rea` available
on the shell `PATH`. Use the setup command above for the guided setup
journey, `npx -y rea-agents@latest` for unattended one-off commands, or install globally
with `npm install --global rea-agents` for a shell-visible `rea` command.

To keep your REA installation outside the package-runner cache, install it
globally and run setup from that installation.

```bash
npm install --global rea-agents
rea setup
```

Review the plan, approve the changes, and restart the selected clients.
Installing the global package alone leaves existing registrations in place.
Use `rea update` to update the global installation. Each client still has its own
REA process and analysis state.

### Repair a stale package-runner registration

Setup saves the selected runtime and REA script so the client launches them
directly. Keep both paths installed, including the cache entry when setup runs
through a package runner. Removing either path can stop the server from
starting. A different package version, cache folder, or runtime can change
which installation setup selects.

If the REA cache entry from an earlier `npx rea-agents setup` or
`bunx rea-agents setup` is gone, doctor can identify the stale registration.
Run the repair command from a trusted folder outside the project you plan to
analyze and any REA checkout.

```bash
npx rea-agents@latest setup
```

You can ask your agent to run the command. Setup backs up the configuration
when it replaces the stale registration. After you approve the plan, restart
the affected client.

If the launcher still points to another installed copy of REA, setup can
refresh it when the saved script matches that package's declared CLI entry.
If doctor cannot identify a missing installation, setup leaves the registration
in place. Restore the same installation. If you can confirm the registration
belongs to REA, you can remove that entry and then run setup.

### npm workspace errors before REA starts

An `npx` launch can inspect the caller's npm project before executing REA. For
example, a direct dependency whose override conflicts with its declared spec
can cause npm's `EOVERRIDE`, even when the requested REA package is already
cached. This is a package-runner failure: REA has not started and cannot return
an MCP error. [#3690](https://github.com/morluto/rea/issues/3690) reproduced it
outside OpenCode as well as through that client's workspace-default launch.

Use the direct global-installation setup flow above to replace the affected
package-runner registration, then restart the client. If REA is already installed
globally, run that installed `rea setup --client <client-id> --dry-run`, review
the direct launcher in the plan, and apply the approved scope. Installing a
global copy alone does not change an existing registration. Keep the client's
working directory: changing it to bypass npm inspection can change the meaning
of relative target paths. A direct REA entrypoint preserves that directory
without asking npm to resolve the workspace's dependency graph.

### Global installation wrapper

The optional curl wrapper installs only the global npm package. Review an
installer from a release tag before running it. This example uses 6.10.1.
Replace the version to install a different release.

```bash
rea_version=6.10.1
curl -fsSL "https://raw.githubusercontent.com/morluto/rea/rea-agents-${rea_version}/install.sh" -o rea-install.sh &&
  less rea-install.sh &&
  bash rea-install.sh --version "$rea_version"
```

The tag selects the script revision. `--version` selects the npm package
version. These commands do not verify a signature on the downloaded script. The
script prints the version, runtime, npm command, and destination before
installing. A successful package install does not mean your agents are connected.
The wrapper starts setup only when it can open its controlling terminal, both
stdout and stderr are terminals, and you did not pass `--no-setup` or
`--no-prompt`. Redirecting either stream to a log skips setup.

If the wrapper prints a command to run setup later, use the executable path it
shows, followed by `setup`, from an interactive terminal. Version 6.10.1 prints
that path without shell quoting. If it contains spaces, quote the path, for
example `"$HOME/.local/bin/rea" setup` if that is the path shown. Bare `rea`
can resolve to an older installation or be missing from `PATH`.

The default-branch URL tracks `main` and is not a pinned release. Use it only
when that moving script is intentional:

```bash
curl -fsSL https://raw.githubusercontent.com/morluto/rea/main/install.sh |
  bash -s -- --dry-run
```

Supported options are `--version <semver>`, `--dry-run`, `--no-setup`, `--no-prompt`, and `--verbose`. Neither `--no-prompt` nor a non-interactive shell grants permission to install external dependencies.
