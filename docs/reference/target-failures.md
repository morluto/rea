# Target failures

When REA cannot read a target, the target-failure model carries `details.failure_kind` to identify why. It is the primary machine identifier, in the sense of an RFC 9457 problem type. `code` is a coarse class derived from it, and `retry_class` says whether repeating the request can help. Clients should branch on `failure_kind` where present and must not parse `message`, `remediation.action` or `details.reason`.

Not every refusal with the codes below uses that model. A read that changed carries `code: "artifact_changed"` and can carry `details.integrity_check`, but the `AnalysisArtifactChangedError` projection has no `details.failure_kind`; a host permission denial carries `code: "access_denied"` and `details.system_code`, but the `AnalysisAccessDeniedError` projection has no `details.failure_kind`. Both keep the `retry_class` and `retryable` values shown below.

## Kinds

| `failure_kind` | Meaning                                                                          | `code`                      | `category`           | `retry_class`                            | What to do                                                                                                    |
| -------------- | -------------------------------------------------------------------------------- | --------------------------- | -------------------- | ---------------------------------------- | ------------------------------------------------------------------------------------------------------------- |
| `selection`    | The request names something that is not a valid target for this operation.       | `invalid_request`           | `invalid_input`      | `change_first`                           | Fix the request.                                                                                              |
| `unrecognized` | No reader for this operation recognizes the bytes.                               | `unsupported_target`        | `unsupported_target` | `never`                                  | Choose another operation or provider.                                                                         |
| `unsupported`  | A recognized format, but in a version or variant this reader does not implement. | `unsupported_target`        | `unsupported_target` | `never`                                  | Choose another operation or provider.                                                                         |
| `malformed`    | The bytes break the format's own rules.                                          | `unsupported_target`        | `unsupported_target` | `never`                                  | Choose another target, or a well-formed copy.                                                                 |
| `truncated`    | The bytes end before a structure they declare.                                   | `unsupported_target`        | `unsupported_target` | `never`                                  | Re-acquire the complete file.                                                                                 |
| `integrity`    | The bytes contradict a digest or checksum they declare.                          | `target_integrity_mismatch` | `integrity_mismatch` | `never`                                  | Get a fresh copy, or keep the observed bytes with `integrity_policy=record-and-continue` where it is offered. |
| `conflict`     | Two or more inputs each parse, but disagree. None is blamed.                     | `input_conflict`            | `invalid_input`      | `change_first`                           | Select inputs that belong together.                                                                           |
| `changed`      | The file changed while it was read.                                              | `artifact_changed`          | `integrity_mismatch` | `same_call`                              | Retry once it is stable.                                                                                      |
| `access`       | Host permissions denied the read.                                                | `access_denied`             | `unavailable`        | `change_first`                           | Grant read access.                                                                                            |
| `io`           | The host could not read the file.                                                | `host_io_failed`            | `execution_failure`  | `same_call` (transient errno) or `never` | Retry with backoff for a transient error. Otherwise check the device and file.                                |

The four target refusals share `unsupported_target` because the caller cannot use the target as it stands, and each needs a different target or tool. `failure_kind` says which. No other code covers more than one kind.

The list of kinds can grow. Handle the kinds you know, and treat any other kind by its `code`.

Inventory operations report a container, member or read range that changed during the read as `changed`, with `details.integrity_check` naming the check (`container-identity`, `member-identity`, `unpacked-entry-identity`, `read-coverage` or `traversal-coverage`). Every operation that reads a selected artifact follows the same rule. A selected target that no longer matches the one the session opened (`integrity_check: admitted-identity`) is not `changed`: it reports `artifact_operation_failed` with `retry_class: "change_first"` and `retryable: false`. Reopen the target before retrying. Any other failed integrity check is likewise not retryable unchanged.

A caller's cancellation (`cancelled`) and an admission limit (`resource_constraint`) describe the operation, not the target, so they keep their own error shapes. A result cut short by a delivery or decode limit reports code `partial`. `truncated` names only a target whose bytes end early.

## Retry

| `retry_class`  | Meaning                                                       |
| -------------- | ------------------------------------------------------------- |
| `never`        | Repeating the unchanged request cannot help.                  |
| `same_call`    | The unchanged request may succeed later. Retry with backoff.  |
| `change_first` | Only a changed request, input or host permission can succeed. |

`retry_class` is the same field every REA error reports. `retryable` is `true` exactly when `retry_class` is `same_call`.

Earlier releases also reported a separate `retry` field on target failures. It is removed; read `retry_class` instead: `backoff` is `same_call`, `after_change` is `change_first` and `none` is `never`.

## Details

Every `AnalysisTargetFailureError` reports:

- `operation`: the operation that refused the target.
- `path`: the exact file at fault. For a composite request, this is the input whose bytes failed. For a conflict, it is the primary input, and `inputs` lists all of them.
- `failure_kind`: the kind.
- `format`: the format whose owner established the failure, such as `elf`, `macho` or `pe-cli`.
- `reason`: the owner's description, for people.
- `offset` and `field`: where the failure is, when the owner knows. An `offset_space` of `"decompressed"` locates the offset in decoded bytes.
- `partial_observation`: the file's size and SHA-256, when the operation hashed the file before it refused it.

Some kinds add facts:

- `truncated` reports `available_bytes` and `required_bytes` when the owner measured them.
- `conflict` reports `inputs`, a list of `{ field, path }` entries, one for each input that disagrees. The CLI spells each `field` the way the command spells its option.

## MCP delivery

A target failure is always a `tools/call` result with `isError: true`, and its projection is the JSON text block. It is never a JSON-RPC error. A provider that throws a target failure inside a tool handler still produces this result.

## Migration

This model replaces `details.format_failure` with `failure_kind`. It also changes these codes:

- the `truncated` code to `partial`;
- `artifact_operation_failed` to `target_integrity_mismatch` or `host_io_failed`;
- `invalid_request` to `input_conflict`, for a pair of inputs that disagree.

The remaining operations move to this vocabulary area by area, and each release note lists the operations whose `code` changes. The plan is tracked in [#14239](https://github.com/morluto/rea/issues/14239).

Container and inventory readers (ZIP, ASAR, PyInstaller, .NET bundles, Node SEA, Deno and Bun standalones, Godot PCK, UnityFS, wxapkg, FIT, uImage, iNES, Android OTA payloads, ESP images, NTFS `$MFT` streams, firmware record files and others) now report damaged bytes as `malformed` or `truncated`, with the reader's `format`. Before, they reported `artifact_operation_failed` with `details.reason: "format"`. Two other things changed:

- The Playwright trace, NTFS journal, release exposure and web capture operations report a damaged selected file as `unsupported_target`, not `invalid_request`.
- `inspect_sqlite_database`, `inspect_binary_layout`, `inspect_recorded_crash` and `inspect_evm_interface` also report a damaged selected file as `unsupported_target` (`failure_kind: "malformed"`, with `format` `sqlite`, `elf`, `elf-core` or `evm-bytecode`), not `invalid_request`.
- A short read after REA measured the file is now an integrity failure with `details.integrity_check: "read-coverage"` (the file changed during the read), not a format error.
- An inventory, inspection or extraction of a container (`inventory_artifact`, `inspect_artifact`, `extract_artifact` and the bundle readers such as `inspect_keyed_archive`) reports damaged or unsupported bytes as a target failure of the selected `path`, with top-level `retry_class`, like every other operation. `details.reason` is now the owner's description, and `details.detail` is gone. Before, these refusals reported `details.reason: "malformed"`, `"truncated"` or `"unsupported"` with the description in `details.detail`, and no `path`.
- `unrecognized` means the selected reader did not recognize the file's format. `inspect_native_initializers` reports a file with neither ELF nor Mach-O magic, such as a PE file, as `unrecognized` (`format: "native-binary"`). Thin Mach-O readers, such as `inspect_macho_function_starts`, report bytes without Mach-O magic as `unrecognized` (`format: "macho"`). A recognized header that is cut off or broken stays `truncated` or `malformed`.
- A file that ends inside the four-byte ELF magic is a cut ELF image, not an unrecognized one. The native exports, hardening, initializer, DWARF, UniFFI, toolchain, Go and Rust readers report it as `truncated` with `format: "elf"`, `offset: 0`, `field: "identification"` and 16 `required_bytes`, the same failure as a file that holds the whole magic.
- The Go and Rust binary readers recognize ELF, PE and Mach-O. [`inspect_rust_binary`](../rust-binaries.md#webassembly-modules) also recognizes WebAssembly. A version 1 core module without a `.dep-v0` section succeeds with `auditable_metadata: null`. A WebAssembly component returns `unsupported_target` with `details.failure_kind` set to `unsupported`, `details.format` set to `wasm` and `details.field` set to `layer`.
- Typed reader refusals for unsupported or unrecognized formats use
  `details.failure_kind: "unsupported"` or `"unrecognized"`. Where the
  reader knows an alternative, recovery names it and
  `details.related_operations` lists it. A selected target can also return
  `target_unavailable` with `details.constraint` before a reader identifies
  a format.

Related: [settings, limits and recovery](limits-and-recovery.md) for limit failures, and `docs/user-visible-errors.csv` for every error case and its code.
