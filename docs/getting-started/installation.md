# Installation and setup

Run REA, connect your selected agents, and check the tools needed for your task.
Setup previews configuration changes and asks for approval before applying them.
New to REA? The [step-by-step guide on rea.tools](https://rea.tools/get-started/)
walks through setup for your computer and agent. Check [host compatibility](../reference/supported-targets.md#host-compatibility)
for Node.js versions on older Macs, Windows on ARM, WSL2 and provider requirements.

| Task                                  | Section                                                                                                                                                           |
| ------------------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Connect an agent                      | [Start setup](#start-setup), then [review changes](#review-setup-changes)                                                                                         |
| Run REA without registering MCP       | [One-off CLI use](#one-off-cli-use)                                                                                                                               |
| Install with Nix                      | [Nix profile](#nixos) or [NixOS configuration](#declarative-nixos-installation)                                                                                   |
| Install a Claude Code/Codex plugin    | [Agent plugins and marketplaces](#agent-plugins-and-marketplaces)                                                                                                 |
| Install the Cursor Marketplace plugin | [Cursor Marketplace](#cursor-marketplace)                                                                                                                         |
| Run unreleased code                   | [Run REA from a checkout](#run-rea-from-a-checkout)                                                                                                               |
| Diagnose one task                     | [Scoped readiness checks](#check-readiness-for-your-task)                                                                                                         |
| Configure an analysis engine          | [Hopper](#hopper), [Ghidra](#ghidra), the [IDA guide](../providers/ida-provider.md), [Binary Ninja](../providers/binary-ninja.md), or [Kuna](../kuna-provider.md) |
| Update or remove REA                  | [Maintenance](#diagnose-update-and-remove)                                                                                                                        |
| Resolve a client-specific problem     | [Client configuration](client-configuration.md)                                                                                                                   |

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
- Run `rea uninstall --purge-data` to remove user registrations, managed
  skills, and selected REA caches and state. This user-scope option clears
  `~/.rea/cache`, `~/.rea/state`, and some provider caches. REA keeps a
  custom `REA_KUNA_CACHE_DIR` and retains cache paths that are symlinks.
  The selected caches include the compiled Ghidra bridge cache at
  `~/Library/Caches/rea/ghidra-bridge` on macOS or
  `${XDG_CACHE_HOME:-~/.cache}/rea/ghidra-bridge` on Linux.
  The default [retained-Evidence cache](../reference/limits-and-recovery.md#agent-result-budget)
  stays in place.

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

Hopper is separate commercial software. REA can use its free demo or an
existing paid license. REA reuses an existing installation and leaves it
installed when you uninstall REA.

Run `rea setup` to review and approve installation. For an unattended install
you have approved, run `rea setup --yes --install-hopper`. Verify the result:

```sh
rea doctor --provider hopper --json
```

- **macOS.** Automatic installation supports macOS 12 and later, subject to
  the Hopper release's own minimum. Setup verifies the official DMG and
  installs the app under `~/Applications`. Complete Hopper's demo or license
  prompt before using REA. If setup reports `incompatible_host_version`,
  use a compatible existing Hopper build with `HOPPER_LAUNCHER_PATH` or
  update macOS.
- **Linux x86-64.** Automatic installation supports Ubuntu 24.04+, Fedora 41+,
  Nobara 44+, Arch Linux, CachyOS, and Omarchy. On NixOS use an existing launcher
  with retained signed package evidence. Bazzite does not get the installer
  offer. On other architectures, see [Ghidra](#ghidra).

On Linux, setup checks the publisher signature and launcher digest before
installing the official package. Approved setup retains the archive, key and
metadata in `${XDG_CACHE_HOME:-$HOME/.cache}/rea/hopper-releases/` for offline
verification. To repair a damaged owned cache entry, rerun setup and review
the repair plan. An older installed build without retained evidence may need
an approved update when the feed only provides the current package.

REA starts its own private Xvfb display for the Linux demo. If the package is
installed but the provider is unavailable, check `hopper-demo-runtime` in
doctor. On Ubuntu, Hopper needs a shared Python library matching the system
interpreter. Approved setup can install the matching package. On a minimal
Ubuntu image with missing apt indexes, refresh them before rerunning setup.
On Arch or CachyOS, resolve a `zlib-ng-compat` package conflict before retrying.

If setup reports a failed Hopper download, read the request, URL and outcome
in `download`. A 404 or 410 points to a missing file. A timeout distinguishes
a stalled transfer from the whole-download deadline. If installation fails,
use the reported command and output to distinguish a dependency conflict
from an authorization problem. Approved client registrations and skills can
still complete when the optional Hopper install fails.

### Launcher paths and troubleshooting

Doctor checks standard Hopper application or launcher paths on the current
platform. On macOS it checks the standard system app before the app under
`~/Applications`. For Homebrew or another nonstandard install, use the
absolute launcher path reported by doctor:

```bash
export HOPPER_LAUNCHER_PATH=/absolute/path/to/Hopper
rea doctor --provider hopper --json
```

Run `rea setup` and restart the agent if its registration needs the new path.
On Linux, inspect the library dependencies of your installed Hopper launcher
if the file exists but won't start:

```sh
ldd /absolute/path/to/Hopper | grep 'not found'
```

If Hopper opens but REA never connects, check for a pending demo, license, or
loader dialog. Hopper's startup allowance defaults to 120 seconds. For a large
target, set `REA_HOPPER_STARTUP_TIMEOUT_MS` in REA's environment or update
`hopper.startup_timeout_ms` for the next MCP startup. Allow for the client's
tool-call deadline too. See
[analysis settings](../reference/limits-and-recovery.md#runtime-settings-through-mcp).

On macOS, check the reported reason before retrying:

- **Automation denied.** Under **Privacy & Security → Automation**, authorize
  the app macOS identifies as responsible. If the client disclaims responsibility
  and leaves the request attributed to its runtime, start REA from an
  authorizable client such as Claude Code or Terminal. A hardened app needs
  the Apple Events entitlement before macOS can prompt.
- **Launcher argument encoding.** Use launcher paths and loader arguments
  without double quotes, backslashes, or line breaks. A prepared image can
  still let Hopper open an executable with a quoted name.
- **Python unavailable.** Check `hopper-python` in doctor. If `PythonPath`
  points to a missing or incompatible library, quit Hopper and correct it:
  `defaults write <Hopper bundle identifier> PythonPath <path to the Python library>`.
  Match the library's architecture to Hopper's. Doctor can inspect the file.
  Verify startup to establish what Hopper actually loads. See
  [the Python startup report](https://github.com/morluto/rea/issues/7954).
- **Saved `.hop` database.** macOS Hopper won't start the REA bridge through
  its database-open route. Use the original executable. Only supported Linux
  demo launches can open a saved database.

REA opens its own Hopper document rather than attaching to a GUI document.
Linux reserves one demo application per user. If a competing session owns it,
use or close the named session before starting another. On macOS the
`Executing Python Script...` overlay can remain visible while the bridge is
connected. Use `close_binary` when finished. Export Evidence first if you need
it after ending the REA process.

On explicit close or target switch, REA closes its document. A normal MCP
shutdown leaves an ordinary macOS document open, while a document backed by a
prepared image closes with that image. The owned Linux demo stops on close.
If REA reports `cleanup_incomplete`, inspect the named resources and retry
`close_binary` on the same connection. If the matching bridge never becomes
available, inspect and close the reported Hopper document before ending that
connection.

For a universal Mach-O, Hopper receives the slice REA selected. Evidence
offsets refer to the original container. If selection is unresolved, use an
explicitly extracted thin image. To override the loader, set
`HOPPER_LOADER_ARGS_JSON` to an array of strings in REA's environment.
An empty array uses the derived arguments. See
[Hopper analysis behavior](../guides/native/native-investigation.md#hopper-analysis-behavior).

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

### Automatic setup

`rea setup --client codex` and `rea setup --client claude_code` prefer the
client's marketplace plugin for a new, provider-independent integration. This
also applies when choosing those clients in interactive setup. The plan shows
the exact marketplace and install commands, and requires the usual approval
before either command runs. After approval, setup rechecks plugin inventory; if
that state now needs different marketplace or install commands than the approved
plan showed, setup stops without running them and requires a fresh plan. Setup
verifies that the client reports `rea@rea` installed and enabled, and skips the
separate MCP registration and skill copy.
Rerunning setup leaves an enabled plugin installed without repeating the install,
including when setup discovers an existing Hopper installation automatically.
Codex clients without plugin commands retain direct setup, which can use REA's
selected Bun runtime without standalone Node. Codex support is checked first;
plugin setup checks for a supported standalone `node` on the selected client
PATH before installation and readiness checks, even when REA itself runs on Bun.
A missing or unsupported Node runtime stops plugin setup with installation
guidance; setup does not install or upgrade Node.
Claude Code's inventory command can migrate client settings, so setup defers that
command until approval. Its plan includes the inventory and conditional install
or enable commands even on reruns; an already enabled plugin needs no reinstall.
Preapproval failure reports also leave Claude's inventory untouched. Interrupting
a plugin command stops setup before subsequent client writes or readiness probes,
while retained child cleanup remains retryable. Windows client lookup uses the
selected PATH rather than implicitly running a same-named file in the project.
Lookup selects only native or batch launchers (`.exe`, `.com`, `.bat`, `.cmd`);
other PATHEXT scripts require their own interpreter and are skipped.
Inventories larger than the 64 KiB capture limit report that limit explicitly;
use the client plugin manager directly for those inventories.

Existing direct registrations remain direct. Older Codex clients without plugin
commands, explicitly selected provider environment settings, a Hopper installation plan,
`--skill=false`, `--skill-client`, or `--tool-families` retain direct setup.
These explicit direct paths do not invoke the plugin manager; remove an existing
REA plugin in the client before deliberately selecting a direct installation.
An unreadable plugin list or failed plugin installation stops with remediation
that retains a bounded excerpt of the command output and timeout or cleanup
details, including failures during installation readback;
setup never hides that failure by creating another MCP server. Resolve a plugin
from another source or scope in the client's plugin manager before rerunning.
Final plugin readiness checks are retained in `doctor.pluginChecks` in the setup
result. Failed checks also contribute their repair advice to `remediation`,
including a standalone Node runtime that disappears during installation.
For Claude Code versions without plugin commands, update the client or explicitly
choose direct setup with `--skill=false`.

Codex CLI and its desktop app must use the same Codex home for the installed
plugin to appear in both. Start a new chat after installation. In Claude Code,
restart or run `/reload-plugins`; local CLI plugins do not sync back to the
Claude chat/Cowork app. Account-level Claude plugins must be added through
Claude's supported app or organization flow. Claude Desktop's direct MCP
integration remains separate; setup does not change account-level plugins.

`rea setup --client cursor` keeps direct MCP registration and skill installation
by default. To opt in to a downloaded local plugin, use
`rea setup --client cursor --cursor-plugin` and approve its plan. It installs the exact `rea-agents` version running setup, with its
runtime dependencies and generated skill, under
`~/.cursor/plugins/local/rea/node_modules/rea-agents`. The local Cursor manifest
uses that release's shared plugin metadata and launches its bundled Node
bootstrap directly. Startup does not invoke npm or depend on an `npx` cache.
Setup uses an existing npm and supported standalone Node; it does not install
or upgrade either. Package lifecycle scripts are disabled during acquisition.

The plan shows the package, destination and registry before downloading. Setup
stages and verifies the package before publishing it, and writes no separate
Cursor MCP registration or skill copy. A matching installation is left in place
on reruns, including ordinary setup without `--cursor-plugin`, so dropping the
flag does not create a duplicate direct server. If a local plugin appears or
becomes unreadable while an ordinary direct setup plan awaits approval, setup
stops before registration and requires a fresh plan. If a direct registration
appears during a plugin download, setup stops before publishing the plugin and
requires a fresh plan. Existing direct integrations stay direct; foreign, edited, linked,
incomplete or differently versioned local plugin directories stop with
remediation and are preserved. Move an old local installation aside deliberately
before installing a different version. Interrupted downloads retain their owned
cleanup until the installer process has stopped. Ctrl-C awaits staging cleanup
before setup exits; failed cleanup stays owned for retry.
Mixed-client setup keeps Cursor's installer scope open through marketplace
commands and final checks, then joins installer cleanup before removing staging.
The setup cancellation signal also covers discovery, approval and final plugin
checks. An interrupt stops later command launches, registrations, skill copies
and plugin publication. An admitted host transaction settles before setup
reports cancellation, and retained cleanup is still awaited.
Cancellation diagnostics retain settled setup effects, including registration
rollback and backup paths, so repair instructions survive an interrupt.
Cursor readiness uses the same required MCP bootstrap files as the launcher;
an incomplete local runtime is preserved and reported for repair.

Restart Cursor or use Developer: Reload Window, then check Customize and MCP
settings. This is a local import, not an account-synced marketplace install.
Enterprise policy must permit local imports, and an installed marketplace plugin
of the same name takes precedence. Setup verifies the local package and
configuration, not Cursor's live policy or tool connection. See
[Cursor's local plugin instructions](https://cursor.com/docs/plugins#test-plugins-locally).
The released npm artifact must contain the shared plugin manifest, runtime,
icon and generated skill; a source change does not modify earlier npm releases.

Remove a plugin using its owning client, for example `codex plugin remove rea@rea`
or `claude plugin uninstall rea@rea --scope user`. For a local Cursor plugin,
move or remove its `~/.cursor/plugins/local/rea` directory after stopping Cursor.
`rea uninstall` manages direct
registrations and skill copies, not client-owned plugins.

### Manual plugin installation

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
configuration still follows the sections above. Use a plugin or a direct
registration for a client, not both, to avoid two `rea` servers.

`rea doctor` does not see plugin-owned state. Its client and skill checks read
only the registrations and skill locations that `rea setup` manages, so for a
plugin-only install `rea doctor --client <id>` and `rea doctor --skill` report
`missing` and recommend `rea setup`. Setup's plugin path checks the client
manager separately, and reports those clients under `doctor.scope.plugin_clients`.
Do not add a direct registration to repair a plugin-only install. Check the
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
