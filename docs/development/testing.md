# Testing REA

Use the commands below for local checks. Choose a verification lane based on
the behavior you changed and the claim you need to support.

## Developer commands

Use source feedback while editing, explicit boundary checks for the changed
behavior, and complete CI evidence before merging. To diagnose a stalled run,
check [worker and subprocess limits](#worker-and-subprocess-limits) and
[test deadlines and waits](#test-deadlines-and-waits).

| Command                           | Scope                                                                                                                   |
| --------------------------------- | ----------------------------------------------------------------------------------------------------------------------- |
| `npm run test:local`              | Dirty source tests via the import graph, without build; explicit source paths run regardless of Git status              |
| `npm run test:focused -- PATH...` | Exact existing test files; compiled boundaries build first, and unmatched paths fail                                    |
| `npm run test:changed`            | Source tests affected since the merge base with `origin/main`, including committed and dirty changes                    |
| `npm run test:fast`               | All domain, service, adapter, composition, conformance, and evaluation tests without build                              |
| `npm run test:boundary`           | Boundary, CLI boundary, MCP boundary, process boundary, and process-global projects                                     |
| `npm run test:mcp`                | MCP boundary project                                                                                                    |
| `npm run test:acceptance`         | Complete compiled CLI and MCP acceptance workflows                                                                      |
| `npm run test:python`             | Python bridge and analysis-efficiency tests. Run `npm run build:cached` first to prepare the runtime.                   |
| `npm run test:watch`              | Dirty source tests in watch mode, without build                                                                         |
| `npm run test:watch:all`          | Changed tests from every project; builds at startup, so rebuild after production edits before relying on compiled tests |
| `npm run check:fast`              | Cached typecheck and lint, then the architecture guards and their counted baselines                                     |
| `npm run check:changed`           | Cached typecheck/lint and branch-related source feedback                                                                |
| `npm run check:pr`                | Opt-in deterministic test suite and generated-file checks                                                               |
| `npm run docs:check`              | Generated-document validation and fresh onboarding example consistency checks                                           |
| `npm run docs:build`              | Generate and build the VitePress site for local preview                                                                 |
| `npm run verify:docs:routes`      | Build the VitePress site and verify rendered local routes, anchors, images, and physical edit targets                   |

## Choose verification for the change

Use the [developer commands](#developer-commands) to run source tests, built
workflow tests, or documentation checks. For behavior changes, start with a
public CLI or MCP workflow. Use a production-boundary test if the full
workflow cannot isolate the behavior, or a producer golden for format facts.
See [what each test depth proves](#behavioral-depths).

- For engine behavior, run the matching
  [real-toolchain lane](#real-toolchain-verification-lanes). Record skipped
  cases and check target identity and cleanup.
- For client configuration or schema conversion, follow
  [client verification](client-verification.md). Report whether it used a
  live service or a controlled model.
- For ChatGPT Work builds and desktop-only reports, use the
  [manual desktop check](client-verification.md#check-a-desktop-release).
- For agent investigation quality, use
  [agent evaluation](#agent-evaluation-and-conformance-records) and review the
  transcript against the scenario assertions.

## Developer command details

### Run npm on Windows

If PowerShell blocks `npm.ps1`, use the installed `npm.cmd` launcher.

```powershell
npm.cmd run test:local -- src/config.test.ts
npm.cmd run check:fast
```

Keep the pinned Node.js and npm versions on `PATH`. This uses the Windows
command launcher with the current execution policy. Scripts that invoke
PowerShell remain subject to that policy.

### Check types and select test files

`typecheck` also checks the JavaScript verification scripts listed in
`tsconfig.scripts.json` (`checkJs`, with the main compiler options). Those
scripts import built modules through the package-private `#dist/*` alias, which
Node resolves to `./dist/*` at run time and the check resolves to `./src/*`, so a
domain signature change that breaks a listed script fails `check:fast` without a
build. The check uses a curated `files` list rather than an `include` glob.
To add a script, migrate literal built-module imports in it and its local
dependencies to `#dist/*`, move any sibling declaration types into the source
as JSDoc, and remove the redundant declaration file. Add the script to the
list, then run both typechecks and the typed-script declaration guard. Keep a
script excluded until its required types and transitive imports pass these
checks. Name tool results with the
`scripts/lib/mcp-verifier-results.mjs` typedefs (`ToolName`,
`VerifierOperationResult<N>`) so a result reads with its named contract's
type. `tests/support/analysis-efficiency/android-mapping-retention.mjs` stays
outside the check: it imports `dist` modules by path from a caller-selected
checkout at run time, so no import in this tree names their types.

The analysis-efficiency tests load compiled modules from `dist/process/`.
Rebuild after changing those modules. To run only the Python bridge tests
without a build, use `npm run test:python -- --bridge`. Neither phase needs
a real debugger or proxy.

The general source suite above runs on Linux in CI, and Windows CI runs a
curated lane ([Native platform baseline in CI](#native-platform-baseline-in-ci)).
A Windows source checkout can fail source tests for reasons unrelated to the
change, such as POSIX fixture paths, `#!/bin/sh` tool stubs, or POSIX rename
semantics. Compare failures against the base revision, or run the suite on
Linux or WSL, before attributing them to a change. See `CONTRIBUTING.md` →
Windows source checkouts.

The CI documentation lane runs `docs:check` and `verify:docs:routes` when the
change classifier selects documentation or its producing inputs. The manual
Documentation build runs `verify:docs:routes` with the same sparse checkout.
Both skip most tests, website media and translation catalogs. If a new numeric
limit witness or README check needs an excluded file, update the checkouts in
`.github/workflows/ci.yml` and `.github/workflows/pages.yml` and their fixture
in `tests/boundary/filesystem/ciRequiredLanes.test.ts` together. Follow the
[documentation authoring checks](documentation.md#generated-ownership-and-checks)
and verify external URLs and GitHub-rendered headings separately when editing
them.

For example:

```bash
npm run test:local -- src/config.test.ts
npm run test:focused -- tests/acceptance/applications/runtime.test.ts --dry-run
npm run test:focused -- tests/acceptance/applications/runtime.test.ts
npm run test:changed -- --base origin/main
npm run test:changed -- --dry-run
```

Pass exact repository-relative test file paths to `test:focused`. Each file
must belong to exactly one project in
[`scripts/lib/test-projects.mjs`](https://github.com/morluto/rea/blob/main/scripts/lib/test-projects.mjs).
If `test:focused` reports `No test project owns`, it stopped before building
or running tests. Check the include and exclude patterns for the intended
project and move the new file to a matching directory.

Use `--dry-run` to inspect the plan without building or running tests.

`npm run check:changed -- --base upstream/main --dry-run` still runs the
fast checks first, then prints the changed-test plan for the specified base
without running those tests.
For `test:focused`, check both `needsBuild` and `artifactTasks`. Source-only
selections skip the build. Selecting any boundary, acceptance or process-global
test sets `needsBuild` to `true`, so the runner prepares `artifacts:skills`
even when `artifactTasks` is empty. That list names tasks requested by specific
test files. For example, to see why a focused run prepares the product catalog,
inspect this plan for `artifacts:product-catalog`:

```bash
npm run test:focused -- tests/boundary/filesystem/documentationFacts.test.ts --dry-run
```

For `test:changed`, the plan also reports the merge base. A missing Git base
reports how to fetch it or select another revision.

Tests use Vitest concurrency and isolated workspaces. Commands do not hold a
broad test lock. Build and documentation writers retain checkout-local locks
for their shared output files. Explicit selections do not use `--changed` or
permit zero-test success.

Source typechecking needs no compiled runtime or generated test metadata.
The `compile` task emits JavaScript with the pinned TypeScript 7 compiler,
`--noCheck` and LF line endings on every standard build host. It still
reports syntax errors. Run `npm run typecheck` to check types, including tests
and scripts. The build alone does not check types. Termux keeps its separate
TypeScript 5.9 build because TypeScript 7 has no Android binary.

Typechecking and Frida binding verification use `scripts/run-typescript.mjs`.
The pinned tsrs package checks Linux x64/arm64 (GNU and musl) and macOS
x64/arm64. Windows and other hosts use the official TypeScript checker.
On NixOS, use `nix develop` for both installation and typechecking. The shell
sets `TSRS_BINARY` to the Linux checker from the npm lockfile, patched for
the Nix loader. Reenter the shell after updating tsrs. Turbo includes the
selected binary path in the typecheck cache key.
`scripts/run-turbo.mjs` resolves the checker before cache lookup. Only the
`typecheck` task hashes that identity. A missing binary or a raw Turbo
typecheck with a stale identity still fails.

The Linux Static checks job keeps incremental tsrs state in
`.cache/ci-typecheck/` alongside the static task snapshot. The Windows
typecheck job keeps TypeScript state in `.turbo/windows-typecheck/`.
Each compiler checks the application and scripts separately on a Turbo
miss and validates its previous state against the current project inputs.
Only successful trusted runs can save the caches. Remove
`REA_TSRS_TYPECHECK_CACHE` or `REA_WINDOWS_TYPECHECK_CACHE` from the
respective job to disable incremental checks. Local defaults and other
compiler commands are unchanged.

Development verifiers load their shared command, terminal and file owners from
source using Node's in-process TypeScript transformation. A single process-lifetime
loader handles this checkout's `src/` and `scripts/lib/` graphs, resolving missing
relative `.js`/`.mjs` imports to their `.ts`/`.mts` source. Existing JavaScript and
modules outside those roots keep native resolution and failures. Node's module
cache shares source identities within the verifier process; transformed output
is not cached across Node versions. Restart the verifier after source edits.
This avoids a cold-cache compiler subprocess surviving command cleanup; the
live process-lineage checks remain required.

The Rust compiler defaults to at most two checker threads. For `--noEmit` checks,
`--maxMemory 3G` also sets a soft memory target; emit builds do not use that target.
In project build mode (`--build` or `-b`), the launcher keeps the mode flag first
and supplies the checker-thread default.
Explicit compiler arguments can override the defaults. These controls do not
impose a process-family memory limit. Termux's explicit build, Stryker's compiler
API dependency, and independent fixture compiler oracles keep their existing
TypeScript versions.

`npm run build:cached` compiles the CLI/MCP runtime and its packaged skill.
On FreeBSD and other hosts without a Turborepo binary, `npm run build:direct`
runs the same `metadata:check`, `compile`, and `artifacts:skills` stages
directly without Turborepo; see
[FreeBSD and other non-Turborepo source checkouts](https://github.com/morluto/rea/blob/main/CONTRIBUTING.md#freebsd-and-other-non-turborepo-source-checkouts).
The build also records `dist/mcp-catalog.json` from the canonical SDK
registrations, including each tool's compact output advertisement, and binds
it to the runtime with its SHA-256 digest. Target-free stdio MCP startup with
the default catalog serves those recorded schemas without constructing
analysis validators. That includes a family limit (`REA_MCP_TOOL_FAMILIES`)
and `REA_MCP_OUTPUT_SCHEMA_PROFILE=compact` when the catalog contains
`compactOutputSchemas`. A compact profile whose recorded catalog has no
compact output schemas falls back to eager composition.
The internal catalog stores object roots for the SDK's result codec, preserves
non-object output schemas for legacy wrapping, and retains the complete
`binary_session` output schema for `rea mcp doctor`.
The first tool or guided-workflow request materializes the canonical runtime
on that same SDK server. It preserves the advertised schemas throughout
materialization. Initial-target, HTTP, and family-scoped hot/cold startup
use eager composition, as do source runs without recorded artifacts.
Compare memory both after discovery and after a completed request; report
diagnostic GC separately from normal resident memory.

Turbo's strict task environment preserves caller-selected `GOMAXPROCS`,
`GOMEMLIMIT`, and `UV_THREADPOOL_SIZE` for resource-constrained builds and
checks. These execution controls do not change artifact content, so changing
their values retains cache reuse. They control individual runtimes; monitor
the complete process family separately when enforcing a total memory budget.
`npm run test:prepare` also generates the product catalog and portable managed
evidence used by the complete suite. Focused tests prepare those extra outputs
only when their selected files consume them.
Documentation generation and managed conformance run through their separate
`docs:generate` and `evidence:generate` task graphs.

Changed selection can miss runtime registration, generated data, shell
entrypoints, bridges, or other relationships absent from the import graph.
An empty changed selection means no tests were selected, not verified
correctness. Select relevant boundary files and real-provider lanes explicitly.
Source projects also contain large capacity regressions; `test:fast` promises
no compiled-runtime prerequisite, not a fixed time budget.

`npm run lint` prints errors and a warning summary; `npm run jscpd` prints
duplication statistics. Complete reports remain in `.cache/static-checks/`.
To check the installed version or see the available options without scanning,
run `npm run jscpd -- --version` or `npm run lint:typed -- --help`. Neither
command creates or refreshes a report; an existing report is from the last scan.
The fast gate uploads them as `static-check-reports`. Full qualification
uploads duplication diagnostics from the deep job as
`static-deep-check-reports`, including after that gate fails. On reruns, both
artifact names end in `-attempt-N`, where `N` is the workflow run attempt.
Task-graph recording runs `check:ci:fast:tasks` and `check:ci:deep:tasks`
without the artifacts lock, so it can record hashes while `check:pr` or
`check:test` already holds that lock. The CI jobs still run the locked
`check:ci:fast` and `check:ci:deep:job` commands.
The cached check commands run `lint:checks` and `verify:module-boundaries`
as separate Turbo tasks. Changes under `tests/` still invalidate lint
diagnostics, while the module graph can be reused when its source files,
checker, package inputs and baseline match. Tests under `src/` belong to
both checks. Use `npm run lint` to run both directly without the cache.
Use `npm run lint:details` or `npm run jscpd:details` for all console diagnostics.
Use `npm run jscpd -- --list` to list supported formats without replacing the
last report. Use `--semantic-models` instead for the model list, or `--debug`
for the merged configuration. To scan a directory named `--list` instead, use
`npm run jscpd -- -- --list`: npm consumes the first `--`, and jscpd treats
everything after the second as a path.
Both duplicate commands scan production and test code using the limit in
[`.jscpd.json`](https://github.com/morluto/rea/blob/main/.jscpd.json).
The summary commands preserve checker failures and restore reports from cached
static tasks. Both lint caches include the website, documentation configuration,
and experiment code scanned by the checker; a regression compares the actual
lint inventory with Turbo's resolved inputs.

Static checks locate candidates; they do not establish semantic ownership.
`jscpd` finds token clones, and Knip counts test references as uses. Module
boundaries and architecture guards enforce their declared import and source
rules. Passing them does not prove that two parsers agree, a wrapper is still
needed at runtime, or cleanup has one owner.

The lint gate treats `no-async-promise-executor`, `no-unreachable`, and
`no-unsafe-optional-chaining` as errors. These catch lost async executor failures,
dead code, and unsafe uses of optional-chain results. `no-unsafe-finally` remains
a warning because cleanup paths can deliberately throw aggregated failures;
review whether they preserve the primary failure. Two local rules
cover narrower observed failures: `rea/no-buffer-deep-equality` flags Vitest
deep comparisons of Buffers from recognized constructors and file reads,
including simple `const` aliases; `rea/cancellation-cause` requires an explicit
cause when a directly checked caller `AbortSignal` is converted to an
`AnalysisCancelledError`. The rules do not infer arbitrary Buffer types,
follow indirect cancellation helpers, or prove that an explicit cause equals
the caller's reason. Keep focused boundary and lifecycle tests for those facts.

Build a cancellation with `cancelledBy` from `src/domain/analysisErrorCore.ts`.
Its reason argument is required: an aborted `AbortSignal`, an earlier
`AnalysisCancelledError`, a `carriedReason(...)` recovered from an inner
failure, or an `OwnerCancellation` when REA itself closed the work's owner. The
architecture guard rejects a direct `new AnalysisCancelledError(` outside that
module. No file is allowed one, so this guard has no baseline file; a guard
without one allows zero copies. Other counted guards still list the files that
keep copies, with their counts; a file may not exceed its count, and after
removing copies run `node scripts/verify/architecture-guards.mjs --shrink-baselines`
to lower it. Each counted guard keeps its baseline in its own
`scripts/verify/baselines/<guard-key>.json`, with paths sorted by code unit, so
changes to different guards never edit the same file. Resolve a conflict in one
of these files by keeping both sides' entries (the higher count where they
differ) and rerunning `--shrink-baselines`.

`rea/no-evidence-json-preadmission` rejects direct generic JSON parses in
`createEvidence` payload expressions; it does not analyze intermediate values.
`rea/no-positional-tool-contract` rejects catalog indices used to select
operation names, schemas or types; display-only selection remains allowed.
`rea/no-fixture-root-cleanup` follows `const` fixture-root aliases into teardown
deletion; mutable bindings and mixed root arrays remain outside its scope.
`rea/project-wait-deadline` resolves Vitest's `vi` and `expect` bindings,
including aliases and namespace imports; a shadowed local or a fixture method
with the same name is not reported.

`rea/no-shared-module-mock` resolves Vitest import bindings before rejecting
module mocks in projects without per-file isolation. The test-project definitions
own isolation for Vitest and lint; the executable gate checks the resolved policy
and runs the same collector. Aliases and namespace imports count; comments,
shadowed locals, ordinary methods and `spyOn` do not. Negative CLI probes use an
external temporary project so concurrent repository checks cannot discover them.

Focused `.only` declarations, broken assertion promise chains, and unused disable
directives are errors. `vitest/valid-expect` warns (`maxArgs: 2`) because valid stored and
collected assertions can be awaited later. `import/no-duplicates` warns with
`preferInline: false`.

`no-useless-escape` keeps intentional `\-` regex escapes. Source regexes need
no escaping for clients: the presentation re-emits every advertised pattern in
the portable grammar (`src/contracts/portablePattern.ts`).

Fast lint stays syntax-based. `npm run lint:typed` defaults to the locked
`oxlint-tsgolint` executable and honors an explicit `OXLINT_TSGOLINT_PATH`.
It records native plus typed diagnostics in
`.cache/static-checks/typed-oxlint.json`. Production `src` treats
`no-misused-promises` as an error; tests/fixtures warn. `no-floating-promises` is
an error throughout the lint inventory. `return-await` is an error in
error-handling scopes so asynchronous completion stays inside its catch or
cleanup boundary. Exhaustiveness is an error when a union member has neither a
case nor a default. Intentional defaults count as handling the remaining union;
new members covered by those defaults therefore require behavioral review.

Two HTTP/3 source-test files allow the runner-owned `node:test` registration API;
ordinary unowned promises in those files still fail. The authored code-split
recovery input is exempt from floating-promise policy because it is analysis
input, rather than application orchestration. Preserve framework-owned callbacks
such as an awaited `Promise.finally`; inspect the actual completion owner before
changing a callback solely to satisfy its declared `void` return type.

`npm run knip:production` writes advisory candidates to
`.cache/static-checks/production-reachability.json`; execution/report errors fail.
Ordinary Knip remains. `check`, `check:pr`, and `check:ci:deep` run reachability
then full typed lint sequentially after cached work. Fast PR Static checks
report typed diagnostics for changed JavaScript and TypeScript files. They use
full typed lint if the changed file list exceeds the CI output budget. Typed
lint builds the project type graph in both modes. Its default Go settings are
`GOMAXPROCS=1` and `GOMEMLIMIT=1024MiB`. Caller-selected settings take precedence.
On GitHub Actions, linting an explicit list of changed files defaults to
`GOMAXPROCS=2` and `GOMEMLIMIT=3GiB`. An oversized list falls back to full
typed lint with the original single worker and 1 GiB target. The deep static
CI step uses `GOMAXPROCS=2` and `GOMEMLIMIT=9GiB`.
These settings leave the TypeScript project scope unchanged. The Go memory
target is soft. Measure the complete process family's memory when enforcing
a host budget.

Routine iterations and rebases need focused regressions and relevant checks.
Follow the [contributor checks](https://github.com/morluto/rea/blob/main/CONTRIBUTING.md#development-feedback-and-pr-verification)
before handing off a PR. Use `check:pr` for broad changes or CI diagnosis.
Architecture guards run in `check`, `check:fast`, and `check:ci:deep`.
In CI, the required fast static job runs the guards before installing
dependencies, including on full runs.
The standalone test-discovery check runs in `check:ci:deep`.

Vitest projects use up to two workers, bounded by host parallelism. GitHub
Actions jobs own their runner and use up to four; see
[test deadlines](#test-deadlines-and-waits) for how deadlines scale there.
`process-boundary` runs later with serial files because process-tree sampling
shares host resources. Acceptance and process-global cases use isolated forks
without serial scheduling. Pure domain/service, composition, conformance,
evaluation, CLI boundary, and MCP boundary projects share module graphs. Their
tests avoid process-global state and keep resource cleanup test-scoped. Source
projects run those shared graphs in forked workers, so each worker owns its own
heap and no single process holds the whole lane. Each
MCP session still owns its resources, and CLI cases retain fresh command
instances or subprocesses. Fixtures using `vi.mock` or `vi.doMock` need an
isolated project. CLI/MCP fixtures normally live in `tests/process-global/`.
When a path must stay, assign it explicitly in `scripts/lib/test-projects.mjs`,
exclude it from its shared owner, and preserve its source/built group.
Product catalog verification stays with the
isolated filesystem boundary tests because it loads both source and compiled
module graphs. Adapter, other boundary, acceptance, and process-global projects
retain per-file isolation. See `vitest.config.ts` for current settings.

Inject producer faults through scoped dependencies in shared workers: a module
mock cannot replace a consumer that was imported earlier. Check these tests
with the consumer preloaded as well as alone. For simulated protocol traces,
use an acknowledged event barrier before asserting complete observations;
a zero-duration capture does not guarantee queued events have arrived.

Place faults at the semantic boundary under test: the selected read, EOF, hash
completion, or cleanup attempt. Global call ordinals can shift during setup or
refactoring without reaching that phase. For controlled asynchronous gates, use
`awaitAcknowledgement` from `tests/fixtures/lifecycleAcknowledgement.ts` to race
the acknowledgement against triggering-operation settlement and a bounded
deadline. Register release gates before launch, then release and join launched
work in `finally` before restoring mocks, even when the barrier fails.

Focused contract tests should import the named contract family they exercise;
reserve the full tool catalog for catalog-wide assertions. Resolve contracts by
operation name rather than array position.

Check advertised schemas after SDK conversion for every supported schema
profile. Meta-schema validity does not establish client acceptance or useful
rendered declarations. `src/contracts/advertisedDialect.ts` owns the portable
advertised dialect: the keyword allowlist, size and depth limits, and the regex
grammar that compiles in V8, Python, RE2 and Rust. `advertisedDialect.test.ts`
lists every output and catalog profile combination and requires zero dialect
violations; there is no baseline, so a construct outside the dialect fails the
test by name. The packaged catalog check applies the same rule to the default
profiles.
Advertised patterns, input and output, are enforced at zero:
`portablePattern.ts` re-emits each one exactly, widens it, or omits it, and the
presentation drops any enclosing `not` or `if` and turns `oneOf` into `anyOf`
when a pattern widens. `portablePattern.test.ts` pins the same acceptance of
BMP strings in V8's plain, `u` and `v` modes. Python, Go and Rust read code
points as `u` does; Python's `$` also matches before a final newline, which
only widens. A client compiling without `u` may still reject one astral
character where a wildcard, shorthand or negated class must match it (for
example `^[\S]$`); `PortablePatternProjection` documents this accepted
limitation. Canonical rejection checks stay on the canonical parser, but
parity between the advertisement and runtime is asserted against the served
`tools/list` (`tests/fixtures/servedToolCatalog.ts`), never a contract
registered on a bare SDK server. `servedSchemaParity.test.ts` derives a
violating value for every constrained field of every contract example, plus a
seeded property over generated strings, and requires the served schema to
reject it or the served description to name the rule. Its known gaps are listed
by root cause, and an entry that stops matching fails the test. Probe actual
client renderers when changing schema representations.

The grammar rules are not evidence that an engine accepts a pattern.
`npm run verify:advertised-schemas` lists tools from the built package's stdio
entry in every input, output and catalog profile, then compiles each distinct
advertised regular expression (`pattern` values and `patternProperties` keys)
with the engines clients run: V8 (plain, `u`, `v`), Go `regexp` (RE2), C++
RE2, Python `re`, and Rust `regex` and `fancy-regex` through the Rust
`jsonschema` crate. A refusal names the engine, its error, and each tool,
schema path and profile that advertises the pattern. Go is the host
toolchain, run with `GOTOOLCHAIN=local` so it is never downloaded. The other
engines are pinned, hash-checked wheels listed in
`scripts/verify/advertised-schemas/requirements.txt`; nothing installs them on
a developer machine. To check them locally, install that file into a virtual
environment with `pip install --require-hashes -r` and set
`REA_SCHEMA_ENGINES_PYTHON` to its interpreter. A missing engine is reported
as not verified rather than passed; `REA_REQUIRE_SCHEMA_ENGINES=1` turns it
into a failure. CI's build job sets it after uploading the build, using the
runner's Go and a virtual environment cached by the requirements file's
digest. Fast PRs skip these engines for test files excluded from the build
and for [selected tests and helpers](../testing-lanes.md#native-platform-baseline-in-ci).
The pre-push hook runs the
check, after a cached build, when the branch changes non-test files under
`src/`, and refuses the push while the regenerated summaries are uncommitted.
`--package-root=DIR` lists
an installed package instead of the checkout's build; the release guide uses
it to [check the qualified archive](releasing.md#check-the-packed-catalog-with-client-engines).

The same run compares the listings with the per-tool summaries in
`scripts/verify/advertised-schemas/tools/`: each file records one tool's
schema digest per input or output profile and the patterns its schemas
advertise. A difference fails the check and prints aggregated lines such as
`119 tool schemas gained pattern /…/`, so a change that reaches many tools at
once is visible in review, followed by the expected contents of every missing
or stale file. Commit those contents with the schema change, or regenerate
them with `npm run verify:advertised-schemas -- --update-summary`, which also
deletes the files of removed tools. A PR that adds a tool adds only its own
file, so PRs adding different tools do not conflict. Absolute local paths
advertise the host's pattern, so the summaries record the POSIX advertisement
and Windows hosts skip the comparison.

The same run builds a validator for every distinct advertised input and output
schema with the Rust `jsonschema` crate's defaults, which check the declared
draft's meta-schema and formats and compile every subschema, as a Rust client
using that crate does. `--complete` adds Python `jsonschema`'s
`check_schema`, which `jsonschema.validate` runs before validating a
structured result in Python clients; it takes several seconds, so CI runs it
only in full qualification. Ajv
strict mode is not part of the check: it rejects authoring constructs such as
unknown formats that no supported client has been seen to refuse, and Ajv's
default meta-schema validation already runs in the package verifier. Clients
whose validators cannot run here keep their documented rejections as rules in
`advertisedDialect.ts`, each citing its report: the keyword allowlist and type
rules encode Gemini's function-declaration subset, and the root-shape rule the
Anthropic and OpenAI function-calling root. OpenAI strict mode (`strict: true`)
is not covered: it requires every property to be required, which REA's
optional inputs do not meet, and REA does not claim strict-mode support.

### Worker and subprocess limits

The reused CLI boundary workers cap V8 old space at 1024 MiB, with or without
coverage. Loading the shared source/contract graph takes about 350 MiB. In one
worker that ran all 281 files, the heap settled at 600 to 800 MiB and peaked at
903 MiB. JavaScript analysis started inside a worker may only use that worker's
free heap, so the former 512 MiB cap made such cases fail or crash depending on
which files ran before them. This is a
measured capacity control, not a suite-wide speedup claim. The worker count
remains bounded, and spawned REA processes retain their own heap settings.
Coverage enablement still controls instrumentation, test deadlines and coverage
thresholds; explicitly disabling it or selecting only a provider does not enable
instrumentation.

Vitest worker limits do not bound subprocesses launched within a test. Bound
those batches separately so repeated CLI validation cannot oversubscribe the
runner. Preserve simultaneous launches where concurrency is itself under test.

On macOS, the first launch of a newly written executable waits for a host-wide
check that handles one file at a time (about 150 ms each; 50 fresh stubs
launched together took 9 s). A stub written per test therefore waits behind
every other test's stubs, inside whichever production deadline first runs it.
Write per-test shell stubs with `writeShellStub` from
`tests/fixtures/shellStub.ts`: each one is a hard link to a dispatcher the test
process has already launched, so no stub pays that wait.

Coordinate expensive checks across agents sharing a host. If a test unexpectedly
consumes heavy CPU, stop its owned process family, retain its log and revision,
and profile a bounded representative case before retrying. Separate production
work from fixture generation, schema compilation, subprocess startup and cleanup.
Choose elapsed, CPU and process-family memory limits before the run; a worker
count or test timeout alone does not enforce those limits.

Keep capacity fixtures intact when diagnosing a test failure. For byte equality
of large buffers, use `Buffer.equals` or `Buffer.compare`; a generic structural
diff can allocate far more than the production operation.

Remove demonstrated repeated work while preserving distinct assertions and
resource ownership. Share immutable fixture preparation where safe; keep fresh
sessions when lifecycle or concurrency is the behavior under test. Compare the
same completed workload before and after, report cache state and measurement
limits, and record interrupted runs separately from passes. Increasing a timeout
does not explain a CPU regression.

### Test deadlines and waits

First identify what timed out. `vitest.config.ts` uses the base deadlines in
`tests/support/testDeadlines.ts`. Tests and hooks get 30 seconds in source
projects and 120 seconds in built projects. Coverage and GitHub Actions
(`GITHUB_ACTIONS=true`) each double the deadlines. Both together multiply
them by four.

For a bounded workload that needs longer, use `{ tags: ["long-running"] }`
on a test or suite, or `// @module-tag long-running` for a file. Tagged tests
get 300 seconds before scaling. Do not add per-test timeouts to fit a slow
host. Derive an explicit deadline only when a test must outlive an operation
whose timeout diagnostics it checks.

Waits and child processes reserve 10% of the deadline or 5 seconds, whichever
is greater, to report a failure. Consider a local source test tagged
`long-running` with coverage off.

- `expect.poll` uses the project deadline, giving it 25 seconds.
- `waitFor` from `tests/support/testWait.ts` uses the tagged test's deadline,
  giving it 270 seconds. Fixture waits such as `awaitAcknowledgement` use the
  same default. Outside a running test, the helper uses the unscaled source
  deadline, giving it 25 seconds after the reserve.
- `processes.run` in `processTest` gives a child 270 seconds minus time
  already spent in the test, with a minimum of 1 second. The registry
  reports a timeout with the child's captured output. This also applies
  when `cli.run` starts a fresh child. Pass `timeoutMs` only when testing
  the child's own deadline.

A wait started late can outlast the test. Use the project's `waitFor` helper
instead of `vi.waitFor`. When waiting for an event with `once` from
`node:events`, import `testWaitDeadline` from `tests/support/testWait.ts`
and use `AbortSignal.timeout(testWaitDeadline())` if the wait needs a deadline. The
`rea/project-wait-deadline` rule rejects `vi.waitFor`, explicit poll timeouts
and fixed numeric abort deadlines on these event waits.

Deadlines detect hangs. To test prompt cancellation, require it to finish
before releasing the gate that would otherwise let the operation complete.
When speed itself matters, assert elapsed time against the required limit.

### Build locks, compile caches and shared processes

Build/documentation writers hold checkout-local output locks. Tests do not
hold a broad command lock; `check:pr` finishes tests before document validation.
Turbo caches deterministic preparation and static checks, but `test:run` always
executes. Repository files do not fully describe installed tool contents or host
state. A previous test pass therefore cannot replace current validation, even
when the source tree is unchanged. `check:pr` also runs the fast Python producer
suite. Fast CI runs it from the selected Python job after installing dependencies
and preparing the compiled runtime; full qualification runs it from the deep
static job. These producer tests do not establish real LLDB engine coverage.

Vitest's persistent compile cache remains disabled. In complete fast CI runs
and portable selections split across multiple shards, `cliTest` and the local
stdio MCP fixtures reuse a temporary Node compile cache across workers in
the same job. Single-shard selections keep their private fixture defaults.
The job owns cleanup of its shared cache. Outside Actions, without
an absolute cache path, or when the worker requests coverage or disables caching,
standalone MCP fixtures omit the default cache. In those cases, `cliTest` uses
a private cache and removes it after test-scoped processes finish.
Explicit child settings take precedence. Children requesting `NODE_V8_COVERAGE`
skip the fixture cache. Vitest excludes these subprocesses from aggregate
coverage. Cold-start import checks launch independently without this fixture
cache.

`analyzeJavaScriptDirectory` stdio MCP cases in one `cliTest` file share one
server and that compile cache. The first case pays startup; later cases reuse
the process. File teardown waits for startup still in flight, closes a server
registered during that wait, and does not open a server after close. A failed
handshake stays the caller error when its cleanup also fails, including a
rejection without a reason. That cleanup stays owned until a later close or
call releases it. Another server does not open while the cleanup remains, and
a cleanup that already succeeded is not run again. Pass
`mcpCall` when a case needs its own server, environment, or lifecycle. CLI
cases for that helper share one compiled CLI process per child environment.
The first case pays process startup; later cases reuse the loaded runtime.
The process restarts when the environment changes, after 32 commands, or when
the worker reports a resident set of at least 1 GiB. A fatal worker failure
or a broken session frame retires that process and waits for it to exit before
the next command starts.
In a `cliTest` file, `cli.run` uses that shared process when it reports the
command exactly as a fresh `rea` process would. Both run the same one-shot
owner (`src/cliOneShot.ts`), and the shared process presents the launcher's
entrypoint. A command starts a fresh process instead when it supplies stdin or
an explicit deadline, enters MCP or the MCP doctor (which the launcher routes
first), sets `NODE_OPTIONS`, or enables logging, which writes outside the
per-command capture. Pass `freshProcess: true` for process-level facts such as
startup, signals, or exit, and keep one fresh check beside reused cases where
dispatch itself is under test. `createTestCli` drivers always start a fresh
process. File teardown stops the shared CLI process, including startup still in
flight, and does not open another after close.
`exportedFunctionBindingsCli.test.ts` uses the shared compiled CLI session for
its file and compares its JSON command results with the MCP session. It selects
20-second startup and command deadlines; other callers retain their existing
deadline behavior. Retired processes stay owned until exit, block replacement,
and remain available for a later close to retry after failed termination.
Shared session cleanup closes stdin so the worker can release JavaScript
resources, waits the bounded grace, then escalates to SIGTERM and SIGKILL only
if needed. Confirmed exit succeeds; an unconfirmed exit reports cleanup failure.
When startup or a command fails and cleanup also fails, the reported aggregate
retains both failures and the original failure as its cause.
`applicationWorkflowCli.test.ts` keeps one compiled CLI process for its JSON
commands, including a non-zero status whose stdout is still a JSON document,
and closes that process after the file.

The package verifier shares a temporary Node compile cache across fresh
installed CLI processes from discovery through setup and uninstall. Installation,
update, MCP startup measurements and extracted plugin checks keep their original
environments. The verifier respects an explicit `NODE_COMPILE_CACHE` and skips
its own cache when `NODE_V8_COVERAGE` is set or `NODE_DISABLE_COMPILE_CACHE=1`.
Workspace cleanup removes the temporary cache after the processes exit.

The Apple artifact verifier step shares a job-temporary bytecode cache among
its fresh CLI/MCP children via `REA_ARTIFACT_NODE_COMPILE_CACHE`. The artifact
helper maps this setting to child `NODE_COMPILE_CACHE`; npm, Turbo, and nested
Vitest runs do not inherit that setting. Explicit `NODE_COMPILE_CACHE` takes
precedence, and coverage collection or `NODE_DISABLE_COMPILE_CACHE=1` disables
the helper's cache. The cache is discarded with the CI job.

To evaluate persistent compile caching for repeated local runs, opt in for both
cold and warm measurements with an isolated cache:

```bash
NODE_COMPILE_CACHE=.cache/node-compile npm test
```

Do not report the warm result as a cold-suite improvement, and do not enable
the cache in coverage or benchmark CI without first showing that its
instrumentation remains equivalent.

### Verifier scripts

Start compilers, linkers, `readelf`, and REA commands through
`createVerifierCommands()` in `scripts/lib/verify-commands.mjs`. Create the
owner before discovering or starting tools. Use `requireLaneToolchain` for
toolchain probes before workspace creation. Direct `spawn` or `execFile` calls
bypass that owner.

Pass the deadline to `exec` as `timeout` in milliseconds. Omitting it or using
`0` leaves caller cancellation in effect. On timeout or close, the owner
cleans up the POSIX process family or Windows job. Incomplete cleanup stays
registered for retry.

Bracket the run with `createVerifierRun()` and `completeVerifierRun()` from
`scripts/lib/verifier-run.mjs`. Close the command owner before asserting
lineage with `assertVerifierCleanupComplete`. The assertion requires
`verified` status and an empty list of live owned descendants. On Windows the
lineage check is unavailable, and provider jobs use their native owners.

For an example, see `scripts/verify-real-ghidra-ppc64.mjs`. It closes the
shared command owner with `workspaceFixture.closeEarly` and retains its
workspace when the run, close, or lineage check fails.

### Snapshot rollback fixture controls

Run `npm run --silent verify:rollback-fixture` on macOS or Linux with the
pinned Node.js version. It writes a JSON manifest to stdout after fixture
cleanup. Redirect stdout to a location outside the fixture when keeping the
manifest.

The control checks one declared marker file and one owned process before and
after teardown. It checks the same captured process identity both times and
reports an unknown state when inspection cannot establish whether that
process is present. A passing result requires both resources to be present
before teardown and absent afterward, plus an observed OS build.

The manifest records the build source and version in `os.build`. A blank
response leaves `os.build.value` null and adds `os_build` to `unknowns`. The
manifest still reports the file and process checks. Its
`local_fixture_cleanup` scope leaves the snapshot ID and guest permission,
Keychain, quarantine, and credential results unknown. Guest rollback
qualification needs two restores of the declared snapshot and observations
of those fixture states after each restore.

## CodeQL production scope

[The production configuration](https://github.com/morluto/rea/blob/main/.github/codeql/production.yml) excludes
`tests/`, `scripts/fixtures/`, `*.test.*`, `*.fixture.*`, `test_*.py`, and `*_test.py` inputs
during extraction. It retains the default queries and the existing `local`
threat model. Production source, bridges, runtime scripts, installation and
release controllers, and Actions remain in scope for the configured languages.
Verification scripts remain included unless they match an explicit test path;
excluding the entire `scripts/` directory would hide shipped entrypoints.
The `paths` list retains repository-root traversal and explicitly includes
`docs/.vitepress/`, which JavaScript extraction otherwise skips as a hidden
directory. Keep directory entries here: the shared Python extractor does not
accept individual files as traversal roots. When changing this list, compare the
complete production file inventory as well as alert counts.
These exclusions do not change which behavioral tests CI executes. CodeQL's
JavaScript/TypeScript, Python, and Actions lanes do not add shell, Java, or Swift
analysis; their existing checks remain responsible for those languages.

To activate [the production workflow](https://github.com/morluto/rea/blob/main/.github/workflows/codeql.yml)
in another repository, first disable CodeQL **default setup**, which rejects
advanced CodeQL uploads. Set the Actions repository variable
`REA_CODEQL_ADVANCED` to `true`, run **CodeQL production** manually on `main`
and verify that all three analyses complete.

GitHub withholds repository variables from fork pull requests. For those
requests into `morluto/rea`, the workflow selects languages even when the
variable is unavailable. Analysis requires a successful selection. To pause
all scans before switching back to default setup, disable **CodeQL production**
in Actions. Changing the variable alone cannot pause fork scans.

Pull-request scans are cancelled when superseded. They select the CodeQL
languages (`javascript-typescript`, `python`, `actions`) whose production inputs
changed, with all three languages used for shared CodeQL configuration or
unclassified paths. Changes outside the production extraction scope still
receive an Actions analysis, so a repository code-scanning rule can require a
completed scan for every pull request. Main pushes retain their path filters.
Active scans on `main`, weekly schedules, and manual dispatches analyze all
three languages. Cancelled runs skip the SARIF artifact upload when no report
was produced.

Each analysis uses two threads and a 4096 MiB CodeQL memory budget; language
jobs run one at a time. Complete SARIF reports are retained for seven days.
For a scope comparison, use the same source SHA, CodeQL bundle, default query
suite, and `local` threat model on both runs. Change only extraction paths, inspect
the extracted-file inventory and diagnostics, and retain both complete reports.
Alert counts do not establish a false-positive rate or a speedup. Report elapsed
time, CPU time, and process-family memory with their measurement limits.

## Verify providers, hosts and artifacts

### Provider-backed workflow verification

For a new or changed provider-backed tool, select tests from the analyst's
question and the facts the contract claims, not from an upstream command list.
Use the existing workflow as a baseline and identify what the proposed tool
adds. Choose the relevant cases below; do not require every provider or a
Cartesian matrix when it would not change the claim.

When auditing existing tools, compare selected analyst workflows with the cases
their existing tests and real-provider lanes actually exercise. Run relevant
public workflows and focused checks; report untested scenarios rather than
inferring that a green test proves them or that no prior testing occurred. A fix
should add a regression for the demonstrated failure at its owning boundary and
affected consumer.

- Use a controlled target with independently known facts and a meaningful
  counterexample. Compare native provider output with the target or a
  format-aware oracle; a provider label, a mock, or another REA projection is
  not independent proof of the underlying fact.
- Exercise the affected public CLI/MCP workflow, including handoffs between
  calls. Assert the requested result, caller-selected inputs, source identity,
  evidence and coverage. Check that unavailable, partial and empty outcomes
  retain their different meanings across the producing and consuming boundaries.
- Where relevant, continue after a mixed success, failed request, cancellation
  or close/reopen. Verify the next supported recovery and preservation of prior
  results and resource ownership. Use the applicable lifecycle regressions below.
- For lookup failures, distinguish malformed input from a valid missing or
  ambiguous selector. Check the returned candidate and input identity, follow
  an actionable recovery where possible, and verify that an inventory miss is
  not presented as artifact-wide absence. Test schema-repair advice separately.
- Record the provider version, host, fixture, actual entrypoint, controlled
  faults and skipped or unavailable coverage. A simulated provider tests the
  integration boundary; a scripted sequence tests that sequence, not an agent's
  ability to discover it. Run the matching real-provider and agent lanes when
  their respective claims require them.

Every provider capability that `src/composition/capabilityDeclarations.ts`
binds to a provider needs an entry in
`tests/conformance/providerCapabilityCases.ts`. The entry is either a
CLI, MCP or acceptance test that exercises one of the capability's operations,
or an exemption that states why no such case exists.
`tests/conformance/providerCapabilityConformance.test.ts` iterates the
declarations, so a new capability fails the suite until it has one.

For prerequisite recovery, include a case where only the wrong alternative is
configured: Unblob cannot enable Binwalk inspection, and Binwalk cannot enable
Unblob extraction. Check the final readiness or capability output retains the
producer's repair instructions, including which launch environment must change.
When feasible, follow the advice and verify that the same operation now works.
Report unexecuted recovery steps explicitly.

Real-provider scripts that start compilers, linkers, readers, or the REA CLI
follow [Verifier scripts](#verifier-scripts).

### Public-corpus checks

Synthetic fixtures prove the cases you thought of. Published files from
well-known projects find the ones you didn't: unusual but valid headers,
large real images and formats REA doesn't recognise yet. Use them for routing,
parser-robustness and output-size checks, and download them during the check.
Never commit them. Never execute downloaded files.

| Corpus                                            | Exercises                                                      |
| ------------------------------------------------- | -------------------------------------------------------------- |
| corkami/pocs `PE/bin`                             | PE parser strictness across documented header quirks           |
| WerWolv/ImHex-Patterns `tests/patterns/test_data` | First-contact acceptance and refusal across many formats       |
| bkaradzic/bgfx `examples/runtime/shaders`         | Embedded DXBC, DXIL and SPIR-V at a fixed offset               |
| Godot editor release (win64)                      | Static PE readers on an image over 100 MB                      |
| x64dbg snapshot with its symbols archive          | 32- and 64-bit PEs with matching PDBs                          |
| Orama-Interactive/Pixelorama releases             | Godot 3 and 4 `.pck`, embedded packs, a known two-version diff |

For each file record the REA revision, the asset (repository, release tag,
name, SHA-256), the command, whether it was accepted or refused, the
suggested next probes, and the output size. Compare facts with an independent
parser or the format specification where one exists. A count of accepted files
says nothing about correctness. A refusal is a finding only when REA has a
reader for that format or the refusal hides facts it already parsed.

### Checking installers and publisher downloads

When changing setup or investigating an install failure, check the stages affected
by the change:

1. **Does REA support installation on this host?** Check the distribution and CPU
   architecture, including an unsupported case. Recognizing RPM or DEB packages
   does not mean REA can install on every related distribution. Check prompts in
   a terminal and with redirected output; image builds cannot answer interactive
   prompts. `doctor` checks health; `setup` installs.
2. **Does the downloaded package match the publisher's metadata?** Record the
   release version, package format, URL and check date. Verify the signature and
   compare the launcher hash inside that package with the feed and installed
   launcher. Check each format you claim works: a passing DEB check says nothing
   about the RPM. Old fixtures cannot catch a newly published package mismatch.
   Test both an invalid signature and a valid signature with a mismatched launcher
   hash; setup must reject either before running the package manager.
3. **Can download failures be diagnosed?** Use REA's request headers and timeout.
   Check whether the setup result identifies the failed URL, HTTP status or
   timeout, and next action; report missing details. Use controlled failures for
   repeatable tests. A fast download on one network does not rule out a timeout
   elsewhere, and curl with different headers may get a different response.
4. **Does the installed provider run?** Check package-manager prerequisites and
   run doctor for the selected provider. For Linux Hopper, check Python and REA's
   private Xvfb display separately from package installation. Where relevant,
   test an unusable `/tmp/.X11-unix` and a blocked user/mount namespace fallback.
   Starting an extra X server does not test the display REA creates and cleans up.

For a full Linux Hopper setup check, run `npm run verify:setup:linux` on a clean
root Linux runner. Set `REA_VERIFY_SERVER_COMMAND` to the installed REA command.
This checks setup, doctor, CLI/MCP analysis and repeated setup on that runner.
Report which host, package format and steps you tested. Inspecting a Linux package
on macOS verifies package contents, not a working Linux installation.

## Test design and pruning

Prefer real public CLI/MCP workflows, then production-boundary integration,
then goldens captured from real producers. Keep module tests for distinct
failures or semantics that stronger workflows cannot reliably reproduce.
Paths, compiled imports, and suite names do not establish test depth.

Keep one public workflow per feature. When both `<name>Cli.test.ts` and
`<name>Mcp.test.ts` under `tests/` are needed, explain the adapter-specific
behavior in either file with a line comment such as
`// distinct-adapter: CLI checks exit codes while MCP checks session cleanup.`
The architecture guard matches basenames across directories. After consolidating
an existing pair or documenting its distinct behavior, run
`node scripts/verify/architecture-guards.mjs --shrink-baselines` to retire it
from the baseline.

Prune tests that mirror implementation details or duplicate a stronger claim.
Before deleting a distinct regression, identify the replacement scenario and
assertions. Preserve malformed formats, cancellation, cleanup, permissions,
capacity, target identity, and combinations with distinct interactions.
Trivial helper assertions need no replacement. Remove abandoned production
scaffolding only after checking runtime and verifier consumers, including
compiled imports.

For workflow tests, assert behavior across jobs, workflows, or scripts. For
example, check that every declared CI lane contributes to the required result.
Do not pin runner labels, timeouts, package order, or literal commands unless
the value is itself part of the contract. When a script consumes a workflow
input, test which inputs the script accepts or rejects rather than copying the
workflow text. Use the workflow validation lane for YAML syntax.

Assert error codes, structured limit facts, source provenance, and observed
recovery behavior instead of freezing explanatory sentences or banning obsolete
phrases. Keep exact checks for protocol values, setting and parameter names,
caller data, and diagnostic provenance. To verify guidance delivery, compare the
consumer with the owning formatter or constant, alongside independent assertions
for the behavior and facts; shared text alone is not a correctness oracle.
Documentation wording belongs in review, not substring tests of source files.
When replacing prose assertions, verify that a harmless wording change passes
and an incorrect budget or lost fact still fails.

After an owner changes, move fault injection and event spies to the path the
production consumer actually uses, and assert that the intended boundary was
reached. Keep independent expectations from authored input, producer output, or
an external oracle; comparing two paths through the same replacement algorithm
does not preserve the old oracle. A negative probe inside a conditional or loop
must assert that it ran. Check that the facts compared actually exist: `every`
on an empty list, optional chaining, or comparing two missing values can pass
without exercising the behavior. Call an MCP tool that the test uses as setup,
such as `open_binary`, through `callOk` from `tests/support/mcp/toolResult.ts`:
a refusal such as "nothing is open" also satisfies a later expected error,
empty list, or null result. For a suspicious assertion, use an isolated
controlled change that removes or alters the relevant fact; confirm the test
fails at the intended assertion, then restore the change and rerun it.

When a fixture generates JavaScript imports, serialize a `file:` URL as a
JavaScript string literal rather than embedding a native path. For relative-path
cases, choose the child process working directory deliberately and verify the
fixture produced a relative path; on Windows, paths on different drives can
produce an absolute result. Run the relevant platform lane when available and
report when it was not run.

Use representative scenarios rather than Cartesian matrices of equivalent
cases. Share setup without hiding inputs or expected evidence. For successful
`Result` values, throw the typed error before asserting the value; a preceding
`.ok` assertion adds no coverage. Protocol fixtures must reject unmodeled
commands and preserve actual producer reply shapes.

For comparison normalization, include a legitimate equivalent pair and a
distinct pair that would collapse if representation tags or scope were lost.
For learned identifiers, cover conflicting pairs and reused values in different
collections; mappings must remain one-to-one within their declared scope.

For coverage propagation, compare the same returned rows under complete and
incomplete examination. If a row exists on the left but is missing from a fully
examined compatible right inventory, removal can be established. If the right
side examined only eight of ten applicable records, or returns only one page,
the same missing row remains unknown unless separate evidence proves absence.
Assert the structured coverage and comparison status as well as the explanation.

For format compatibility, identify the producer revision that establishes each
rule. Include an accepted boundary case beside the rejected case so a stricter
parser cannot pass by refusing both. Keep source-derived behavior, synthetic
fixtures, and executed producer or runtime oracles distinct in validation
reports. A fixture accepted by REA proves its reader behavior; it does not prove
that a real loader accepts the artifact. If multiple producer revisions share a
format identifier but differ in behavior, record that ambiguity rather than
using one installed version as an oracle for all of them.

### Boundary regressions

For parser, inventory, snapshot, or projection fixes, select the applicable
cases below. Assert the producing boundary's facts and their meaning in affected
consumers. Add [lifecycle regressions](#lifecycle-regressions) when resource
ownership or finalization changes; a single malformed fixture cannot establish
the whole contract.

When consolidating interpretation across consumers, use the same authored
input at the boundary where each consumer previously made its own decision.
Choose a case that makes competing interpretations disagree and a control
that should succeed. Assert the expected fact and its provenance independently
of the implementation. Allow differences in recovery or display when those
belong to the consumer. For generated installers and verifiers, exercise the
emitted artifact in its supported runtime.

When the operation changes state, verify the published or retained result as
well as preflight. When ownership includes cleanup, check who retains
responsibility after a failed attempt and what happens on retry.

When detection and detailed inspection share a reader, compare a valid
input, a recognizable malformed input, and a valid input whose examined
prefix ends at the budget when those cases apply. Assert the recognized
format, which fields are established, and the coverage and diagnostics in
each consumer. If the source feeds both a digest and a converter, exercise a
change to the original between the snapshot read and conversion. Assert that
the digest and converted value describe the same bytes, or that the operation
returns a typed failure. Check advertised effects and the lifecycle of any
temporary copy.

| Failure class                         | Regression that catches it                                                                                                                                                                                                                                                                                                                         |
| ------------------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Format assumptions                    | Pair valid padding, offsets, or names containing delimiters with malformed input. Identify the producer revision when behavior varies by version; an unrelated runtime API's range is not an on-disk format limit.                                                                                                                                 |
| Raw identity and normalization        | Exercise allowed empty or unusual source names/metadata keys and values that normalize to one lookup or display value. Preserve admitted raw spelling under the existing redactions for transport credentials and explicitly marked sensitive values. Distinguish local paths, file URLs and HTTP paths; assert source identity through consumers. |
| Missing, empty, and unknown values    | Distinguish omitted, null, empty, zero, and false where the format admits them. Pair a malformed optional field with usable sibling facts; assert uncertainty without inventing absence or discarding the row.                                                                                                                                     |
| Completed work followed by failure    | Complete one input, then fail or cancel a later input. Assert earlier digests, metadata, and parsed facts survive with the later failure reason and accurate processed/unprocessed coverage. For cancellation, assert the exact caller abort reason; where a primary failure was already produced, assert it survives.                             |
| Independent limits and failures       | Trigger a sample/output limit alongside a read or parse failure. Assert both dimensions survive; reaching a limit does not erase sampling failures or prove complete coverage.                                                                                                                                                                     |
| Representation expansion and capacity | Keep a valid set near the limit and a large malformed input followed by a valid input. Cover JSON escaping, expanded paths or decoded rows as applicable. Assert serialized bounds, retained identities, later valid results, and unknown omissions without charging discarded interpretations as retained output.                                 |
| Snapshots, caches, and comparison     | Vary metadata that affects the result while keeping payload bytes equal. Exercise historical records with newly introduced fields omitted, current caller inputs on replay, and reuse across differing selections. Assert correct invalidation or unknown coverage, current request provenance, and unchanged saved Evidence and IDs.              |
| Public success and error delivery     | Exercise affected public CLI/MCP paths, including partial Evidence on failure. Assert retained facts and named contracts; retrieve partial Evidence when MCP returns a reference. If SDK cancellation suppresses the reply, check server settlement and any retained Evidence. An error-code assertion alone misses lost observations.             |

For partial Evidence delivery, verify that same-session readback preserves
identity and provenance without rerunning the provider. Include a no-writer
control that keeps completed Evidence inline and preserves the original failure.

For a seekable file with a known extent, distinguish a provably impossible wire
extent from an independent representation limit. Pair the malformed declaration
with a structurally possible over-limit control. Include a length that fits the
remaining bytes by itself but would consume the framing required for a later
field or row. A count-only truncated fixture does not establish capacity
behavior. This does not require decoding an opaque compressed payload merely
to apply its declared expansion limit.

When producer order is unspecified, synchronize fixtures on the observed request
or completion event. A filename, generated key, or fixed delay does not prove
which item completed before cancellation. Preserve real producer ordering and
use a controlled seam for the phase that needs deterministic failure.

Packed bridge validation uses Python's standard-library AST and tar readers
with `-I -S`: caller-local modules, `PYTHONPATH`, and site startup hooks must
not replace those readers or execute during validation. Controlled `ast.py`
and `sitecustomize.py` fixtures must leave their markers absent and still
reject malformed packed Python with `SyntaxError`. This checks static package
verification, not real Hopper or Ghidra behavior.

Stateless source-analysis matrices may share a file-owned stdio MCP connection
and retain representative compiled CLI parity checks. Every distinct source
scenario still runs through the public workflow; session-lifecycle scenarios
need their own sessions and cleanup assertions.

Complete-inline-Evidence conformance uses
`scripts/lib/mcp-verification-environment.mjs`: a finite 65,536-element
allowance selected by the application harness, file-owned CLI/MCP session and
artifact verifiers.
Explicit harness environment selections take precedence. This keeps canonical
workflow assertions reachable for large retained observations. Admission-policy
tests launch the public server with the resource setting unset or explicitly
selected, including the default structured-input boundary and continued-service
checks. Downstream capacity fixtures select enough finite transport allowance
to reach their original memory, depth, cycle or representation boundary; retain
those stronger assertions.

When a matrix already holds a named tool definition from live `tools/list`,
pass that definition through the SDK's `toolDefinition` call option, with the
canonical output schema attached (`tools/list` omits output schemas by default).
This keeps output-schema validation without eagerly compiling unrelated catalog
schemas. Re-read definitions if the server advertises a changed list.

For exact nested input constraints, assert the canonical input schema
(`advertisedInputJsonSchema`) or use the full-SDK conformance suite that owns
the field. Compact workflow tests
should assert canonical failure categories and provider-call controls where
rejection before provider work matters. Do not make today's omission of a
constraint a compact-profile invariant.

Give every MCP SDK test client the validator from
`createMcpSchemaValidation` (or use `mcpTest`); the architecture guards count
clients that keep the SDK default. Compiled validators are shared across the
worker in a bounded cache keyed by the complete schema, and the SDK provider
keeps dialect and format validation. A fixture created inline for one client
is released with that client. When a file holds one fixture for several
clients, clear it in `afterAll`. Keep sessions and connections scoped to each
test; share immutable schema preparation through the fixture's validator
dependency.

Artifact verification uses `artifactMcpCall` for both lifecycle and analysis
calls. A fresh SDK client has no held tool listing, so a bare `callTool` can
skip output-schema validation. The helper discovers actual advertised
definitions, rejects missing or ambiguous schemas, and validates the requested
tool without compiling unrelated catalog schemas. REA registers process-static
tool contracts; bindings share one discovery per negotiated connection and are
discarded on reconnect or failed discovery. Keep raw artifact calls on this
shared path and retain explicit request options such as timeouts.
Caller-supplied tool definitions are rejected: the helper owns selection from
the advertised catalog so a stale or permissive schema cannot bypass it.

The regression fixture changes only `canonical_path` in a real stdio response
to a number. The old helper accepts that response; the named schema must reject
it. This client-boundary fault injection does not establish native Apple
behavior, which remains covered by the macOS verification lane.

Report unavailable authority as a named skip. Await owned cleanup before a
verifier reports success. Native process inspectors are released at Vitest
worker teardown; fork termination does not run Node exit hooks, and per-file
teardown would retire inspectors still needed by other files.

Measure slow cases before pruning capacity coverage. Retain inputs beyond the
formerly failing size/depth and distinguish cold runs, warm builds, coverage,
and toolchain conditions when comparing timings.

## Lifecycle regressions

Investigation lifetime changes exercise public MCP target A/B switches, target-free
close and close cleanup failure/retry, with exact retained IDs and complete Unknown
revision histories. Verify engine replay/cache removal separately from retained
facts. An explicit reset must preserve a healthy engine and existing metadata
invalidation, drain an admitted signal-ignoring late result, block later work,
and prevent stale replay/source bindings from restoring old facts. Cover checkpoint
overwrite refusal, publication followed by cancellation or staging cleanup failure,
cleanup retry, then fresh-process bundle import with identical original references
and Unknown history. Capacity admission tests preserve the complete pre-state on
failed record/import/Unknown transactions, count duplicates once, account for
metadata size deltas and release budget on reset. Controlled providers and cleanup
seams establish ordering and failure semantics; real application/provider runs are
reported separately.

Hold successful and error replies at the MCP transport boundary while reset
queues behind their original admission. Verify checkpoint contents and publication
order, including SDK output validation failure, handler failure and cancellation
before or during send. Handler cleanup must settle even when the SDK suppresses
the reply. An outgoing server request with the same numeric ID as an incoming
tool request must not acknowledge that tool's response.

For changes to resource acquisition, readiness, cancellation, or cleanup, select
the affected owners and applicable scenarios below. Include temporary snapshots
and one-shot commands. Use public CLI/MCP workflows where practical and a
controlled production seam for interleavings that cannot be reproduced reliably.

To assert that a POSIX process or process group has stopped, use
`processHasStopped` or `processGroupHasStopped` from
`tests/support/process/observePosixProcess.ts`, not signal 0. Signal 0 still
reaches a zombie, and an orphan stays one wherever PID 1 does not reap it, as in
a container started without an init process. For the opposite claim, that a
process REA must not signal is still running, use `expectProcessRunning` from
the same module. Assert a removed path with `expectRemoved` from
`tests/support/expectRemoved.ts`, which fails when no path was recorded;
`access(list[0] ?? "")` passes then, because an empty path is also ENOENT.

| Scenario                                                                                | Assertion and control                                                                                                                                                                                                                                                                     |
| --------------------------------------------------------------------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Target admitted; startup still pending                                                  | Status preserves the readiness distinction and observed startup activity; readiness requires the provider's documented proof.                                                                                                                                                             |
| First handshake is late, absent, invalid, or recovered during close                     | Initial and recovery paths retain the same authenticated identity facts. Foreign run/token controls cannot authorize cleanup; authenticated idle/native work survives the unauthenticated listener deadline.                                                                              |
| Launch returns an error with a valid process handle                                     | Cover already-exited and still-live owned processes. Verify observed exit separately from creation; failed termination or unavailable identity remains unresolved.                                                                                                                        |
| Cancellation arrives after workload exit, during result reads or temporary-root removal | Before the documented commit cutoff, return typed cancellation with available partial observations and actual cleanup status. After commit, assert the owning publication outcome and receipt. The non-aborted control succeeds; existing primary/cleanup failures keep their precedence. |
| Children have mixed health or cleanup outcomes                                          | Missing peer health does not erase an observed failure or activity. Idle plus unknown stays unknown. Retry a failed child without closing a successful peer again, including after a close-option change.                                                                                 |
| Cleanup fails after success or primary failure                                          | Public output retains the completed observation or primary diagnostic, remaining resources, and owner recovery action. Restore the denied resource and verify the owning cleanup retry.                                                                                                   |
| Cleanup owners recover after an error was returned                                      | Retain the original child and aggregate errors and project them after each owner releases. A successful peer stays released; the aggregate remains incomplete until all owners release. Preserve the first cause even when rejection is `undefined`.                                      |
| Target exits without an acknowledgement, or transport disappears while it stays alive   | Positive owned exit proof resolves target lifetime; other resources still need cleanup. Lost transport alone does not prove exit. Verify unrelated/attached targets survive and same-connection recovery works when supported.                                                            |

Owners that finalize through `runOwned` inherit the precedence rows above from
`src/providers/runOwned.lifecycle.test.ts`, which runs each scenario over a
table of adopter shapes (partial or diagnostics record, publication, lease).
Add a shape to that table instead of repeating those cases per provider; a
provider's own tests cover how its work and close reach `runOwned`.

Shared process-supervision controls separate leader exit from output closure.
Cover output during held or failed cleanup, bounded retention and drain timeout,
retry, and borrowed stream authority. The POSIX inherited-stderr control uses a
separate pipe as a release barrier after leader exit; it does not establish
native Windows Job Object behavior.

Synchronize cancellation with the finalization boundary being tested; a fixed
delay after dispatch does not establish that phase. Use markers, barriers, or
owned cleanup seams while preserving real cleanup where feasible.
`tests/support/lifecycleHarness.ts` provides the shared controls: `phaseGate`
holds a late handshake or in-flight work at a boundary and releases it with a
value or a rejection, `phaseArrival` marks a boundary whose work waits on
something else (an abort, another owner), `cancelDuringCleanup`
cancels from inside final cleanup, and `controlledCleanup` gives children
refused or confirmed outcomes with counted retries.
`tests/support/providerLifecycleCoverage.ts` maps every registered provider id
to its launch, handshake, operation, cancellation, cleanup and retry
regressions or a reason a stage does not apply. Name the test file and the
title at its registration site when a change adds or moves a lifecycle
regression. The check rejects uncovered applicable stages. Check server
settlement and retained resources even if the MCP SDK rejects the client promise
before the handler finishes. A cancellation during active execution does not
cover cancellation during final cleanup.
For ZIP extraction, replace the pathname after inventory reader close while the
admitted root descriptor remains owned. Verify that identical member bytes in a
different carrier, a directory, or a missing pathname cannot switch the
materialized source. Exercise descriptor close failure and retry before output
publication. Inject a producer finalization failure after its output sink
closes and verify that the consumer observes the failure. Successful EOF
requires the producer to settle successfully, even when all output bytes have
arrived.
Use explicit abort reasons and assert their identity at admission and after
provider completion, alongside retained observations and cleanup state.
Include a physical I/O failure reused as the abort reason and genuine
cancellation whose reason is already a typed error; neither error names nor
value equality establishes origin. Assert that cleanup capabilities carried by
that opaque reason are neither adopted nor released. Verify an owning command's timeout or
refusal policy when preparation records cancellation but its caller is still
active. Parallel inspection failures must retain completed observations and
mixed physical/cancelled request facts after all peers settle, including
multiple failed closes and partial cleanup retry. For input copying, hold an
admitted read or write in flight before cancelling; descriptor close and
workspace retirement must await its settlement.

Electron fuse regressions cover actual descriptor close denial and retry through
the built CLI, same-connection MCP recovery, mixed descriptor outcomes, and
server shutdown. Controlled seams cover cancellation during final close and
after reader finalization, plus active-provider shutdown during preflight.
They preserve real filesystem cleanup where possible; mocked launch boundaries
do not establish real Electron teardown or naturally occurring OS failures.

Active Electron cleanup controls retain independent transport and process-family
owners, block replacement captures until recovery, and retry only unresolved
owners. Cover late close acknowledgement and rejection after a wait deadline,
opaque rejection reasons, cancellation during failed finalization, and missing
lineage followed by a confirmed passive family census. Windows controls require
a fresh lineage observation and do not signal cached descendant PIDs after root
termination. Simulated Windows controls do not establish native Windows behavior.

Native process-ownership controls distinguish start identity, zombie lifecycle,
current parent/group relation, and token-read evidence. Retain generation-bound
candidates through smaller lineage observations, table omissions, reparenting,
group changes, and failed cleanup retries. Identityless exit-refresh controls
cover a replacement row that is not linked to the prior descendant set: a
matching token on its own group is signaled, a foreign or absent token is not,
an unreadable live token stays unresolved, a replacement that appears only in
the confirmation table is still token-checked, a group discovered during
revalidation is signaled before cleanup succeeds, a member that changes groups
during confirmation is signaled in its new group, a PID first seen with a
foreign token is read again on the confirmation table, a PID whose token was
already read is read again even when its parent and group return to the
pre-exit values, a pre-existing PID is read again when its parent or group
changes, an unchanged pre-existing row that was never token-read stays unread,
an unbounded confirmation
chain stays unresolved, lineage reads a row again when its launcher-tree
membership changes, a cached lineage token is read again on the next refresh, an initial descendant whose token already matched is read again on a later refresh, the launcher is read again on that refresh and a missing, unowned, or relation-changed launcher PID stays unavailable, a descendant absent from the latest refresh is omitted,
a group that reappears after it was processed is revalidated once, a further
reappearance stays unresolved, lineage publishes one row per PID, and lineage does not publish a
verified empty descendant list while that row remains unexamined. A readable token with unavailable
identity stays unresolved. Both the sweep and the pre-signal group check re-read
an unreadable live token a bounded number of times. The sweep classifies the
PID's current process; the pre-signal re-read stays bound to the first observed
generation, so a reused PID stays unresolved there. A token that stays
unreadable fails closed with the native name, parent, group and identity that
bracketed it. Native UID facts, rather than an earlier process-table
row, determine whether a token denial concerns another user. Darwin tests compile
the helper and exercise snapshot growth, absence, lifecycle, name and UID observations;
controlled Linux procfs tests do not establish real Linux exit or PID-reuse behavior.

For atomic writes, exercise cancellation on both sides of the documented commit
point and preserve any publication receipt. A late interruption does not prove
that no output was published.

For successful provider reports, test cancellation immediately before the report
reaches the application workflow as well as during provider cleanup. Validate
the report before classifying completion: a valid report must retain its Evidence
on cancellation, and an invalid report must keep its output error. Exercise both
the provider boundary and the shared CLI/MCP workflow; a downstream guard does
not repair the provider's own completion contract. When callers share startup,
cancel each waiter independently and verify that the last departure awaits owned
cleanup while interested peers can still reach readiness. Repeat the same
shutdown event after a cleanup failure to verify that its listener can retry.
Exercise non-default lifecycle deadlines through queued requests and their
consumers; default-only controls cannot detect dropped request options.

For descriptor-backed reads, inject a close failure after a successful read and
after a primary read or cancellation failure. Verify that the exact descriptor
remains owned, both failures survive, and a later close retries it. Repeat
admission attempts while close still fails: no additional descriptor or
native command should start. Restore close and verify that the exact owner
resolves the originating cleanup marker and allows later work, while the earlier
failure remains available as a diagnostic. Retain errors returned by multiple
failed retries, including admission and shutdown aggregates, and assert that
each becomes complete after recovery. For an aggregate with multiple owners,
release one owner while another still fails and assert that it remains incomplete.
Cover recovery before the
caller-specific error is bound to its retained owner, as
another request can retry cleanup concurrently. Confirm that an already released
owner resolves a later binding too. Include
admission failure after opening the descriptor. If caller cancellation returns
before an inspection settles, gate its final read or close and verify that
session shutdown waits for the owned work and reports any retained resources.
Gate a later read in a multi-read inspection, not only its first read. Overlap
operations so one retains a failed descriptor while another reaches its next
read; both the operation and shutdown must settle without nested-admission
deadlock. Deny child close and verify its containing root survives until retry.

Exercise publication on filesystems without hard links using an unsupported-link
seam. Check exclusive destination creation, stat/write/close failures, completed
output receipts, and cancellation at the documented cutoff. A streamed fallback
has different visibility from an atomic hard-link commit and must report it
accurately. For Windows command supervision, keep a descendant writing after its
leader exits, deny cleanup observation, and verify a competing writer remains
excluded until the exact Job Object closes. Portable doubles cover retry logic;
the native Windows lane must establish actual process-tree behavior.

Supervisor tests must observe process exit, output-pipe closure, and IPC
disconnection separately. In the pinned Node runtime, a parent-initiated IPC
disconnect can omit the aggregate `ChildProcess` close event. Join the actual
resource observations before reporting completion; process exit alone does not
establish pipe or process-tree release.

When changing an internal helper contract, check its JavaScript verifier and
subprocess-script consumers alongside TypeScript references. Source typecheck
does not check those calls; run their orchestration tests against the built
modules, including the verifier's failure and cleanup paths.

Representative regressions include
[process cleanup-time SIGINT](https://github.com/morluto/rea/blob/e78455338fe2d06c4cd03d59cbf33473d754998b/tests/boundary/process/processCaptureCancellationAdapters.test.ts),
[late authenticated cleanup](https://github.com/morluto/rea/blob/e78455338fe2d06c4cd03d59cbf33473d754998b/tests/boundary/providers/hopper/hopperClient.handshakeRecovery.test.ts),
[LLDB launch and finalization](https://github.com/morluto/rea/blob/e78455338fe2d06c4cd03d59cbf33473d754998b/tests/boundary/providers/native/lldbCallTracerFailures.test.ts),
[composed child ownership](https://github.com/morluto/rea/blob/e78455338fe2d06c4cd03d59cbf33473d754998b/src/application/binary/CompositeProvider.test.ts),
and [public CLI cleanup denial](https://github.com/morluto/rea/blob/e78455338fe2d06c4cd03d59cbf33473d754998b/tests/boundary/cli/wasmCleanupCli.test.ts).
These controlled probes do not replace the matching real-provider lane. Record
the base failure, passing control, exact host/provider, verified cleanup, and
unavailable coverage; a missing engine is not a pass.

## Behavioral depths

| Depth        | Location                | What it proves                                                                                      |
| ------------ | ----------------------- | --------------------------------------------------------------------------------------------------- |
| Module       | `src/**/*.test.ts`      | One domain, service, or adapter through its narrow public surface                                   |
| Composition  | `tests/composition/**`  | Provider-neutral session and registry wiring with production I/O limited to fixture materialization |
| Boundary     | `tests/boundary/**`     | One production boundary, such as filesystem, process, network, browser, CLI, or provider            |
| MCP boundary | `tests/boundary/mcp/**` | MCP transport and tool contracts with isolated sessions and explicit cleanup                        |
| Acceptance   | `tests/acceptance/**`   | A compiled CLI or MCP journey                                                                       |
| Conformance  | `tests/conformance/**`  | Shared provider contracts with declared capabilities and opt-outs                                   |
| Evaluation   | `tests/evaluation/**`   | Deterministic evaluator parsing, scoring, and reports                                               |

Domain tests import their owner and inward dependencies. Application tests
use explicit ports and recording adapters. Save full runtime assembly and
compiled product calls for acceptance tests. Reserve `tests/process-global/**`
for cases that need isolated forks to protect process-global state. Serialize
only cases with a demonstrated shared resource that cannot be isolated.

Put focused immutable builders and recording ports beside their owner as
`src/**/*.fixture.ts`. Put reusable test-scoped helpers in `tests/support/`
and source artifacts in `tests/fixtures/`.

Close owned resources before deleting their directories.
`createTestTempDirectory` registers deletion with `onTestFinished`.
`createTestWorkspace` requires caller cleanup.
`npm run verify:test-temp-hygiene` checks for retained fixtures under a private
temporary root. See the
[temporary-file rules](https://github.com/morluto/rea/blob/main/CONTRIBUTING.md#temporary-files-and-diagnostics).

The reconstruction-readiness lane reports native CLI and static
JavaScript/Electron observations separately from synthetic evaluator checks.
Use an appropriate runtime lane when a claim depends on executing the target.
The portable `verify:managed` lane checks PE byte fixtures. See the
[managed guide](../guides/managed/managed-code-analysis.md) for actual ILSpy
checks and the real-toolchain lanes for Ghidra NativeAOT.

## End-to-end, integration and golden evidence

Follow [verification selection](#choose-verification-for-the-change).
Acceptance tests with injected providers prove the integration. Check
real-provider behavior through its own lane, verify owned cleanup, and
report missing tools or authority.

For installed-client versions, executable selectors, disposable profiles,
model fixtures, and receipts, see
[client verification](client-verification.md#end-to-end-integration-and-golden-evidence).

## Coverage and timing

CI owns coverage; aggregate and domain/contract thresholds are maintained in
`vitest.config.ts`. They are glob-specific and never updated automatically.
Coverage does not replace named boundary or real-provider scenarios.

Historical verification records may refer to `experiments/analysis-efficiency`.
Find those scripts in the [archived source tree](https://github.com/morluto/rea/tree/a2e2c29b59e8775b0e6aedb09a9eb16adf32646b/experiments/analysis-efficiency).
The retained [test support](https://github.com/morluto/rea/blob/main/tests/support/analysis-efficiency/README.md)
contains deterministic checkers and fixtures. The [allocation report](../verification/analysis-efficiency/mcp-integer-allocation.md)
and its original receipt JSON remain documentation, checked by the report producer.

The `reverse-tools` commands run the focused tests and report coverage and
mutation results without an additional percentage requirement. Test failures,
invalid mutation configuration, and runner failures still fail the check.
Mutation targets cover reviewed production behavior, including signal-terminated
commands, Cutter descriptor identity, debugger cleanup ownership, GDB command
exit and cancellation, and Rizin startup, timeout Evidence, and process exit.
A second exhaustive pass runs the focused Cutter and Rizin timeout semantics tests against every compilable
selected mutant to avoid relying on per-test mutation coverage associations;
Stryker reports compile-error mutants separately because those cannot execute
tests. Both passes resolve named syntax owners, scoped declarations, guards,
callbacks, and reviewed expressions from the current TypeScript source; no
hand-maintained line ranges select mutations. Missing, ambiguous, or malformed
source targets stop configuration before mutation generation. The selections
retain their review scope rather than expanding to whole source files. The
focused suite also exercises affected MCP routes and the Python Cutter bridge.
Contract, integration, and real-provider lanes complement these focused tests;
simulated providers do not establish real-provider behavior.

Required CI retains fresh reverse-tools coverage and preflights both canonical
Stryker configurations with `--dryRunOnly`. These preflights resolve the owned
targets, instrument the source, and execute the real initial tests. Invalid
configuration, target resolution, and initial test failures still fail the job.
Before the dry runs, the mutation project guard checks that each suite’s resolved
targets are root files in its configured TypeScript project.
Preflights execute no mutants and produce no mutation-outcome report. Both fast
feedback and full qualification, including exact-revision release qualification,
require coverage and both preflights. A failed, canceled, skipped or missing
selected quality job still fails the required gate.

The preflights and daily sweep use the same sparse checkout. When adding a
test to either Vitest configuration or the TypeScript checker project, check
that both workflows include its path. The checkout test in
`tests/boundary/filesystem/ciChangeScope.test.ts` checks the configured files
against the Git patterns.

The separate **Mutation sweep** workflow runs both complete configurations daily
and on manual dispatch. Each isolated job has a 90-minute budget and passes
`--concurrency 4` for its 4-vCPU runner; Stryker divides concurrency between
TypeScript checkers and test runners, so the configurations' default of 2,
kept for shared local machines, runs one test runner. The sweep runs
outside the PR and release publication gates. `ci:full` requests full regression,
coverage and provider qualification; it does not request a complete mutation
sweep. Use the Mutation sweep workflow to request that result. Both jobs use the
canonical configurations, including their per-mutant timeouts and non-blocking
mutation-score thresholds. `npm run test:mutation:reverse-tools` runs both
complete passes locally.

The two passes write separate JSON and HTML reports under `reports/mutation/`:
`reverse-tools` and `reverse-tools-semantics`. Required CI retains focused
coverage; the sweep retains each configuration's JSON/HTML reports separately.
Both retain available diagnostics for seven days after failure and skip uploads
on cancellation. Artifact names identify the tier or configuration and run
attempt. A successful sweep requires both jobs and their nonempty reports;
partial diagnostics and preflights do not establish complete mutation outcomes
or qualify the release revision for mutation coverage.

Static checks skip published images, videos, translation catalogs and plain
text license files. They also skip the changelog, which Oxfmt ignores.
The formatter still checks release contribution JSON, license metadata and
Markdown guides.

The comment checker examines the full staged diff for renames. CI then
batches Git reads for just the source paths the checker needs from each
baseline and the index. Git may still need other files to detect renames.
Paths with line breaks skip the batch and are read by object ID.

Deep static checks keep all tests, website JavaScript and VitePress source.
They skip published pages, website Python scripts, release contributions,
schema summaries, the changelog, plugin and license files.

The build and Windows typecheck jobs share a checkout. They keep every test
module, JavaScript and TypeScript helper, test JSON file and VitePress
source. They skip the website and test data such as images, golden text and
native samples. Only the build job needs schema summaries. Package
verification keeps every tracked file for the repository skill snapshot.

Portable tests and native test jobs keep the APK signature,
CI analysis, process capture and browser scenario guides. They also keep
the website README, worker and its Wrangler configuration, language list,
browser JavaScript, examples and packaged license notices. The formatter
keeps the other top-level Markdown pages, guides, site files and website
Python scripts. When a test reads another file, add it to the shared
checkout and the Git fixture in `ciRequiredLanes.test.ts`.

The test planner keeps publication and fixture files with their readers. The
source job reads the changelog, plugin and allocation report. The package
notice test needs the license inventory. The change scope, README and product
catalog tests read translations. The catalog test also scans the development,
getting started, provider and reference pages. Tests that check an example
or table keep the directory containing that page. Only the CLI parity test
needs the golden text files. The README, comparison and Electron tests keep
the analysis efficiency helpers. Update `testResources` in
`scripts/ci/test-selection.mjs` when a test starts reading one of these files.

When fast CI runs the complete portable suite, the source-only projects start
after classification, independently of build and static checks. The source
job skips tests in `BUILT_TEST_PROJECTS` except those listed in the provider
capability and lifecycle checks. Ten shards run the built-dependent tests
after the build. The Linux x64 shard checks out and runs the tests listed in
`LINUX_X64_BUILT_TEST_FILES`. When trusted timings are available, the build
uses the Vitest sequencer to divide the remaining tests among the ARM64
shards. Each shard checks out its assigned tests and any files those tests
inspect. Only assigned tests run. A missing assignment path fails the shard.

For a complete fast run, the build includes the CLI detail command list and
canonical MCP schemas in `rea-test-runtime`. The list comes from the built
CLI and the schemas come from the source contracts. Each ARM64 shard with
acceptance tests writes the schemas to its Vitest project directory. Isolated
workers read just the schemas they need. Vitest removes the files on close.
Selected tests and coverage runs still derive their schemas in the worker.

If timings are unavailable, paths cannot be represented safely or the plan
does not match the tracked inventory, ARM64 shards keep the built projects
and the source tests inspected by the change scope and curated Windows
checks. Vitest then divides the tests on each runner.

For a fast PR selection, each shard checks out the selected tests before
Vitest divides the work. Some tests inspect other suites. The provider
capability and lifecycle checks each keep the tests they cite. The change
scope test needs the reverse tools, packet capture and Rizin tests. The
curated Windows check needs the package lane and focused package tests.
Only selections that run these checks need those extra files.

When a fast PR fits in one shard and every selected test runs from source,
the shard can start alongside the build. It waits for the build if the plan
includes package checks, Apple checks or Windows test candidates, or if the
planner cannot verify the selected checkout. The required gate still checks
the build, the selected shard and its report. SQLite checks still receive
the built runtime when they need it.

If a selected file is a symlink or its name could change a sparse pattern,
the test and report jobs both fall back to their wider checkouts. Neither
tier retries tests.

Full qualification uses twelve Vitest shards with coverage. The build uses
the full suite’s timing history to assign tests across all projects. Each
shard checks out its assignment and the files those tests inspect. When the
build cannot verify an assignment, each runner checks out all test projects
and Vitest divides the work there.

Canonical project ownership lives in
`scripts/lib/test-projects.mjs`, shared by Vitest, CI group execution, and
development-test preparation. A test importing compiled
verifier code belongs to the built group even if its directory is conformance.
Source and built blobs have separate labels to prevent merge collisions.
Fast built-dependent shards log completed module counts and up to five of the
oldest active files every 30 seconds. Look for `[test-shard]` in an interrupted
job's log. This progress is available before Vitest writes its blob report.
Fast built shards ask the test runner to stop 28 minutes after the first
step starts, leaving about two minutes for cleanup and upload. On failure,
look for `shard-progress-<job index>/shard.jsonl` in the run artifacts.
Each line records a file, a `queued` or `ended` event and milliseconds since
the reporter process started. Match events by file. An unmatched queue
entry means no end was recorded, and does not establish why the run stopped.
This diagnostic never feeds timing history. Hard cancellation can prevent
upload, so use the live log if the artifact is missing.

Each test job emits a blob report. A single successful Linux shard on ARM64 or
x64 can merge its own selected tests when no shadow comparison is needed, even
if Windows checks also run. It publishes results only when no files await
Windows verification. The required **Portable tests** job runs on `ubuntu-slim`
to check a passing shard with a confirmed upload. It uses an ARM64 runner to
merge the blobs for pending Windows files, missing or failed results, and
multi-shard plans. Both paths produce JUnit, JSON and module timing reports.

A selected macOS run uses the same checkout rules as its Linux shard.
For the other macOS runs, the build job discovers both test phases from
the complete inventory. When both jobs run, the formats job runs the
compiler tests before verifying the formats. The tests job prepares the
helper and runs the packaged tests. When only the tests job runs, it also
runs the compiler tests before preparing the helper. Each job checks out
its own tests. Both keep the files needed by either phase so
they can share one job. If a path is missing, a symlink or unsafe in a sparse
pattern, macOS keeps all tests and their resources.

The Windows capability job checks out all candidate tests. The build
confirms which ones need Windows. If the candidate list is too long or
contains unsafe paths, the job keeps all tests.

The installed-package job needs only its Node 22 tests, their helpers and
the package inputs. Windows portable verification keeps the package and
its setup guide and skips the test tree. Both jobs use the shared script
library and omit unrelated script directories and compiler fixtures.
If the planner cannot verify the Node 22 test paths, the package job
keeps every test and the portable job keeps the shared fixtures.

When the Windows capability job runs the curated suite, it adds any affected
files from a single selected shard to that same run. The separate affected
step still runs for full inventories and whenever the curated result cannot
confirm that all selected files passed. The required gate checks the uploaded
report for any files awaiting Windows verification.

Full qualification also produces aggregate coverage. CI retains available
reports even when a shard fails, uploads available diagnostics, and writes the
slowest files to the workflow summary. When a merged run fails, the summary
and job log also list up to 20 reported failed test files and the count of
unhandled Vitest errors when reported. Partial reports are marked diagnostic
only. Failed, cancelled, or missing selected shards still fail the required gate,
and aggregate coverage thresholds remain enforced in full qualification.
A complete shard merge on a default-branch push, schedule, or manual run can
publish timing history. Fast runs publish `test-timings-fast` and full runs
publish `test-timings-full`. The build job verifies the artifact's tier, repository,
default branch, workflow, commit and age. For complete suites, it looks up the
12 most recent scheduled runs while listing artifacts. Selected fast runs skip
the schedule lookup. It checks up to five candidates using matching scheduled
runs or individual run lookups. A failed, cancelled or timed-out run also needs
proof that its portable job passed the shard gate and published the artifact
during that attempt. The job can search additional artifact pages and up to
three pages of successful runs within the shared 20-second budget. Complete fast
and full suites use each file's median duration from up to three verified
reports for their tier. The build computes those medians once and sends one
timing file to all shards, including when each runner must plan its own
assignment. Selected fast runs use one report. A tier with no
qualifying artifact leaves history unset. Timing weights come from Vitest module
diagnostics and include tests and hooks, worker preparation, environment,
imports, and setup. Import timings already include transform waits, which are
not added again. The weights describe file costs under the measured worker and
coverage settings; their sum is not workflow elapsed time. The diagnostic
artifact retains the phase breakdown, while shard history keeps only each
file's total. Legacy test-body-only history and missing history fall back to native
sharding. Static checks, documentation, build, package verification, and
real-system lanes remain separate jobs so one kind of evidence cannot stand in
for another. Workflow syntax and expression validation runs inside the required
static-check job when workflow changes select it, avoiding a separate runner.
Native, provider, fixture, SQLite compatibility, and website lanes wait for
the fast static checks (typecheck, built lint, and format) to succeed before
allocating their runners. Knip runs in the build job on every code change,
after the build produces the workers that package imports name. Duplication,
architecture guards, test discovery, and the Python producer run in the
separate full-tier deep static job and do not gate provider admission. On the fast tier, changes to Python
bridges, analysis-efficiency inputs, or the Python test runner select a separate
required Python job. That job installs locked dependencies and prepares the
compiled runtime before the suite, because analysis-efficiency checks import
built process modules. Bridge tests are discovered from the source tree. The
mitmproxy, native, and pwndbg families must each contain a test module and
execute at least one non-skipped case or subtest. A parent case with only skipped
subtests does not satisfy this requirement. A newly added failing test fails the job.

When a fast PR falls back to the complete suite, its ten built-dependent shards
(`test-shard-broad`) also wait for static checks to pass. If those checks fail,
the source tests can still provide diagnostics. Selected PR shards and the
shards on other runs (`test-shard`) wait for classification and build only.
Documentation checks also run independently of static results. The required
gate rejects skipped selected lanes when static checks fail. On the full tier
it also requires the deep static job.
Passing revisions retain all selected coverage. This ordering reduces peak
demand on invalid revisions but can add static-check waiting to otherwise
passing runs; it is not a measured reduction in end-to-end latency.

Core jobs have execution limits of five minutes for classification, ten minutes
for static checks, builds, docs, and report merging, and thirty minutes per
portable test shard. These limits leave headroom for cold setup and full coverage
while preventing a hung job from holding the active main run for hours. They do
not bound runner queue waiting. Timeouts still fail the required gate.

The separate `CI timings` workflow also diagnoses missing, startup-failed,
queued/running, approval-required, canceled, and failed PR CI through bounded,
read-only API scans. When the open-PR scan reaches its page budget, the workflow
can match an observed run through a complete lookup for that exact head ref.
Unverified or changing identities stay unknown.
It never closes/reopens PRs, reruns workflows, posts comments, or changes gates.
The timing manifest retains each run's event and head branch, including explicit
unknowns, so PR runs cannot consume the eligible-main comparison budget.
Its static failure report compares supported lint/duplication diagnostics with
failed main runs using exact source, ancestry, task hashes, and toolchain proof.
A match describes those diagnostics only; it does not establish that every
failure in a job came from main. Duplication reports retain the actual checker
exit result, so passing duplication checks preserve lint failures and caller
thresholds remain owned by the producer. Missing checker outcomes leave
those duplication diagnostics unclassified. Missing historical receipts remain unknown.
The reporter executes only trusted default-branch code and parses whitelisted
JSON artifact members without executing artifact content. Reports and limits
are retained in `ci-health-diagnostics`; its ten-minute job limit covers the
existing four-minute timing collection plus the bounded diagnostic stages.

Fast built shards target under ten minutes of uncontended shard-job execution.
This target excludes time waiting for dependencies and the portable-test
merge after the slowest shard. Queue time grows when more shard jobs compete
for runners. The npm download
cache stays the setup cache rather than a shared `node_modules` artifact.
`process-boundary` stays serial because process-tree sampling shares the host.
Hosted CI jobs use four workers; other hosts stay at two
because they are shared with other checks. Full qualification keeps twelve covered
shards; its longer instrumentation is outside this fast budget.

The separate `CI timings` workflow batches recent completed CI and Release runs
every six hours or on manual dispatch, and snapshots pull-request CI health across
the preceding twelve hours using full ISO 8601 timestamps within a twenty-page
request budget. If a search exceeds GitHub's 1,000-run limit, the reporter
partitions the same time window and reconciles the distinct run IDs against
the original count and observations. Incomplete coverage stays partial.
The workflow uploads `ci-job-timings-batch` with raw API pages and
a normalized point-in-time report for each collected workflow attempt, plus a
batch manifest describing examined coverage, failures, and limits. Overlapping
lookback windows may collect an attempt again; identify records by run ID and
attempt. Each batch examines at most 100 recent completed mixed-event runs per
workflow plus up to 24 completed scheduled CI runs from the same 24-hour
window. Scheduled runs have a separate listing so recent pull request and push
activity cannot fill their page. The collector selects the latest observed
attempt for each run and applies a shared four-minute API collection budget.
It runs the reporter from the trusted default branch with read-only permissions,
treating workflow runs as API data. It does not allocate a new reporter job for
every completed, cancelled, or skipped workflow. Reports separate queue
waiting (`created_at` to `started_at`) from completed execution and report
percentiles plus matched `npm ci` and artifact-step durations.
Queue excludes dependency waiting before job creation and does not establish
whether account concurrency or runner availability caused the wait. Queued jobs with
placeholder start times, skipped jobs, and missing or invalid timestamps remain
unknown. The reporter targets each selected run and attempt explicitly.
Summed job elapsed time is parallel work, not workflow wall time, CPU time,
memory usage, or billing. Step names identify samples, not complete transfer
costs. A named install step that starts with `npm ci` contributes its whole
duration, including any later commands in the same step. The timing collector's
queue, execution, and failures are independent of the required gate
and publication. CPU time and peak process-family memory are not measured by this API.

The build job saves portable Turbo outputs across runs. Linux real-system lanes
that pass `build_cache_artifact` reuse its current-run artifact; standalone dispatches restore the cross-run cache. The shared action
derives its key from `test:prepare --dry=json` task hashes, runner OS and
architecture, `.npmrc`, `.nvmrc`, and the lockfile; test-only changes can reuse compiled outputs. Every
build and verification command still runs, so Turbo checks task inputs and
rebuilds misses. A restore prefix with the same platform and toolchain permits
partial task reuse when one generator's inputs change; Turbo still invalidates
that generator's entry. Native outputs are not stored in this cache.

The build job stages and uploads `rea-build-cache` when a native package,
Windows curated, Apple artifact or reusable provider job consumes it.
Portable test shards download `rea-test-runtime`. Documentation checks restore
the cross-run Turbo cache. Windows package and capability jobs download the
same portable build as POSIX jobs. Only the Windows capabilities job keeps a
separate cache for the official compiler's typecheck in
`.turbo/windows-typecheck/`. `windows-native-build` caches
cross-compiled MinGW outputs keyed by source and fixture inputs, package
metadata, runner `ImageOS`/`ImageVersion`, and a 24-hour window starting
at 23:23 UTC. The scheduled sweep can warm the cache before midnight while
keeping the daily toolchain refresh. A delayed or skipped sweep can leave the
cache cold until the next trusted build.

The six Windows cross-build jobs check out the TypeScript paths in the
native cache key, including matching tests. When the verifier gains a source
dependency, update the key and all six checkouts together. The Git fixtures
in `ciCachePolicy.test.ts` check the paths against the verifier imports.

With the standard direct build and verification commands, edits to unrelated
npm scripts reuse the same key. Changing either command or adding a build
lifecycle hook puts the entire scripts table back in the key. The job always runs
`node --run verify:windows-native:artifact` and checks both fixtures on every
cache hit. On a miss, only pull requests with selected tests and no Windows
curated job skip the two fixture builds. Trusted cache writers build and verify
the complete set before saving it.

The key parser retains the validated `test:prepare` task identities in
`.cache/ci-build-plan.json`; staging reads this plan without starting another
Turbo run that could evict cache entries. The producer stages matching archives,
metadata, and available manifests into `.cache/ci-build-cache/`.
`portable-build-cache.json` records availability per task. Evicted or partially
missing entries are omitted as whole entries, and consumers rebuild cache misses,
including when every entry is unavailable. Malformed plans, non-file entries,
and I/O errors other than disappearance still fail publication. After a trusted
static run, superseded cross-run Turbo snapshots for that OS and architecture
are deleted down to the two newest generations. The Windows lane also runs the
official compiler's complete source typecheck with two checker threads,
independently of the accelerated Linux checker. Both lanes retain the normal
build and prepack commands, which restore matching outputs or rebuild on a cache
miss. Native
artifacts, dependency installs, package archives, and runtime verification remain
host-local. Keep platform-dependent outputs out of this shared cache.

The Windows native verifier's private-runtime ACL observer reads the owner and
access rules only in SID form, checks that every identity it compares is a
`SecurityIdentifier`, and never uses `Get-Acl` or the convenience `Access`
property, which resolves account names. Its Windows PowerShell observers call
.NET members directly and build their JSON without cmdlets, pipelines, module
autoloading, or type-table updates. The `private-runtime-acl` stderr markers
report the powershell.exe process uptime and each completed phase; inspect them
on a timeout before attributing it to startup, ACL reads, or identity lookup.
The 60-second observer deadline bounds a hung observer while covering a cold
powershell.exe start on a starved hosted runner. All ownership, DACL, and
readonly assertions remain in force. A passing retry alone does not explain a
previous timeout.

Record cold and warm preparation separately from fresh test execution when
benchmarking the optional `npm run check:pr` gate. Compare multiple runs on the
same host, including subprocess and queue costs; a cached pass is not a test
runtime measurement. A PR that touches packaging or real-system
behavior requires the applicable `verify:*` lanes; packaging and installation
changes also require `npm run verify:package`. The full-gate benchmark measures
that explicit lane, not the routine iteration requirement.

The package-update registry fixture retains its first proxy/body failure and
aborts the owned updater command. It joins the helper and installer descendants
before workspace removal. Incomplete process cleanup retains the exact owner
and workspace rather than reporting successful removal. The controlled
`packageUpdateRegistryFailure` regression needs built process modules, uses no
public registry, and checks both the primary failure and live descendant absence.

## Pull-request test selection

CI on a pull request runs static checks, the build and the portable tests the
change affects. By default, a push to `main` warms the shared static and build
caches. Scheduled fast sweeps run the complete portable suite to catch
consumers that PR selection missed. Full qualification also runs the suite on
manual dispatch, for release qualification, and on a PR labelled `ci:full`.
See [the CI schedule](../testing-lanes.md#native-platform-baseline-in-ci) for
when a scheduled run can reuse an earlier result. Add `ci:full` to a PR when its
effect reaches further than its imports show, such as runtime registration, generated files,
subprocesses or bridges. Adding the label starts full qualification at once,
and later pushes stay on the full tier while the label remains.

Fast PR classification and CodeQL language selection fetch 32 generations
of Git history by default. Branches on forks often start farther behind
`main`, so those PRs start with 1,024 generations. Each job checks that the
base and head have a single merge base and that neither side reaches a
history boundary outside its ancestry.
If either check fails, the job fetches the full history before comparing paths.
The fallback keeps the same revision and sparse checkout.

The classifier checks out its scripts, both provider case lists and, on fast
PRs, the package files for the comment parser. For test sources, the hosted job
uses Git 2.55 or newer to fetch each batch directly into the object store.
It reads the merge first so an unchanged test is available when the planner
also checks the PR head for platform gates. On older Git, fast PRs check out
the whole working tree up front and use normal reads. Local planning still
works with a regular checkout.

Fast sweeps and pushes that compare against a successful scheduled run need
the entire commit history to find a verified ancestor. The classifier fetches
the current tree during checkout and the selected ancestor's tree when it
compares paths. The job needs read access to the repository until the diff
is complete.

`scripts/ci/test-selection.mjs` owns the selection. It reads the checked-out
revision and selects:

- changed test files;
- tests that import a changed module, directly or through test-only helpers
  (non-test modules under `tests/` and `src/**/*.fixture*.ts`). Selection never
  follows production importers transitively;
- tests beside a changed module that share its stem, or that scan their
  directory with `readdir`;
- the boundary tests of a changed leaf adapter (the owner table in the same
  file), which reach their sources through the built CLI, the MCP server or a
  fake provider process;
- the verifier CDP command inventory test, when present, for changes to
  `.js`, `.mjs` or `.ts` files under `scripts/`. It scans the whole tree.
  If no other test matches, the complete suite still runs;
- tests whose text names a changed path;
- for a removed test file, the test-project inventory test
  (`tests/boundary/filesystem/ciTestProjects.test.ts`) and the tests beside the
  removed file that scan their directory. A change that only removes tests
  therefore runs these instead of the complete suite. Coverage thresholds are
  checked only by full qualification, so add `ci:full` when a removal may lower
  them.

For Vitest mocks and module loads, selection follows static relative paths
through named imports of `vi` and `vitest`, including aliases such as
`import { vi as sandbox } from "vitest"`. Ordinary `vi.method()` calls keep
their existing matching rules. For aliases, `vitest` and optional calls,
CI runs the full portable suite if the local name may be shadowed at a
call that references an affected module.

Fast PRs that change the path table in `scripts/ci/scopes.mjs` run the
routing, selection and required-job tests. If the same PR updates workflows
in `VERIFIER_WORKFLOW_OWNERS`, it also runs their shared and dedicated tests.
Test files and `CHANGELOG.md` may accompany these edits. The planner still
applies the path rules to all jobs. A missing input or test owner, a change
to job requirements in `scripts/ci/lanes.mjs`, or any other accompanying
edit keeps the full portable suite.

When a [test-only PR](../testing-lanes.md#native-platform-baseline-in-ci)
includes traceable TypeScript helpers with no dedicated lane, fast CI keeps
both native test phases if the tests require macOS. It runs every compiler
test and the affected tests that use the packaged helper. If none of the
selected files use that helper, it runs the entire packaged phase. These
PRs skip the Apple format verifiers even when a changed test is listed in
the Apple lane. Changes to Apple sources, owned fixtures or untraced helpers
keep the full Apple inventory and format checks when the lane runs.

When tests alone trigger macOS verification for a Ghidra change, fast PRs
with a selected portable suite run both native test phases and skip the
Apple format verifiers. This applies to Ghidra TypeScript sources and Java
bridge files, optionally alongside tests, the changelog, the installation
guide or Ghidra provider guides. A direct Apple input, a deletion, any other
edit or a full portable run keeps both Apple jobs when macOS is required.

Fast PRs that run portable tests for workflows in `VERIFIER_WORKFLOW_OWNERS`
select the shared workflow checks and the tests for each changed workflow.
Edits to `codeql.yml` keep the CodeQL scope tests. Edits to `nix.yml` keep the
archive, registration, toolchain and Nix workflow tests. CodeQL, Nix, website
and verifier jobs still use their own path and platform rules.

The same PR may change test files, the `workflowGit.ts` and `workflowSteps.ts`
test helpers, `CHANGELOG.md`, this guide and [Testing lanes](../testing-lanes.md).
Tests that name a changed document still run. A missing input or any other
kind of edit keeps the full suite.

Fast PRs that edit `release.yml` or `release-recovery.yml` run the shared
workflow tests and the checks for both workflows, release checkpoints,
verified packages and MCP publication. Test files, the changelog, the two
testing guides, [Releasing](releasing.md) and the `workflowGit.ts` test
helper can accompany these edits. If either workflow or a test owner is
missing, or a release script or action changes, the full portable suite
runs. Package checks and release qualification keep their own rules.

Fast PRs that edit `scripts/ci/archive-build-sources.sh` run the shared
workflow checks and the tests for all three archive consumers. The Nix,
native client registration and Termux workflows and the files listed above
can accompany the script. A missing workflow or test owner, an edit to the
Termux emulator script or any other input keeps the full portable suite.
Each workflow retains its existing triggers.

For `.github/workflows/ci.yml`, fast PRs can focus portable tests when only
steps in the static, deep static, docs, Python, reconstruction, reverse tools,
Apple artifact or native package jobs change. Edits to the Windows native build
and curated Windows steps also qualify when the changed paths already require
the package matrix, including all four Windows suites. Without that requirement,
Windows step edits keep the full portable suite.

The planner checks both the PR diff and the merge against its target.
It compares the text outside those steps
and the resolved YAML, so an anchor shared with a test job keeps the full suite
when its value changes. Missing inputs or parser errors also keep the full suite.

The manual docs build (`pages.yml`) and the mutation sweep
(`mutation.yml`) can change alongside these steps. Both share checkout
rules with CI jobs. The planner keeps the workflow checks, tests that
read the workflow and any affected tests. Mutation edits also select
the sweep and Stryker configuration tests. Other workflow edits alongside
`ci.yml` keep the full portable suite.

These edits may include tests, the changelog and the two testing guides.
The job selection rules for builds, native checks and providers still apply. Changes to the classifier, build, portable test jobs or required gate
keep the full portable suite.

On public repositories with Git 2.55 or newer, the Linux Nix and native
client jobs check out the archive script, Git attributes and Node version.
Git fetches the archive inputs in a batch and streams them into Docker at
the checked-out revision. On older Git or a private repository, checkout
provides the inputs instead. Both paths disable lazy fetching during
archive creation. Windows and Termux still build from working files.

Client and Termux archives omit TypeScript tests, their fixture modules,
unrelated verifier directories and the standalone `verify-real-*.mjs`
scripts. They keep the shared script library, the client and emulator
helpers, and the npm installer and integrity manifest used inside Termux.
The Nix archive keeps test and fixture modules and CI scripts so the
installation check can verify that Nix excludes them from the package source.

For edits to the Nix checks and VM fixtures listed in `NIX_CHECK_INPUTS`,
fast PRs run the archive, registration, toolchain and Nix workflow tests
alongside affected tests. The Nix workflow still checks both Linux
architectures. Only test files, `CHANGELOG.md`, `CONTRIBUTING.md` and the
installation guide may accompany these edits. With a complete selection,
the Nix checks do not trigger the Linux npm package baseline. Direct
package tests still require it. When only affected tests require macOS,
that host runs the selected tests. Direct Apple inputs keep both native
jobs. Package definitions, modules, toolchain inputs, unknown paths and
missing checks keep the full portable suite and package baseline.

The selector follows imports through `.mjs` and `.mts` verifiers under
`scripts/verify/` and in `scripts/verify-*`. A test importing a verifier as
`.mjs` also covers its `.mts` source. A missing TypeScript verifier or one
without a traceable test keeps the full suite. Shared script libraries
(`scripts/lib/*`) need a test and no untraced script consumer. An import
from a TypeScript verifier still requires the full suite for a library edit.

Changed Markdown, non-code `docs/` assets, issue templates, `LICENSE`, and
`licenses/` inventories outside `src/` and `tests/` select only the tests that
name them. Declarations, guard and layer
baselines (`scripts/verify/baselines/*.json`,
`scripts/lib/module-layers.baseline.json`), `.git-blame-ignore-revs`, Python
analysis-efficiency test scripts, and advertised-schema summaries select no
portable Vitest tests unless named by path, because static, Python, and build
jobs check them. `EXPLICIT_TEST_OWNERS` binds inputs with a known test suite the
selector cannot reach by imports or file names. These include non-module CLI
parity fixtures and the managed pointer rows integration test. Selection falls
back to the complete suite if a declared owner is missing.

Fast pull requests use declared tests for the read-only PR CI health reporter,
its type declaration, and the full qualification coverage encoder, range
helpers, merge provider and file reporter. The coverage tests merge real
Vitest shards and check the output and thresholds. Fast runs use
`test-blob-reporter.mjs` directly. The coverage reporter extends it for full
runs. Changes to the shared test blob or JUnit reporters still run the
complete fast suite. Use `ci:full` to collect and merge coverage across the
whole repository.

Fast PRs can also focus on one of these groups along with tests,
`CHANGELOG.md`, this guide and [Testing lanes](../testing-lanes.md).

- The module test table (`scripts/ci/test-owners.mjs`) maps source and
  helper paths to tests that exercise them. Editing the table runs every
  test it names, together with the routing and selection checks.
- The import and fixture scanner (`scripts/ci/test-references.mjs`) runs
  routing, selection and Nix workflow checks.
- The change planner (`scripts/ci/change-plan.mjs` and its declaration) runs
  routing, selection and required-job tests. Changes to the entry point
  (`plan.mjs`), the selector (`test-selection.mjs`) or the plan reader and
  shard rules (`test-plan.mjs` and its declaration) run the complete fast suite.
- The portable test report and history lookup cover report generation,
  timing history and shard sequencing.
- The static check reporter and duplicate report path helper cover diagnostics,
  task caching, typed lint and failure reports.
- The scheduled timing workflow, batch collector, failure reporter and its
  declaration cover both ends of the batch manifest, job parsing and routing.
- The shared job parser (`scripts/ci/job-timings.mjs`) runs both the
  portable report and scheduled timing tests because test history and
  failure reports read the same job pages.
- The cache retention workflow and script cover retention and cache policy.
- The Darwin gate candidate and detection scripts cover test discovery,
  reporting and selection. The native macOS tests and formats jobs still
  run, and Windows confirmation still applies.

Each group includes the shared workflow checks. Crossing groups or losing
an input or test owner restores the complete fast suite.

Fast PRs can edit the change planner, portable test selector and their
declarations without triggering the Linux installed-package check. The
same applies to the path and module test tables, import and fixture scanner,
Darwin gate scripts and cache retention script. These edits may include the
cache retention workflow, tests excluded from the build, `CHANGELOG.md`,
this guide and [Testing lanes](../testing-lanes.md). The `plan.mjs` entry
point, other edits and missing changed inputs keep the runtime baseline.
Package tests and platform rules still apply, including the Windows native
build when a Windows test needs it.

The PR falls back to the complete fast suite when it cannot decide:

- a shared production boundary (`src/process/`, `src/filesystem/`,
  `src/contracts/tool*`, `src/server/createServer*`, `src/cli.ts`,
  `scripts/ci/`) changed;
- the error classification (`src/domain/analysisError*`) changed. Boundary
  tests pin the code, category and retry class a refusal reports without
  importing it;
- any other changed input is not traced, such as workflows, package metadata,
  build and test-runner scripts, untraced `scripts/lib/` consumers, unmapped
  fixtures and data, or a `.ts` helper under `tests/support/` with no test
  consumer or declared test owner;
- no test is selected;
- more than 400 test files are selected;
- a selected file has no single owning test project.

CI schedules one `Test shard (k/n)` job per 50 selected files, rounded up.
PRs that also run package checks use one job per 100 files to reduce repeated
setup while the Windows capability suite runs. Timing history balances files
across those jobs. Each job uses exact file identity
(`scripts/ci/test-group.mjs selected`).
The separate `Source tests` job does not run, because the groups include the
selected source tests. The `Classify changes` summary gives the mode and its
reason.

The required checks still report on every PR and fail closed:

- `Portable tests` checks that the merged report contains exactly the selected
  files: none missing, none unplanned, no duplicates.
- `CI required` accepts a selected plan only for a fast `pull_request` run with
  code changes, and then requires `build` and every selected test group.
- A missing or malformed plan fails classification, the test group and the gate.
- A selected run never publishes timing history.

## Real-toolchain verification lanes

Use [Testing lanes and provider verification](../testing-lanes.md) to choose a
command for the host, provider, and workflow you changed. Record which lane
ran and which coverage was unavailable.

<!-- Keep fragment links from earlier versions of this page working. -->

- <a id="android-apk-analysis"></a>[Android APK analysis](../testing-lanes.md#android-apk-analysis)
- <a id="apktool-resource-decoding"></a>[Apktool resource decoding](../testing-lanes.md#apktool-resource-decoding)
- <a id="flutter-build-identification"></a>[Flutter build identification](../testing-lanes.md#flutter-build-identification)
- <a id="adb-device-acquisition"></a>[ADB device acquisition](../testing-lanes.md#adb-device-acquisition)
- <a id="optional-nativeaot-ghidra-analysis"></a>[Optional NativeAOT Ghidra analysis](../testing-lanes.md#optional-nativeaot-ghidra-analysis)
- <a id="ida-mcp-adapter"></a>[IDA MCP adapter](../testing-lanes.md#ida-mcp-adapter)
- <a id="binary-ninja-lane"></a>[Binary Ninja lane](../testing-lanes.md#binary-ninja-lane)
- <a id="kuna-lane"></a>[Kuna lane](../testing-lanes.md#kuna-lane)
- <a id="dos-ghidra-analysis"></a>[DOS Ghidra analysis](../testing-lanes.md#dos-ghidra-analysis)
- <a id="apple-interface-builder-archives"></a>[Apple Interface Builder archives](../testing-lanes.md#apple-interface-builder-archives)
- <a id="native-platform-baseline-in-ci"></a>[Native platform baseline in CI](../testing-lanes.md#native-platform-baseline-in-ci)
- <a id="termux-android-browser-smoke-test"></a>[Termux Android browser smoke test](../testing-lanes.md#termux-android-browser-smoke-test)
- <a id="packet-capture-analysis"></a>[Packet capture analysis](../testing-lanes.md#packet-capture-analysis)
- <a id="apple-native-metadata-and-ui"></a>[Apple native metadata and UI](../testing-lanes.md#apple-native-metadata-and-ui)
- <a id="firmware-adapters"></a>[Firmware adapters](../testing-lanes.md#firmware-adapters)
- <a id="javascript-source-recovery"></a>[JavaScript source recovery](../testing-lanes.md#javascript-source-recovery)
- <a id="captured-website-source-map-lane"></a>[Captured website source-map lane](../testing-lanes.md#captured-website-source-map-lane)
- <a id="javascript-large-output-lane"></a>[JavaScript large-output lane](../testing-lanes.md#javascript-large-output-lane)
- <a id="website-runtime-attribution-lane"></a>[Website runtime attribution lane](../testing-lanes.md#website-runtime-attribution-lane)
- <a id="offline-binary-layout"></a>[Offline binary layout](../testing-lanes.md#offline-binary-layout)
- <a id="offline-evm-interface"></a>[Offline EVM interface](../testing-lanes.md#offline-evm-interface)
- <a id="recorded-crash-evidence"></a>[Recorded crash evidence](../testing-lanes.md#recorded-crash-evidence)
- <a id="exported-environment-bundles"></a>[Exported environment bundles](../testing-lanes.md#exported-environment-bundles)
- <a id="agent-evaluation-and-conformance-records"></a>[Agent evaluation and conformance records](../testing-lanes.md#agent-evaluation-and-conformance-records)
- <a id="frida-instrumentation"></a>[Frida instrumentation](../testing-lanes.md#frida-instrumentation)
- <a id="offline-wasm-artifacts"></a>[Offline WASM artifacts](../testing-lanes.md#offline-wasm-artifacts)
