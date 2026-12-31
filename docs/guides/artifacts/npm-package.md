# npm package inspection

`inspect_npm_package` / `inspect-npm-package` reads one selected local npm
package tarball (`.tgz`) before you install it. It reports the commands the
package asks npm to run during installation, the dependencies that come from
outside the npm registry, the package's name and version, and its files. It
does not install the package, run its scripts, resolve dependencies, or
contact a registry.

```bash
rea inspect-npm-package /absolute/path/to/demo-pkg-1.2.3.tgz --json
```

To get the tarball of a published package without installing it, run
`npm pack demo-pkg@1.2.3`. npm saves the `.tgz` in the current directory and
runs none of the package's scripts.

With `--detail summary --evidence_output /absolute/path/npm.json`, the CLI
saves the complete Evidence as a new bundle and prints a summary view with the
name and version, the install-time commands, the dependencies from outside the
registry, coverage, and counts of dependencies, files and limitations. MCP
`detail: "summary"` returns the same summary and retains the complete Evidence
in the session.

For automatic delivery and recovery, see the
[agent result budget](../../reference/limits-and-recovery.md#agent-result-budget).
Follow `delivery.next` when the result provides a retained-view call.

The CLI resolves relative paths against the caller's working directory. MCP
requires an absolute filesystem path and preserves that exact selection:

```json
{
  "name": "inspect_npm_package",
  "arguments": { "path": "/artifacts/demo-pkg-1.2.3.tgz" }
}
```

## Observations

The inline Evidence result contains the artifact path, SHA-256, and byte length.

### Commands that run during installation

`install_scripts` has one row for each command, with its text in `command`.

- npm runs `preinstall`, `install` and `postinstall` when it installs a
  package. `phase` names which one. Other scripts, such as `prepare` or `test`,
  do not run then and are not listed.
- When `binding.gyp` is present and `package.json` declares neither `install`
  nor `preinstall`, npm runs `node-gyp rebuild` to compile native code, unless
  `package.json` sets `gypfile` to `false`. That row has
  `source: "binding.gyp"`, because no script in `package.json` mentions it.
- `location` is `.` for the package itself. A location such as
  `node_modules/keccak` belongs to another package shipped inside this tarball.
  npm runs those commands for the packages that `bundle_dependencies` names and
  for the bundled packages those need. REA lists the commands of every bundled
  package and does not work out which ones npm reaches.

An empty list with `coverage.status: "complete"` means that nothing in this
tarball asks npm to run a command. The dependencies that npm downloads
separately can have install scripts of their own.

To see what a command such as `node install.js` does, extract the tarball into a
new directory and read the file. Extraction does not run it:

```bash
rea extract-artifact demo-pkg-1.2.3.tgz --output-root /absolute/path/demo-pkg --json
```

### Identity and dependencies

`manifest` describes the `package.json` that npm would install. It is `null`,
with a limitation, when the tarball has none or it cannot be read; the file
list is still reported.

`dependencies` has one row for each entry in `dependencies`,
`optionalDependencies` and `peerDependencies`. `spec` keeps the declared text
and `source` says where that text points, judged from its spelling:

| `source`   | Meaning                                            | Example                     |
| ---------- | -------------------------------------------------- | --------------------------- |
| `registry` | A version, range or tag from the registry          | `^1.2.0`                    |
| `alias`    | A different registry package under this name       | `npm:other-pkg@1`           |
| `git`      | A Git repository                                   | `github:user/repo`          |
| `url`      | A tarball address                                  | `https://example.com/x.tgz` |
| `path`     | A local file or directory                          | `file:../helper`            |
| `other`    | Another protocol, which npm itself may not support | `workspace:*`               |

A user name or password inside an address is removed, also from Git forms such
as `git@github.com:user/repo`. Folder paths stay as declared. A changed row has
`credentials_redacted: true`. `spec` is `null` when it could not be separated
from the rest. `devDependencies` are not installed with the package; a
limitation counts them.

### Files

`contents` lists the file entries in archive order with the stored `name`, the
`path` where npm installs the file, and its size. npm drops the first directory
of every name, whatever it is called, so both `package/index.js` and
`node/index.js` install as `index.js`. It refuses names that contain `..`, and
those rows have `path: null`. npm installs `.gitignore` as `.npmignore`, or skips
it when the archive lists that directory's `.npmignore` first. Links are not listed because npm does not extract
them; `inspect_artifact` shows them.

When several entries install to the same path, npm keeps the last one. REA
reads the last `package.json` in the archive for the same reason, and a
limitation reports how many copies there are. An earlier copy that looks
harmless is not the one npm uses.

These rules match npm 11.21.3. Other versions and other package managers can
behave differently.

## What the tarball cannot show

When npm installs from a registry, it uses the registry's own record of the
version to choose dependencies and to decide whether to run the install scripts
in `package.json`. REA does not read that record, and it can differ from the
tarball. For example, the registry record of `fsevents` 2.3.3 has an `install`
script that the published `package.json` does not. To compare the two, run
`npm view demo-pkg@1.2.3 scripts dependencies --json`.

A tarball that contains `npm-shrinkwrap.json` can also pin the versions and
download addresses that npm uses. REA reports that the file is present and does
not read it.

Names, versions and commands are what the publisher wrote. They do not show what
a command does or whether the package is safe.

## Limits and failures

| Control              | Default | Maximum         | Covers                                         |
| -------------------- | ------- | --------------- | ---------------------------------------------- |
| `max_file_bytes`     | 256 MiB | 512 MiB         | The selected file                              |
| `max_expanded_bytes` | 1 GiB   | 4 GiB minus 1 B | All bytes decompressed from it                 |
| `max_entries`        | 65536   | 262144          | Tar entries, including directories and links   |
| `max_manifest_bytes` | 4 MiB   | 16 MiB          | All `package.json` files read from the tarball |

Exceeding one of the first three fails without a partial result and names the
control to raise. The package's own `package.json` must also fit in
`max_manifest_bytes`. Bundled packages past that budget are skipped, coverage is
`partial`, and a limitation counts them.

`coverage.status` says how far to trust an empty or short list:

- `complete`: the whole archive and every selected `package.json` was read.
- `partial`: a `package.json` is missing, could not be read, or was skipped, or
  another entry replaces it where different spellings name the same file, as
  with letter case on macOS and Windows, or npm can read a tar header
  differently from REA. A limitation says which.
- `unknown`: the archive is damaged, cut off, or has bytes after its end. The
  entries before that point are reported. npm can continue past some damage that
  stops REA, so commands may be missing from the list.

A file that is neither gzip nor tar returns `unsupported_target` with
`details.failure_kind: "unrecognized"`. A tarball that ends inside its first
header returns `truncated`; download it again.

Evidence parameters retain only caller-selected controls; execution resolves omitted budgets from the documented defaults.
