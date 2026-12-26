# Contributing to REA

REA welcomes focused bug fixes, documentation improvements, tests, and reverse-engineering workflows. For large contract or architecture changes, explain the intended scope and link the relevant issue or design discussion.

## Choosing a contribution

Explain the concrete problem, keep related corrections together, and report
verification and unavailable coverage. Contributions should justify their review
and maintenance cost. Keep cosmetic polish with useful fixes; confusing or
incorrect user instructions warrant standalone corrections. Collect other
cosmetic-only suggestions in an issue rather than separate PRs.

Finish or consolidate open work before starting more PRs. Agree on the scope
and sequence with a maintainer before opening a large series.

To fix a reproduced defect, use the [bug fix skill](.agents/skills/rea-bug-fix/SKILL.md)
to trace it to the boundary that owns it, prove it with an independent
regression, and remove what the fix supersedes.

To add a file format to artifact inspection, use the
[artifact format skill](.agents/skills/rea-artifact-format/SKILL.md) and the
[artifact format guide](docs/development/artifact-formats.md).

For provider wiring, start with
[`src/composition/binary.ts`](src/composition/binary.ts) for deep candidates and
the other `src/composition/` factories for tool services, including
[`gpu.ts`](src/composition/gpu.ts) and [`model.ts`](src/composition/model.ts).
Live Frida, Cutter, GDB and Rizin construction also uses shared composition
factories. Start with [capability declarations](src/composition/capabilityDeclarations.ts)
for catalog metadata and [service bindings](src/composition/capabilityServices.ts)
for construction, availability and cleanup.
Production factories construct fresh providers without starting engines or
acquiring targets; optional adapter failures must preserve successful peers. Run
`npm run verify:test-discovery` after adding or moving tests. Resolved import
boundaries are checked by `npm run verify:module-boundaries`, included in lint.
It also checks each top-level `src/` unit against its layer in
[`scripts/lib/module-layers.mjs`](scripts/lib/module-layers.mjs) (a new
directory must declare one) and against the counted outward, mutual,
cross-provider and past-entry imports in
`scripts/lib/module-layers.baseline.json`. Application, composition and the
adapters import a provider through the entry files it declares in that table.
A new entry file widens the provider's public surface. The baseline may only shrink: a
change that removes such imports lowers it with
`node scripts/verify-module-boundaries.mjs --shrink-layer-baseline`.

Before retiring an alias or facade, trace runtime registration, dynamic imports,
JavaScript verifiers, subprocess scripts, and packaged entrypoints as well as
TypeScript references. Tests may be the last consumers of a superseded internal
path; migrate their distinct assertions to the current production path before
removing it. Preserve validation, lazy loading, caller policy, and resource
acquisition and cleanup supplied by the old boundary. Published APIs, persisted
formats, and independently versioned bridges require an explicit compatibility
decision; an internal representation alone does not establish that obligation.
See [interpreting boundary facts once](docs/development/tool-design.md#interpret-boundary-facts-once)
for admission ownership and the distinction between repeated validation and
independent checks.

For analysis workflows and agent interfaces, follow the
[performance priorities](AGENTS.md#performance). Explain the selected output
scope, reuse/cache decisions, and relevant before/after measurements when these
costs change.
Use the [analysis optimization skill](.agents/skills/rea-analysis-optimization/SKILL.md)
to locate provider and shared-workflow bottlenecks, preserve Evidence, and
compare equivalent real tasks before claiming an improvement.

When adding or changing an MCP tool, follow the [tool design guide](docs/development/tool-design.md) and preserve the canonical contracts and generated catalog.
When adding or changing an admission ceiling, budget, or deadline, follow
[analysis settings, limits, and recovery](docs/reference/limits-and-recovery.md)
for the steps for adding a runtime setting and documenting recovery.

## Reporting issues

Use the issue form that fits the report and keep it concise. For bugs, include
the actual result, the shortest reproduction you ran, the tested version and
environment, and the smallest useful output, artifact, screenshot, or source
reference. Ground expected behavior in documentation, source, or a known-good
version when available. State observed impact and frequency; keep untested scope
and suspected causes explicit.

Incomplete reports and intermittent failures are welcome. If a narrative answer
or supporting evidence is unavailable, write `NOT_ENOUGH_INFO` and explain the
gap. Clearly label source-only findings and proposed checks; do not claim runtime
reproduction, measurements, or results you did not observe. A root-cause analysis or fix is not
required to report a problem. Documentation reports should identify the relevant
passage or missing guidance and explain the correction or confusion.
Use one issue per underlying problem. Add related symptoms and follow-up
evidence to the existing issue.

Feature and design proposals can start with a problem and desired outcome.
Examples, prior art, and measurements help when available; ideas without them
are welcome. Maintainers can investigate reports and help resolve open questions.

Issues receive routing labels from the selected area and recognized title prefix.
PRs receive labels from the Conventional Commit title, changed paths, and area
or provider labels on REA issues they close. The workflow adds matches on open,
edit, reopen, and PR updates. Maintainers can remove obsolete labels after a scope
change. Apply `needs fixture` when a sample or command is missing, and clear it
once supplied. Apply `false completeness` when analysis claims complete coverage
despite omitted input. Priority and CI controls stay with maintainers.

## Pull request ownership and readiness

AI-assisted contributions are welcome. Every PR must have a human owner who
takes responsibility for the complete change, including code, tests,
documentation, and claims produced with AI assistance. The PR author is the
owner unless another human is named in the PR and explicitly accepts ownership.
These requirements also apply to maintainer-authored PRs.

Before requesting maintainer review, the human owner must:

- Review the final diff and relevant existing code. Be able to explain the
  problem, the chosen approach, how it fits REA, and meaningful edge cases.
- Provide evidence that the change works. Summarize what was checked, the
  observed results, and meaningful gaps in the PR body. Use focused tests,
  representative CLI/MCP output, CI artifacts, screenshots, or other checks
  appropriate to the change. For fixes, show the original failure and why the
  regression coverage catches it when practical. Documentation-only changes
  can use source, link, or rendered-document checks. Label source-derived
  conclusions and proposed checks accurately; never report an unrun check as
  passing. Follow the [verification requirements](#development-feedback-and-pr-verification)
  for required checks and real-provider coverage.
- Complete the **Author readiness** declaration in the PR template, explicitly
  stating that the PR is ready for initial review, unless the PR author is
  exempt from the declaration as listed below.

Keep the PR description concise and current. Explain the problem, observable
outcome, approach, and useful evidence; link long logs or put them in optional
details. Address actionable automated review findings and explain disagreements.
Human ownership and review remain required when CI or an automated reviewer
reports success. Readiness requests maintainer review; it does not grant scope
approval, permission to merge, or a review date.

Pull request titles must match the Conventional Commits check in
[`.github/workflows/pr-title.yml`](.github/workflows/pr-title.yml):

```text
/^(?:feat|fix|docs|refactor|perf|test|build|ci|chore|revert)(?:\([a-z0-9._/-]+\))?!?: .+/u
```

For example, `feat: add historical source import` passes; the type `style` and
an uppercase scope fail.

Draft status is optional. Draft PRs may request early feedback with open questions
and incomplete checks. Agents preserve the current draft status unless asked to
change it; missing readiness declarations or later updates do not require a PR
to become a draft.

Leave the readiness declaration unchecked until the human owner has completed
it. The declaration records initial readiness; later pushes do not invalidate
it or require another human sign-off. AI agents must leave human declarations to
the human owner and must not attest to a human review on their behalf.

Maintainers review the **Author readiness** declaration in the PR body. PRs
authored by @morluto, @kaoru0822-kitauji, @N0zoM1z0, @gensokyo-dev,
@vincentkoc, or @mvanhorn are exempt from the declaration. Their human
ownership, review, and evidence responsibilities above still apply. Existing
PRs can copy the **Author readiness** section from the current template.

When an open PR may overlap another open change or a recently landed fix, note
the related PR, issue, or commit in the description or a comment as soon as the
overlap is known. Prefer one clear pointer over repeated status updates.

If an overlapping change merges while a PR awaits review, link that commit on
the open PR and state what remains useful. Rebase or otherwise align with the
current base when the remaining work is still wanted, narrow the PR to the
uncovered portion, or close it when the change is fully superseded, then update
the description and validation. Maintainers may also note the expected
disposition (rebase, narrow, or close) when they land or recognize an
overlapping fix.

Maintainers review the final diff, scope, and evidence before merging an
external contribution. For a fork PR, submit a GitHub approval on the current
head commit. The required PR title check also checks for that approval and
reruns when the PR is updated or its reviews change. Review each PR in a batch
on its own merits. Keep review pending when scope or validation needs work.
Close fully superseded PRs and link the replacement.

## Contribution scope

REA focuses on software structure, runtime behavior, and evidence through
general-purpose reverse-engineering workflows. Evaluate a proposal by its actual
capabilities, side effects, defaults, and complete workflow. A tool name or a
reference to vulnerability research, malware analysis, or CTFs does not determine
whether it belongs in REA.

Supported contributions include format inspection, ordinary archive and standard
compression extraction, disassembly, decompilation, cross-references, general
static deobfuscation, vulnerability analysis, and evidence reporting. Static
protection detection is distinct from defeating that protection. Security fixes
and isolated regression tests remain in scope.

Runtime investigation needs explicit boundaries. Launching or attaching to a
process, injecting instrumentation, running scripts, and changing memory or
registers require review of target selection, execution and mutation authority,
provenance, resource limits, cancellation, and cleanup. General Frida or debugger
support is not inherently read-only, and existing support does not authorize
every workflow built on it. General-purpose interfaces are not classified as
dedicated bypass workflows solely because caller-provided code could be misused;
their execution and mutation authority must still be reviewed.

REA does not integrate or officially distribute:

- Purpose-built workflows to defeat commercial packing or code-virtualization
  protections and automatically recover protected code.
- Anti-debugging or anti-instrumentation evasion, or DRM, license, anti-cheat, or
  access-control bypass workflows.
- Exploit or attack-payload automation, credential theft, covert persistence,
  unauthorized access, or bulk attack workflows.

These boundaries apply to first-party providers, adapters, plugins, bundled
scripts, defaults, examples, and documentation. Moving a capability into an
optional dependency or plugin does not exempt it. Review what the integration
exposes, including upstream defaults and raw-command or script execution paths.
Ordinary extraction and general static deobfuscation are not excluded merely
because the input is packed or obfuscated; assess added bypass or execution
behavior separately.

This is a product and maintenance boundary, not a judgment about a contributor's
intentions or a declaration that all excluded research is unlawful. Contributors
must have the rights and authorization needed for their work. A local-only design
or an "authorized use only" disclaimer does not establish containment or settle
legal and scope questions.

### Fail-closed integration

If scope fit, target or authorization boundaries, side effects, or the verification
needed to establish those boundaries remain materially unresolved, **do not merge,
enable, or include the capability in official packages or distributions**. Keep
the proposal pending, narrow it, or decline it. Record unknowns explicitly; do not
turn them into "none" or assumed safety. Passing CI, completed implementation,
upstream popularity, or silence from maintainers is not scope approval.

For a new provider or a capability involving target execution, injection,
mutation, or protection recovery, seek an explicit maintainer scope decision in
the linked issue or design discussion before substantial implementation intended
for integration. Small exploratory prototypes and draft PRs may help inform that
decision; they do not authorize integration. The decision must cover the final
proposed behavior; a scope expansion needs a new decision. Routine fixes and
documentation changes within existing boundaries do not need a separate advance
decision, but must not silently expand those boundaries.

### Starting a proposal

To open a feature request or design discussion, describe the problem and desired
outcome or decision. Short answers and the forms' "Not sure yet" options are
welcome. You do not need code, a complete design or test plan, legal analysis, or
private proof-of-authorization documents to start a discussion. Share what you
know and leave optional details blank when you need help.

Form selections guide triage; they are not proof of authorization or scope
approval. Unselected effects must not be treated as established absence.
Maintainers and implementers work together to resolve the following before
integration:

- The concrete analyst question, requested inputs and outputs, and why existing
  REA operations are insufficient.
- Why the workflow fits this scope, its non-goals, and any protection recovery,
  bypass, or attack automation it would expose.
- The selected targets and every execution, injection, mutation, network, or
  persistence effect, including behavior inherited from upstream tools.
- How the boundaries and outcome will be verified with self-owned or appropriately
  licensed samples; identify real CLI/MCP and provider coverage, cleanup and
  resource checks, and remaining unknowns. Do not publish private binaries,
  credentials, or sensitive target data; follow [SECURITY.md](SECURITY.md) for
  private vulnerability reports.

Mixed proposals should separate acceptable analysis capabilities from excluded
workflows so each can be decided independently. An issue may discuss unresolved
questions; opening an issue or PR does not authorize integration. This is a
maintainer integration gate, not a per-call confirmation requirement or a sandbox
guarantee.

## Development setup

Use the development toolchain pinned in `.nvmrc` and
`package.json#packageManager`. With POSIX `nvm`, run `nvm install` from the
checkout root to install and select the Node.js version in `.nvmrc`. If that
version is already installed, `nvm use` is enough.

On x86_64 and aarch64 Linux with Nix flakes enabled, run `nix develop` in
the checkout to select both pinned versions. Check the shell without changing
your system packages with `nix flake check -L`. To check just the shell's
tools and compile a native module against the pinned headers, run

```sh
system=$(nix eval --impure --raw --expr builtins.currentSystem)
nix build --no-link -L ".#checks.$system.toolchain" ".#checks.$system.native-addon"
```

The [Nix workflow](.github/workflows/nix.yml) runs on x86_64 and aarch64
Linux for pull requests that change the flake, its toolchain and dependency
pins, or the profile launcher. After checking the flake, each runner uses
`nix run .` and `nix run .#rea` offline. Both apps must report the package
version, and repeating setup with the named app must preserve the client
file written by the default app. The runner then boots the
[NixOS guest](docs/getting-started/installation.md#declarative-nixos-installation).

To check the Home Manager activation packages with REA disabled, enabled
and overridden, run

```sh
nix build --no-link -L --file nix/test-home-manager.nix
```

This also checks setup through the default user profile and a profile
under a custom `XDG_STATE_HOME`. Both launchers point to the same store
package. The saved command must follow the selected profile even when
setup runs again without `XDG_STATE_HOME`.

Add `vm` at the end of the command to run the activation test in a separate
offline NixOS guest. One user enables REA, runs
setup, disables REA and reactivates the original generation. The user then
switches to an override with different REA and Node store paths and back.
Each active generation must run the saved MCP command without rewriting
the client configuration.

A second user gets REA through the NixOS Home Manager module with
`home-manager.useUserPackages`. The saved MCP command must start REA
from that user's profile without relying on `PATH`. If a system copy is
also installed, the client must keep following the user's package.

Both checks use the same Home Manager pin, independent of the user-facing
flake. They leave your own Home Manager configuration untouched.

For other changes, run the workflow manually on the branch you want to check.

When updating Node.js, replace both Linux archive names and hashes in
`nix/node-archives.json` using the
release checksums for the version in `.nvmrc`. For each Linux arm64 and x64
tarball, convert its SHA-256 digest with
`nix hash convert --hash-algo sha256 --to sri <hex-digest>`. The portable
tests check both filenames against the pin. The flake verifies the files
when fetching them.
When updating npm, refresh `scripts/ci/npm-toolchain-integrity.json` from
the package's `dist.integrity`. Nix, web verification, and Termux use the
same npm archive pin. Verify both architectures before advertising a new
toolchain.

Run `nix fmt -- flake.nix nix/*.nix` from the checkout root to format
the Nix files with the version pinned by `flake.lock`. To check them
without writing, use `nix fmt -- --check flake.nix nix/*.nix`.
The same check runs in `nix flake check`.

The `development` flake check installs the locked npm dependencies in a
separate build directory. Once Nix has fetched the archives, npm runs
offline. The check verifies the installation against the original manifest
and lockfile, then runs Turbo, oxfmt, oxlint, tsrs and the Vitest test for
the Node.js archive pins. It uses the shell tools before any package build
can patch the native dependencies. To run just this check, use
`nix build --no-link -L .#checks.x86_64-linux.development` or replace
`x86_64-linux` with `aarch64-linux`.

The Nix shell points `node-gyp` at the matching local headers through
`npm_package_config_node_gyp_nodedir`. The `native-addon` flake check
compiles and loads a small Node-API module. The lockfile hook uses the same
headers and the pinned npm's `node-gyp`. When updating Nixpkgs, check the
hook's Node.js substitutions and the npm configuration key in
`nix/package.nix`. The installed REA package keeps the headers out of its
runtime dependencies.

Check `npm --version` against the `packageManager` pin. If the npm bundled with
your active nvm-managed Node.js differs, install the pinned npm into that
Node.js installation:

```bash
npm install --global "$(node -p 'require("./package.json").packageManager')"
```

If you use another version manager, select both pinned versions with that tool.
Installed-package runtime support is documented in
[installation](docs/getting-started/installation.md#start-setup).
Use Node.js and npm for source builds and verifier scripts; the installed
package's Bun runtime support does not extend to those development scripts.

```bash
npm ci --include=dev
npm run check:fast
```

`npm ci --include=dev` installs the exact dependencies, including development
dependencies even when npm would omit them, and prepares the Husky hooks
without building the project. Git hooks use the Node.js first on `PATH` where Git
runs, which `nvm use` in one terminal does not change for IDEs, Git clients or
agents. If your default Node.js is outside `package.json#engines`, Husky reads
`~/.config/husky/init.sh` before every hook in every repository that uses it,
so select each repository's `.nvmrc` version there rather than one fixed
version:

```sh
if [ -f .nvmrc ] && [ -s "${NVM_DIR:-$HOME/.nvm}/nvm.sh" ]; then
  export NVM_DIR="${NVM_DIR:-$HOME/.nvm}"
  . "$NVM_DIR/nvm.sh" --no-use
  nvm use --silent >/dev/null 2>&1 || true
fi
```

`nvm use` resolves full versions, major versions and aliases such as
`lts/*`. Repositories without an `.nvmrc`, or whose version is not installed,
keep the default Node.js.

Run `npm run build:cached` when you need the standalone
CLI or MCP server; it compiles the runtime and bundles the authored skill.
`npm run build` forces those tasks to rerun. On hosts where Turborepo does not
ship a binary (such as FreeBSD), run `npm run build:direct` instead; see
[FreeBSD and other non-Turborepo source checkouts](#freebsd-and-other-non-turborepo-source-checkouts).
None of these build commands generates test
catalogs, documentation projections, or managed verification evidence. Turbo
caches deterministic builds and static checks across Git worktrees. After a package, lockfile, or managed-skill version change, run
`npm run metadata:generate` before building.

Dependabot proposes updates for the npm lockfiles, website Python requirements,
and GitHub Actions. Review dependency changes and run the checks relevant to
their consumers. For dependencies maintained outside Dependabot, including
`third_party/` and the HTTP/3 lab's pinned requirements, the maintainer should
review upstream security advisories when updating or using them. Preserve source
and version provenance, update license notices when needed, and report which
verification was actually repeated. The lab requirements describe a recorded
environment; a dependency update does not verify the revised environment.

Commits that only move files or rewrite import paths are listed in
`.git-blame-ignore-revs`; run
`git config blame.ignoreRevsFile .git-blame-ignore-revs` once so `git blame`
attributes lines to the change that wrote them. Move files with `git mv` and
keep such a commit free of other edits.

Repository invariants, including layering, live in
[AGENTS.md](AGENTS.md#architecture-and-cleanup).

### Automated agent environments

ChatGPT/Codex development sessions use the same pinned toolchain and npm scripts
as contributor checkouts. Provision the versions in `.nvmrc` and
`package.json#packageManager` before `npm ci`; runtime compatibility alone does
not establish that the development toolchain matches.

In a disposable automation checkout that does not use Git hooks, the existing
prepare script supports skipping Husky installation. In a POSIX shell:

```bash
HUSKY=0 npm ci
npm run check:fast
```

In PowerShell, set `$env:HUSKY` to `"0"` for the installation and restore its
previous value afterward. Keep the normal hook-enabled `npm ci` for interactive
contributor checkouts. Skipping hook installation does not replace the checks
required in [PR verification](#development-feedback-and-pr-verification).

Install dependencies during the environment's network-enabled setup phase.
An offline session needs a completed install or an npm cache containing all
locked packages; `npm ci` cannot fetch missing packages without network access.
Report unavailable checks explicitly.

The README's `npx rea-agents setup` registers REA with an analysis client and can
change user configuration; it is not the development bootstrap. Source edits
do not require client registration, analysis-engine installation, credentials,
or target binaries. Build or prepare test artifacts only when the selected
workflow needs them, following the commands below and [testing](docs/testing.md#developer-commands).

### Windows source checkouts

The published npm package includes the Windows x64 native addon and its
manifest. A source checkout does not: `native/windows/build/` is ignored by
Git, and neither `npm ci` nor `npm run build:cached` (or `npm run build`)
produces `rea-windows-x64.node` or `manifest.json` in that directory.
Windows workflows and tests that require native controls need these artifacts;
this includes `run-exclusive` commands, which use the native Job Object to keep
the artifact lock until every command descendant has exited. Without the
artifacts, those controls are unavailable even after a successful runtime
build.

Follow the [Windows native build guide](native/windows/README.md#build) before
running those workflows from source. The artifact build requires Linux,
MinGW-w64, and `tar`. If the matching published addon supports the operations
you need, you can
[restore the verified artifact](native/windows/README.md#restore-the-artifact-in-a-source-checkout)
from npm. See that guide for artifact verification and the separate real Windows
verification prerequisites. Keep the generated addon and manifest uncommitted.

The general source suite (`npm run test:fast`, `npm run test:changed`, and
`npm run test:local`) runs on Linux in CI, and Windows CI runs a curated lane.
On a Windows checkout, some source tests fail because fixtures use POSIX paths,
`#!/bin/sh` tool stubs, or POSIX rename semantics. Tests that create symbolic
links also fail with `EPERM` unless Developer Mode is on or the shell is
elevated. Compare failures against the
base revision, or run the suite on Linux or WSL, before attributing them to a
change. The embedded-artifact parent-swap tests exercise the selected-path
replacement when the rename succeeds; if Windows refuses it while the admitted
file is open, they instead verify the refusal and cleanup. See
[testing](docs/development/testing.md#developer-commands) for command scopes
and lane selection.

`git submodule update --init --recursive` fails at the pinned Unblob submodule
on Windows and can leave later submodules unchecked out. Apply the
[Unblob checkout workaround](docs/guides/firmware/firmware-analysis.md#windows-submodule-checkout),
then rerun the command.

### FreeBSD and other non-Turborepo source checkouts

The pinned `turbo` package ships native binaries only for Linux, macOS, and
Windows (`x64` and `arm64`). On FreeBSD and other hosts without a Turborepo
binary, `npm run build:cached`, `npm run build`, and other Turbo-orchestrated
scripts exit with an error unless `TURBO_BINARY_PATH` points to a local binary.

Build from source without Turborepo using:

```bash
npm ci --include=dev
npm run build:direct
node scripts/rea.mjs --help
```

`npm run build:direct` checks lockfile freshness (`deps:check`) and runs
`metadata:check`, `compile`, and `artifacts:skills` under the same `artifacts`
lock that `build:cached` uses. It produces the same runtime and skill outputs
as `build:cached`:

- `dist/` — compiled runtime modules, `dist/mcp/main.js`,
  `dist/cli-runtime/*.js`, recorded catalog digests
  (`dist/contracts/catalog/recordedCatalogDigests.js`), recorded MCP catalog
  (`dist/mcp-catalog.json` and `dist/recordedMcpCatalog.js`), and recorded CLI
  command registrations (`dist/recordedCliCommandRegistrations.js`).
- `skills/reverse-engineer-anything/` — packaged skill instructions, pinned
  manifest metadata, and bundled references.

On FreeBSD, `scripts/run-typescript.mjs` selects the official `typescript`
compiler (which ships `freebsd-x64` and `freebsd-arm64` binaries), and
`rolldown` ships a native `freebsd-x64` binding for runtime bundling. FreeBSD
`arm64` bundling depends on upstream Rolldown support and has not been
verified on a live host.

Checks that run directly without Turborepo:

- `npm run deps:check` and `npm run metadata:check`
- `npm run typecheck`
- `npm run lint` and `npm run format:check` (`oxlint` and `oxfmt` ship
  `freebsd-x64` bindings)
- `npm run verify:architecture-guards`, `npm run verify:module-boundaries`,
  `npm run verify:test-discovery`, and `npm run scan:todos`
- `node scripts/generate-skill-metadata.mjs --check` (verifies `skills/`
  against the compiled `dist/` catalog)
- `npm run test:local -- PATH...`, `npm run test:fast`, and
  `npm run test:run -- PATH...` (runs Vitest directly against already-built
  `dist/` and `skills/` without invoking Turborepo)
- `npm run artifacts:product-catalog`, `npm run artifacts:managed-evidence`,
  `npm run artifacts:error-schema`, and `node scripts/check-doc-facts.mjs --built`
  (direct equivalent of the `docs:check` generated-artifact steps)

Checks that remain unavailable on FreeBSD without separate native binaries:

- Turbo-orchestrated aggregate scripts (`build:cached`, `build`, `check:fast`,
  `check`, `check:changed`, `check:pr`, `test:prepare`, `docs:check`, and
  `test:focused` for built test projects) unless `TURBO_BINARY_PATH` is set.
- `npm run lint:typed` (`oxlint-tsgolint` ships Linux, macOS, and Windows
  binaries only) and `npm run jscpd` (`jscpd` native packages ship Linux,
  macOS, and Windows binaries only).

This path covers source builds and CLI/MCP startup only; FreeBSD provider
support (such as Ghidra and Java process ownership) is tracked separately.

## Documentation website

The [documentation directory](docs/README.md) and
[authoring guide](docs/development/documentation.md) own document placement,
navigation, public links and
[documentation checks](docs/development/documentation.md#generated-ownership-and-checks).
The VitePress site uses the Markdown files in `docs/`. Run `npm run docs:dev`
for live editing and `npm run docs:preview` to serve an existing build at
`/rea/`. The `Documentation` CI job runs the documentation and rendered-route
checks; the manual VitePress workflow in `.github/workflows/pages.yml` builds
these guides for verification.

The product website in `website/public/` has a separate
[publishing workflow](website/README.md#synchronized-production-publishing) for
`rea.tools` and GitHub Pages.

### Translation corrections

README editions and website editions have separate translation sources:

- Find the language's `readme` path in the
  [language inventory](website/locales/languages.json) and edit that file.
  Locale codes and README suffixes can differ. Use the
  [English README](README.md) to check commands, requirements, and analysis claims.
- Edit `msgstr` values in `website/locales/<language>/messages.po` for website
  text. Follow the [website translation guide](website/locales/README.md) for
  the Python environment, catalog validation, and local preview. Preserve source
  strings, contexts, placeholders, commands, paths, and recorded evidence.

Before submitting a website translation, run the catalog and website checks in
that guide. Translated HTML in `website/_site/` is generated; edit the PO catalog
rather than the generated pages.

## Development feedback and PR verification

For routine merges, wait for the required checks to pass for the current PR
revision. Administrators retain an override for deliberate maintainer recovery.
If `main` is broken, prioritize a focused repair before updating affected PRs.

Select checks for the behavior changed. For a source edit:

```bash
npm run test:focused -- src/config.test.ts
npm run check:fast
```

`test:local` runs source tests without building. `check:changed` combines cached
static checks with source tests affected since the merge base with `origin/main`.
Import-graph selection can miss runtime registration, bridges, and generated data;
select relevant boundary tests explicitly. See [testing](docs/development/testing.md#developer-commands)
for commands, test placement, pruning, and real-provider prerequisites.

Before requesting review, run relevant tests and `npm run check`; add
`npm run docs:check` when contracts or generated metadata change. Record the
checks and unavailable coverage. CI owns the full deterministic suite and
coverage. `npm run check:pr` is an optional broad local suite for large changes or
CI diagnosis; it reuses build and static-check outputs while running the test
suite fresh, including the fast Python producer checks. Packaging/setup/distribution changes additionally require
`npm run verify:package` and `npm pack --dry-run`; provider changes require the
matching real-provider lane. State which host/provider workflows ran.

For CI/test correctness, drift, or performance investigations, use the
[`rea-ci-tests-audit` contributor skill](.agents/skills/rea-ci-tests-audit/SKILL.md).
It guides reproduction and comparable measurements before changing checks.

`docs:check` also runs the onboarding example consistency suite for README-only
changes.

Pre-commit formats and lints staged files; pre-push runs `check:fast`, and
`verify:advertised-schemas` when the branch changes non-test files under
`src/`.

### Generated files and command ownership

`docs:generate` prepares documentation and portable managed evidence;
`evidence:generate` prepares only the managed commitment and its runtime/skill
dependencies. The ignored outputs are `docs/public/product-catalog.json`,
`docs/verification/managed-conformance-*.json`, and `skills/`. Edit authored
skill instructions in `.agents/skills/reverse-engineer-anything/`, where Skills
can discover the public bundle directly from a clean checkout. `verify:package`
installs that bundle with Skills 1.9.0 using default repository-root discovery
and checks every installed file, alongside the packaged setup checks.
CI validates generated outputs and retains them as artifacts; do not commit
them. Reviewed source metadata, including
`src/generatedPackageMetadata.ts`, `docs/error-contract.schema.json` and
`docs/user-visible-errors.csv`, remains tracked and checked for freshness.

The packaged skill contains instructions and inventory metadata, not runtime
schema hashes. Its conformance commitment covers that exact bundle and portable
verification; it does not attest optional real-provider runs. Schema-only changes
should not alter that commitment. Doctor and `binary_session` expose runtime
schema identity.

Build/generation commands hold a SQLite transaction around the entire Turbo
graph, including cache restoration. `.cache/rea-command-locks/` databases identify
locks, not stale files; never remove them while commands run. POSIX cancellation
retains process-group ownership until settlement; Windows waits for completion.
Real-provider execution is uncached.

### Temporary files and diagnostics

Tests use `createTestTempDirectory` from `tests/fixtures/temporaryDirectory.ts`
for exact-path, awaited cleanup, including failures and timeouts. It registers
deletion with Vitest's `onTestFinished`; do not also add its result to a roots
array or an `afterEach` removal. `createTestWorkspace` from
`tests/support/workspace/workspaceFixture.ts` leaves cleanup with its caller,
which must await `removeTestWorkspace`. Keep explicit resource teardown before
directory deletion, using the case's `finally` or `afterEach`; Vitest runs
`afterEach` before `onTestFinished` and awaits finish hooks in reverse
registration order.
`npm run verify:test-temp-hygiene` runs the suite under a fresh `TMPDIR` and
rejects remaining REA-owned paths. It cannot detect duplicate deletion owners or
prove resource-close ordering. Never glob-clean shared `/tmp/rea-*` content.

`REA_LOG_LEVEL` selects `trace`, `debug`, `info`, `warn`, `error`, `fatal`, or
`silent`. Logs go to stderr: MCP defaults to `info`, and one-shot CLI logging
is opt-in, so stdout carries only protocol messages and command results.
Request arguments, bridge tokens, and environment data are redacted from
diagnostic logs.

## Real Hopper changes

Run `npm run verify:hopper` on a supported macOS host or
`npm run verify:hopper:linux` on the supported Linux demo runner. These build
native fixtures and verify the installed engine through CLI/MCP; package or
simulated-provider checks do not establish engine behavior. See
[real-toolchain verification](docs/development/testing.md#end-to-end-integration-and-golden-evidence)
for prerequisites and scope, and [Hopper setup](docs/getting-started/installation.md#hopper)
for supported hosts and unattended startup.

Use the default `build/conformance/manifest.json` unless explicitly verifying
another source-built manifest with `REA_HOPPER_CONFORMANCE_MANIFEST_PATH`.
Generated fixtures and manifests remain ignored.

## Maintainer release checklist

The [release guide](docs/development/releasing.md) owns the Release Please PR,
publication, the optional manual `release/VERSION` checkpoint, recovery and
[contributor-aware release notes](docs/development/releasing.md#contributor-aware-release-notes).
