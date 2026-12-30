# Windows native controls

REA ships one Windows x64 Node-API 8 addon. Users do not compile it or install
another runtime. Ghidra and a full JDK remain bring-your-own prerequisites.
The addon uses Windows 10+ APIs. Its filesystem ownership controls admit fixed local NTFS/ReFS volumes only.

The package owns the artifact path. The loader checks the package version,
ABI, Node-API compatibility, PE architecture, and SHA-256 before loading it.
There is no environment override for loading an arbitrary native module.

The loader keeps a verified copy of the addon at
`~/.rea/cache/native/windows/<digest>/rea-windows-x64.node`. Before loading
it, REA checks that your account owns the Windows cache folder, the digest
folder and the copy, and that only your account and SYSTEM have access. REA
refuses to repair permissions if it cannot confirm ownership or if the repair
could affect unrelated files. Packaged helper processes use the same copy. Native
`loaded_image_verify` ties the loaded module to that copy by file identity
before authority is granted. `rea uninstall --purge-data` removes the folder with
the rest of `~/.rea/cache` once no REA process is running; deleting it by hand
is safe.

## Build

The artifact lane requires Linux, MinGW-w64 `x86_64-w64-mingw32-g++`,
`x86_64-w64-mingw32-dlltool`, and `tar`. It never installs these commands.
Node-API headers are reused from the build cache or downloaded from the
pinned official Node release with its published SHA-256 checked.

Run the build with the same toolchain when comparing two checkouts. The linker
uses a repository-relative output name when choosing the preferred image base,
so the checkout path does not change the addon digest. To compare both builds,
check `artifactSha256` in each `build/manifest.json`.

```sh
npm run build:windows-native
npm run verify:windows-native:artifact
npm pack
```

`build/` is ignored by Git. The npm file inventory includes only the addon and
its manifest. Release CI builds both, and `prepublishOnly` rejects a missing,
stale, mismatched, or wrong-architecture artifact. A development tarball built
without this lane reports Windows native controls as unavailable.

The build and artifact verifier also require a terminated delay-import directory
and one readable, writable delay address table in GNU ld's dedicated
`.didat` section. Both tables must end at the same slot. The rest of the
dedicated section must be zero padding. The cached module handle must start at
zero in writable image data; zero-filled image tails are allowed. Bound and
unload table RVAs and the bound timestamp must be zero, matching GNU dlltool
output. A refusal means the linker output must be rebuilt with the required
MinGW toolchain before publication.

## Compare a rebuild with a release

Every published Windows package includes the expected SHA-256 in
`package/native/windows/build/manifest.json` under `artifactSha256`.
Use the matching version of the package and verify the archive against
the registry integrity value as described below. Extract the manifest to
a separate directory. Keep your local build and its manifest in place.

Run this from the checkout root after building the addon. Replace the
last argument with the path to the extracted manifest.

```sh
npm run verify:windows-native:artifact -- --reference-manifest release/package/native/windows/build/manifest.json
```

The verifier works offline. It checks the local addon against its own
manifest and validates the reference for the same version, architecture
and ABI. A match adds `referenceManifestMatches: true` to the JSON result.
A digest mismatch exits with an error and prints both digests. Use a
manifest from an independently verified archive. A comparison alone
cannot establish who published that archive.

### Published Windows x64 addon digests

Compare `artifactSha256` from `npm run verify:windows-native:artifact` with the
row for your exact `rea-agents` version. These SHA-256 values cover the bytes of
`package/native/windows/build/rea-windows-x64.node` in the npm archive.
The registry's `dist.integrity` covers the entire archive.

| npm version | Addon SHA-256                                                      |
| ----------- | ------------------------------------------------------------------ |
| `7.2.0`     | `d6a066407b06139f3a70f33d36f8800c65dc8b5de3004775abd035d7e038b043` |
| `7.1.0`     | `d1c385aa100e18d7154fb408a59b8ed3fad12b66a365ed4c0e01948f11421506` |
| `7.0.0`     | `a07cefc9e818b7fa356c1b0634d0c7ffdf24e3292e99e0131378f1bf03c49007` |
| `6.10.1`    | `801a9994a5edaef8479d63a8ffed08c52013f5c044a6a04b0a3164cd60bee9a5` |
| `6.9.0`     | `c69d65ea75e401add3bde7929730064227367070a8e235499a22cfd70d92b33e` |
| `6.8.0`     | `6a015bfefee7fafb6cbafab659f040170848a45425bbcef6caf962fd39b6ff7b` |
| `6.7.0`     | `28e0a01f74b30232db559bf98f574be82e5c71ad36a86e4c38fe7fb448029856` |
| `6.5.0`     | `665c57ab90aef0712a6aafc423c7992a88bf608bea63b370cb30c695900f9aed` |
| `6.4.0`     | `c4fd9f377e567bcf15ba3fec3e0b0ed965d82b765a2adcdac49e46f14524b6d5` |
| `6.3.0`     | `fedfd4ce8b3e15784d1a6ef7e9ba7eb9052e8335a1c75b6d69cd7e94f29ab1f8` |
| `6.2.0`     | `fedfd4ce8b3e15784d1a6ef7e9ba7eb9052e8335a1c75b6d69cd7e94f29ab1f8` |
| `6.1.0`     | `9914815706dcd4ef94d01543e31cb0b20035e98d5011d4b4e7f8e509823c8b1d` |
| `6.0.0`     | `9914815706dcd4ef94d01543e31cb0b20035e98d5011d4b4e7f8e509823c8b1d` |
| `5.0.0`     | `f9ae5fa99de3207da630f59be2450febd60c79ed1862abfcf90e9cf080c2c977` |
| `4.1.0`     | `47a8d4d03d1cd764c68e8881aecb9cda63c8bdbc00f770e5b428f31debc83b90` |

The table covers the versions available on npm from 4.1.0 through 7.2.0
that include the addon. Two versions can contain the same addon. Releases
through [7.2.0](https://github.com/morluto/rea/releases/tag/rea-agents-7.2.0)
predate the relative linker output path. Rebuilding one of those tags in a
different checkout can change the digest even with the same compiler.

## Restore the artifact in a source checkout

The source tree omits `native/windows/build/` from Git. To run Windows
provider-backed workflows from a checkout without the MinGW build lane, extract
the two files from the published `rea-agents` tarball whose version exactly
matches the checkout's `package.json` version. Do not use `latest` or copy files
from another REA version; the loader verifies the manifest version, ABI,
architecture, and addon digest before it grants authority.

An unreleased source checkout can require new native operations while retaining
the last release's package version and ABI. Matching those numbers alone does
not establish capability compatibility. Build the artifact and manifest from
that exact checkout for its new operations. Native inspection must affirm each
required optional control; an older artifact may support other operations while
refusing the new control. For example, JavaScript source staging requires
`runtimeWriteTransient: true`. Do not replace it with immutable staging or
path-based writes to suppress an incompatibility.

Run the example for your shell from the checkout root. It reads the version
from `package.json`, checks the downloaded archive against the npm registry,
and restores the manifest and addon. The example uses a new temporary directory
and removes it when the commands finish.

In PowerShell (Windows 10+):

```powershell
$version = node -p "require('./package.json').version"
if ($LASTEXITCODE -ne 0) { throw 'Could not read the checkout version.' }
$package = "rea-agents@$version"
$manifest = 'package/native/windows/build/manifest.json'
$addon = 'package/native/windows/build/rea-windows-x64.node'
$stage = (New-Item -ItemType Directory -ErrorAction Stop -Path (
  Join-Path ([IO.Path]::GetTempPath()) "rea-windows-$([guid]::NewGuid())"
)).FullName
try {
  $expected = npm view $package dist.integrity
  if ($LASTEXITCODE -ne 0) { throw 'Could not read the npm registry digest.' }
  npm pack $package --ignore-scripts --pack-destination $stage
  if ($LASTEXITCODE -ne 0) { throw 'Could not download the matching archive.' }
  $archive = Join-Path $stage "rea-agents-$version.tgz"
  $actual = node -e "const { createHash } = require('node:crypto'); const bytes = require('node:fs').readFileSync(process.argv[1]); console.log('sha512-' + createHash('sha512').update(bytes).digest('base64'))" $archive
  if ($LASTEXITCODE -ne 0 -or $actual -cne $expected) {
    throw 'The archive digest does not match the npm registry.'
  }
  tar -xzf $archive -C $stage $manifest $addon
  if ($LASTEXITCODE -ne 0) { throw 'Could not extract the two artifact files.' }
  $destination = 'native/windows/build'
  New-Item -ItemType Directory -Force -Path $destination -ErrorAction Stop | Out-Null
  $files = (Join-Path $stage $manifest), (Join-Path $stage $addon)
  Copy-Item -LiteralPath $files -Destination $destination -Force -ErrorAction Stop
  npm run verify:windows-native:artifact
  if ($LASTEXITCODE -ne 0) { throw 'The restored Windows artifact did not pass verification.' }
} finally {
  Remove-Item -LiteralPath $stage -Recurse -Force
}
```

In POSIX shell (Git Bash or WSL):

```sh
(
  set -eu
  version=$(node -p "require('./package.json').version")
  package="rea-agents@$version"
  manifest=package/native/windows/build/manifest.json
  addon=package/native/windows/build/rea-windows-x64.node
  stage=$(mktemp -d "${TMPDIR:-/tmp}/rea-windows.XXXXXXXX")
  trap 'rm -rf -- "$stage"' EXIT
  expected=$(npm view "$package" dist.integrity)
  npm pack "$package" --ignore-scripts --pack-destination "$stage"
  archive="$stage/rea-agents-$version.tgz"
  actual=$(node -e "const { createHash } = require('node:crypto'); const bytes = require('node:fs').readFileSync(process.argv[1]); console.log('sha512-' + createHash('sha512').update(bytes).digest('base64'))" "$archive")
  if [ "$actual" != "$expected" ]; then
    printf '%s\n' 'The archive digest does not match the npm registry.' >&2
    exit 1
  fi
  tar -xzf "$archive" -C "$stage" "$manifest" "$addon"
  destination=native/windows/build
  mkdir -p "$destination"
  cp "$stage/$manifest" "$stage/$addon" "$destination/"
  npm run verify:windows-native:artifact
)
```

This is a manual recovery step. REA does not fetch or install the artifact
automatically. Alternatively, build it using the Linux/MinGW lane above.

## Diagnose private-directory self-test failures

If `rea doctor` reports `Private root DACL allows inheritance`, Windows
returned a private directory whose access list still allows inherited
permissions. Run `rea doctor` from a normal PowerShell session outside the
editor, service, or automation runner that started the failing command. If
that succeeds, compare the two launch environments with your administrator.
The private-directory check must succeed in the environment that will run REA.

## Boundaries

- Process launches use an explicit drive-absolute or ordinary UNC executable path. Relative paths and device namespaces are not accepted. These process paths do not broaden filesystem admission or private-runtime ownership.
- Opaque Node objects carry a native type tag, resource kind, and closed state.
  A pathname, serialized object, or forged handle cannot grant authority.
- Input admission opens every component with `OPEN_REPARSE_POINT`, verifies
  the actual NTFS/ReFS object, and retains handles that deny replacement and source
  writing. An admitted child keeps each ancestor nonempty; ancestor handles
  permit unrelated writes while NTFS/ReFS rejects in-place reparse conversion. Volume serial, 128-bit file ID, final handle path,
  requested path, size, and digest observations are preserved separately.
- New runtime roots and private child objects are created relative to admitted
  parent handles with `NtCreateFile`. A protected DACL and current-user owner
  are installed at creation. A creation that succeeds while Windows drops the
  protection flag is repaired: the same two-trustee DACL is re-applied with
  `PROTECTED_DACL_SECURITY_INFORMATION` and read back before the object is
  used, and a readback that still allows inheritance is refused. Readback
  permits exactly the current user and SYSTEM. Child files inherit this
  boundary; private files are also checked by handle.
- Snapshots stream through a 64 KiB buffer on a Node async worker. Cancellation
  is checked between reads, cleanup waits for settlement, and the digest
  commits to the bytes written. Descriptor and snapshot handles remain held
  until runtime cleanup.
  Snapshot ownership is single-flight per runtime: an overlapping request fails
  with `ERROR_BUSY` before acquiring cancellation ownership. The TypeScript owner
  records only the accepted promise and abort listener; aborting a rejected copy
  must not cancel the active copy.
- `PROC_THREAD_ATTRIBUTE_JOB_LIST` assigns a suspended child atomically to an
  unnamed, non-inherited Job Object. Membership and kill-on-close policy are
  checked before resume. Breakaway is disabled, and cleanup waits for all
  job members and captured output, including detached descendants.
- A launch may request a Job Object commit limit (`JOB_OBJECT_LIMIT_JOB_MEMORY`)
  as a positive, page-aligned safe-integer byte count; invalid values fail
  with `ERROR_INVALID_PARAMETER` before any process is created. Readback must
  match the requested flags and limit exactly. A private I/O completion port is
  associated with that job before the child is created; each poll drains it
  without waiting and records a sticky `memoryLimitReached` when
  `JOB_OBJECT_MSG_JOB_MEMORY_LIMIT` arrives, alongside the job's
  `peakJobMemoryBytes`. Notifications are drained before checking for exit
  and again after exit is observed, so a memory failure between those steps
  is included in the first exit report. Runtimes report a reached limit
  differently (Bun 1.4.2 exits 1
  after a JavaScript out-of-memory exception or 3 after a panic), so callers
  classify by the notification. `inspect` reports `jobMemoryLimit` only after
  creating such a job and port. An artifact without that capability refuses a
  requested limit rather than launching an unlimited process. REA requests
  limits only for its JavaScript helpers when running on Bun, which ignores
  their V8 heap flags; Node.js launches are unchanged.
- Only the suspended child's default file owner is normalized. Caller token
  privileges and ownership remain unchanged. Caller process priority is
  preserved in the child, and caller CPU affinity whenever both occupy the same
  processor group. Windows chooses a new process's group itself and rejects a
  mask belonging to another group, so a child placed elsewhere keeps that
  group's default when the caller asked for no bound of its own. A caller
  deliberately pinned to fewer processors than its group holds is a constraint
  such a child cannot express, and is refused rather than widened to that
  group's default. A mask covering its group's whole active set does not
  distinguish a caller Windows placed in that group from one that selected the
  group deliberately, so such a child can still be placed elsewhere: its
  processor count stays bounded, its group placement is not preserved, and
  neither that case nor the refusal above has a verification lane, because both
  need a host whose processors span more than one group.
  Environment names are sorted and deduplicated using Windows
  ordinal comparison, preserving their native Unicode semantics and
  caller-selected values.
- Cleanup walks locked directory objects, removes files by handle, and unlinks
  reparse entries without traversing their targets. Failed removal retains the
  root and ancestor leases for retry; a partially removed runtime accepts only
  cleanup, and its registry entry remains until removal succeeds. `CloseHandle`
  is checked. A value that is still open, or whose liveness cannot be read,
  stays with its runtime, process, or file owner and is not passed to
  `CloseHandle` again. A process pipe left in that state is treated as ended
  and is not read or written again. An open liveness probe does not prove that the object
  still belongs to that owner. A value that is no longer in the process handle table is
  dropped and is not closed again. An incomplete snapshot whose writer cannot
  be closed stays on the runtime instead of being forgotten; source handles
  that remain open after a published snapshot are closed with that runtime. An
  admitted file whose close fails stays on the private runtime and is closed
  again before that runtime's tree walk. After the root directory handle is
  released, a later close resumes with the remaining parent handles and does
  not walk from that released root. A process whose job close succeeded and
  whose later handle close failed is retried with process close alone. The
  runtime owner retries only native close failures with Win32 sharing/lock codes 32/33,
  for at most ten attempts with a 100 ms delay between attempts. Other native
  errors are returned immediately; exhausting the retry budget preserves the
  runtime owner for a later explicit close. These cleanup retries do not use an
  analysis cancellation signal and schedule up to 900 ms of backoff, in
  addition to native cleanup time. The owned root handle includes attribute-write access so cleanup can clear a
  read-only marker, matching the child cleanup handles. Normal close, cancellation,
  startup failure, and timeout release provider resources. Abrupt owner death
  kills the owned job. The Android provider additionally uses a detached helper
  that owns its private runtime directory and cleans it when the owner pipe
  closes. Other providers can leave private runtime files after owner death;
  helper death and host power loss are not transactional deletion.

Windows failures retain their constraint, requested coordinate, Win32 code,
and system message. Unsupported filesystems and reparse paths are distinct
from OS access denial and missing packaged controls.

A failed runtime-parent admission additionally reports
`runtimeAllocation: "not-started"`: no runtime directory was created. The
Windows adapter uses that fact with numeric sharing/lock codes 32/33 to retain
a retryable private-runtime failure, including after successful native
authority caching. Missing allocation evidence, other codes, and opaque error
text do not establish a safe retry. Analysis errors propagate the producer's
retry disposition through JavaScript, source-map and WABT workflows; transient
failures report `category: unavailable` and retain the original reason.
Incomplete cleanup blocks an operation retry until its owned resources settle.
The close-stage retry is separate from allocation and analysis retries: it
repeats only the existing owned cleanup operation, and does not retry provider
work or create another runtime.

Ordinary drive-absolute paths accept backslashes, forward slashes, or mixed
separators. File identity retains the original requested spelling. Separator
translation does not resolve dot components, repeated separators, or extend
the supported device/UNC namespaces; existing admission checks still apply.

The bearer-token descriptor remains under its immutable private lease until
`runtime_close` on Windows; POSIX removes the descriptor after the bridge reads
it. Job ownership guarantees process termination on owner death. Android's
detached workspace helper provides a separate cleanup owner for that provider,
but simultaneous helper death or power loss can still leave private files.
SUBST drive aliases and changing DOS-device
namespaces are outside the verified P0 scope and are not detected as a separate
alias policy. Mounted-folder paths that report a reparse tag are rejected by
component admission; broader namespace variants remain unverified. Preserve
requested and final handle coordinates rather than treating them as one identity.

## Real verification

```powershell
npm run verify:windows-native
npm run verify:ghidra:windows
```

An unpublished runtime retains its directory and parent handles if validation,
result publication, or rollback fails. Errors retain the original failure and
any rollback failure. Later runtime creation or native inspection retries that
exact owner before allocating another directory. The same owner covers the
native inspection probe. A later availability query retries failed probe cleanup;
successful admission and static artifact failures remain cached. Environment
teardown makes one final cleanup attempt and reports a persistent failure to
stderr rather than claiming the directory was removed.

CI separately builds and verifies a test-only artifact:

```sh
node scripts/build-windows-native.mjs --inspection-fixture
```

On Windows, after compiling the runtime:

```powershell
node scripts/verify-windows-native-inspection.mjs
```

This artifact injects an access-denied disposition result while using real
NTFS/ReFS directories, and separately denies post-create validation and rollback.
The verifier checks retained ownership after inspection and direct runtime
creation failures, recovery on later admission, cached successful inspection,
and cleanup on environment teardown. It
renames the retained probe and recreates its old path, checking that cleanup
removes the owned inode while preserving the replacement directory.
It does not reproduce or identify the host-dependent cause reported in #1701.
The fixture is stored under `.cache/` and is excluded from the shipped addon.

The native lane checks DACL readback independently, source write/replacement
rejection, unrelated sibling renames, reparse rejection, immutable snapshots,
asynchronous cancellation, cleanup containment,
descendant termination, unrelated-process preservation, normal exit, owner
close, forced owner exit, and Job Object commit limits: invalid limit
rejection, a 128 MiB-limited child allocating external Buffer memory that the
V8 heap flags cannot bound (limit notification, peak commit at the limit, all
members settled, with the notification present in the first native exit report
and the wrapper's exit event), and a control under the same limit that
completes normally.
A separately built `tests/fixtures/windows/processBoundary.cc` executable adds
breakaway, caller/child token and environment semantics observations and an
in-place ancestor reparse attempt. It independently reports the volume's
filesystem and persistent ACL support so the verifier can check source, runtime,
inspection and snapshot identities. When `REA_TEST_CROSS_VOLUME_SOURCE` names a
fixture on the other admitted volume, the verifier also proves that snapshot
source and destination identities remain distinct. The lane skips these
additional observations when the executable is absent, so both Windows workflows cross-build it in the same
MinGW job that builds their artifact and pass it: the capability and package
lane in `.github/workflows/ci.yml`, and the real Ghidra proof run in
`.github/workflows/real-ghidra-windows.yml`. Build it locally with any Windows
C++ compiler, or the same way they do, and pass its path:

```powershell
node scripts/verify-windows-native.mjs . C:\fixtures\process-boundary.exe
```

The capability lane runs native behavior and inspection-recovery proofs after
the verified artifact and runtime build, before the broad curated test group.
An unrelated curated failure therefore cannot hide those real native checks.
Inert PE identity fixtures are shared under `tests/fixtures/`; they exercise
artifact admission and simulated loader outcomes, never native authority.

`nonAdminRunner.cc` is a test-only launcher for an elevated development shell.
It duplicates an existing non-elevated Explorer token belonging to the same
user, creates private temporary window-station objects, and launches the test
inside a kill-on-close fixture job. It does not create accounts, modify host
policy, or change the caller's token. A real-provider claim must additionally
verify the packaged CLI and MCP on that ordinary-user token.

### Qualify runtime access across local accounts

Use an isolated, offline Windows x64 qualification VM with the matching native
artifact and compiled runtime. The hosted ACL readback is not a file-open test
under another account. This manual check needs three existing sessions on the
same VM: the ordinary local owner, a different ordinary local user, and SYSTEM.
The verifier does not create accounts, collect passwords, or elevate a caller.

Stage administrator-owned, read-only copies of `scripts/verify/windows/private-runtime-read.ps1`
and the matching `process-boundary.exe` fixture described above. In the SYSTEM
session, run only those copies from a trusted working directory. All sessions and the
fixture must be under the qualification operator's control. Choose a local
fixture parent on a supported volume where the owner can create directories
and both observers can traverse and read ordinary child files, but cannot
replace the owner's fixtures. Do not use a user's private temp directory or
grant observers access to the private runtime itself.

1. In the owner's non-elevated session, run `npm run verify:windows-private-runtime -- C:\rea-qualification C:\rea-tools\process-boundary.exe`.
   Leave it running; it prints the exact runtime path after checking the owner's reads.
2. In each of the other two Windows PowerShell sessions, run these commands. Paste the printed path at the prompt, not into the command itself.

   ```powershell
   $root = Read-Host 'Runtime path'
   & 'C:\rea-tools\private-runtime-read.ps1' -Probe 'C:\rea-tools\process-boundary.exe' -Root $root
   ```

   The probe requests only `FILE_READ_DATA`; the adjacent control grants the peer exactly that right.
   Paste each unedited, single-line JSON result into the owner's terminal. The
   adjacent control file must be readable in both sessions. A missing file,
   sharing violation, or failed control read does not count as access denied.

3. The owner reports success only after both identities are accounted for and
   closing the runtime twice leaves no runtime tree or damage to the junction target.
   EOF before both observations fails the check and releases the fixture.

The hosted capability lane also interrupts the PowerShell launcher after SYSTEM
joins its Job Object. The owner confirms that the published runtime remains
readable with observer shutdown unconfirmed. Runner cleanup verifies the temporary
accounts and scheduled tasks from both hosted cases are gone.
