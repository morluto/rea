# Flattened devicetree inspection

`inspect_devicetree` / `rea inspect-devicetree` reads a local DTB without an
engine, target execution or external tools. It supports FDT versions 16 and 17.
As [DTSpec §5.1](https://devicetree-specification.readthedocs.io/en/stable/flattened-format.html#versioning)
requires, a later version whose `last_comp_version` is 17 or lower is read with
the version 17 header layout. Other versions return `unsupported_target`.
A file of any size that does not start with the FDT magic, including an empty
file, returns `unsupported_target` with `details.failure_kind: "unsupported"`.
Exhausted budgets return `resource_constraint` without partial success.

A damaged DTB also returns `unsupported_target`. Check `details.failure_kind`
to distinguish the two size errors.

- If a block extends beyond the declared `totalsize` even though the file
  contains that many bytes, the layout is `malformed`. Select a well-formed DTB.
- If the header is shorter than the version requires or `totalsize` exceeds
  the file length, the DTB is `truncated`. A file that ends inside the
  four-byte FDT magic reports `field: "header"` and `required_bytes: 28`. Compare `details.available_bytes`
  with `details.required_bytes` and retrieve the complete file.

[DTSpec §5.4.1](https://devicetree-specification.readthedocs.io/en/stable/flattened-format.html#lexical-structure)
requires zero padding after structure node names and property values. For
example, [libfdt's node rename](https://github.com/dgibson/dtc/blob/c954f9dd835764ec69d3d9afb467c4541b47b66d/libfdt/fdt_rw.c#L253-L273)
can leave bytes from the old name after the new terminator. REA reports the
count and first file offset of nonzero padding while retaining the tree's
observations when all fields fit.

`totalsize` can also cover bytes that belong to no block, such as alignment
between blocks or free space after the strings block. `dtc` fills them with
zeros, and zeros are not reported. Nonzero bytes there make coverage `partial`,
with their count and first file offset in `limitations`. They can be appended
data, or old bytes that libfdt left behind when it edited the tree in place.

```bash
rea inspect-devicetree /artifacts/board.dtb --json
rea inspect-devicetree /artifacts/board.dtb --detail summary --evidence_output /artifacts/board-evidence.json --json
```

The complete Evidence includes the artifact SHA-256, validated header fields,
64-bit memory reservations as exact hexadecimal strings, and a flat node tree
with explicit parent paths. Each property retains its file offset, byte length,
and up to 256 raw bytes as hex. `truncated` qualifies the preview only; parsing
coverage includes the entire declared tree. Version 16 has no declared
structure size, so `header.size_dt_struct` is null.

The tree parser stops at `header.totalsize`, but `artifact.sha256` covers
the whole file. For example, append one byte to a complete 502-byte DTB
without changing its header. The report still lists the same nodes and
properties, with `artifact.bytes: 503`, `coverage.status: "partial"` and
`coverage.trailing_bytes: 1`. Changing only that last byte changes the
digest again. Check the trailing extent before attributing a digest
difference to a change in the tree.

Derived fields carry `confidence: derived`: standard ASCII string lists, scalar
phandles and cell counts, and `reg` tuples using the parent's `#address-cells`
and `#size-cells` (defaults 2 and 1). Zero-cell components are null (omitted), distinct from an encoded zero. Cell
counts above four, invalid counts and incomplete tuples remain undecoded with a
limitation. Addresses are bus-local; no `ranges` translation is attempted.
Invalid or ambiguous strings remain raw, rather than being guessed.

Read the cell counts on the immediate parent before interpreting `derived.reg`.
For example, suppose the root declares one address cell and one size cell,
and `/bus/dev` has `reg = <0x1000 0>`. The result depends on `/bus`.

- If `/bus` declares neither count, the defaults of two and one apply. The
  tuple is incomplete, so `derived.reg` is null and coverage is `partial`.
- With one address cell and one size cell, the tuple gives address
  `0x1000` and size `0x0`.
- With one address cell and zero size cells, the same bytes give two
  addresses, `0x1000` and `0x0`, each with a null size.

The summary is labeled derived and includes root compatible/model, chosen
bootargs/stdout-path and aliases. An undecodable alias retains its name with a
null path; it is not silently treated as absent. Single-cell `interrupt-parent`, `remote-endpoint` and `msi-parent`
references resolve through phandle declarations. Missing or duplicate targets
have null target paths. A node whose `phandle` and `linux,phandle` disagree
adds a limitation, and references to either value stay unresolved. A present
`phandle` or `linux,phandle` that is not one cell also adds a limitation and
leaves that node's reference identity unresolved. A malformed `linux,phandle`
prevents a valid `phandle` from resolving references, just as a malformed
`phandle` prevents `linux,phandle` from doing so. For example, a `/provider`
with `phandle = <7>` and a two-cell `linux,phandle` leaves
`interrupt-parent = <7>` unresolved. Binding-specific
reference arrays and overlays are not resolved; an empty reference list does not
prove absence of hardware links.

An `interrupt-parent` or `remote-endpoint` value must be one cell. For
example, `interrupt-parent = <7 8>` keeps its raw preview, adds a limitation
naming the node and property, and makes coverage `partial`. Neither cell
becomes a reference. A multi-cell `msi-parent` can include a device-specific
specifier, so this check skips it. For the same property names in aliases
and overlay metadata, the reader keeps the raw preview and any recognized
alias string. It leaves the derived cell and reference unset.

Check `references[].target` before following a link. A complete tree walk
can leave a reference unresolved. For example, suppose `/consumer` has
`interrupt-parent = <7>` and only `/provider` declares a phandle.

| Declaration on `/provider`                | Reference target | `coverage.status` |
| ----------------------------------------- | ---------------- | ----------------- |
| `phandle = <7>`                           | `/provider`      | `complete`        |
| `phandle = <9>`                           | `null`           | `complete`        |
| `phandle = <7>` and `linux,phandle = <9>` | `null`           | `partial`         |

All three reports keep `phandle: 7` on the reference. In the last case,
`limitations` identifies the conflicting declarations. In the second,
the tree simply has no declaration for 7.

With `detail` omitted, the CLI returns complete Evidence inline when it fits the
[agent result budget](reference/limits-and-recovery.md#agent-result-budget).
MCP uses the same budget when the session retains Evidence and offers
`inspect_analysis_view` for paging. Other MCP sessions return complete Evidence
subject to the transport limit.

Above the budget, REA can return a summary with delivery facts. Follow
`delivery.next` when present to page the complete report. If the summary is
withheld, the CLI prints the delivery facts and MCP returns
`resource_constraint` with its paging call at
`details.reported_limits.agent_budget.next`.

The CLI normally saves over-budget Evidence in its private cache. When it
returns a summary and a saved bundle, `evidence_bundle` describes that bundle.
If `delivery.retained` is `"not-retained"`,
use `delivery.rerun.retained` to rerun and save the report, or
`delivery.rerun.complete` to rerun and print it inline.

`detail: "complete"` (CLI `--detail complete`) requests full inline delivery
subject to the transport limit on MCP. For explicit CLI `--detail summary`,
pass `--evidence_output /absolute/path/board.evidence.json` to save the complete
bundle at a chosen path.

MCP `detail: summary` retains complete Evidence in the session. Follow its
`parent_evidence_id` with `inspect_analysis_view`:

```json
{
  "source": { "kind": "retained-evidence", "evidence_id": "ev_<digest>" },
  "view": {
    "kind": "devicetree",
    "collection": "properties",
    "path": "/serial@1000",
    "offset": 0,
    "limit": 32
  }
}
```

Collections are `nodes` (identity and property counts), `properties` (requires an
exact node path), `reservations`, and `references`. Pages use retained parsed
facts and do not reopen the file. Each page carries fixed-size context
(artifact, header, coverage and counts) rather than the summary strings, so a
large `bootargs` value does not repeat on every page. Source indices are scoped to the selected
collection and parent Evidence; property indices are scoped to their node.

| Input budget        | Default | Ceiling |
| ------------------- | ------: | ------: |
| `max_file_bytes`    |   4 MiB |  16 MiB |
| `max_nodes`         |   8,192 |  65,536 |
| `max_properties`    |  32,768 | 262,144 |
| `max_depth`         |      64 |     256 |
| `max_decoded_bytes` |  32 MiB | 256 MiB |

`max_decoded_bytes` bounds the estimated decoded names, paths, values and row
overhead, charged before expansion. Its minimum is 1,024 bytes.

A parser budget refusal reports `details.limit` with `control_kind: "parameter"`,
the field in `parameter`, its effective value, range and default, and
`applies_at: "next_call"`. `details.reported_limits` keeps the parser's
`boundary` and `maximum`. For example, `--max-nodes 1` reports
`{ "boundary": "max_nodes", "maximum": 1 }` and a `max_nodes` limit with
effective value 1 if the blob contains more than one node.

For a file-size refusal, `details.reported_limits` records `max_file_bytes`
and the observed size in `observed_file_bytes` when known. If that size fits
within the 16 MiB ceiling, retry with `details.limit.required_value` as
`--max-file-bytes`. A larger file reports `details.refusal.kind: "fixed_ceiling"`
with its byte ceiling in `details.refusal.limit`. Choose a DTB within that
ceiling. See [per-call resource policies](reference/limits-and-recovery.md#per-call-resource-policies-and-selection).

The reservation count also uses `max_properties`. CLI flags use kebab case,
for example `--max-nodes 16384`. View pages contain at most 256 rows and may
return fewer to fit the analysis-view byte budget. Follow `coverage.next_offset`
to continue with the same limit. A row that exceeds the view budget by itself is
returned alone if it fits the adapter's response limit.

## Verification

Synthetic tests cover v16/v17, a later version backwards compatible with v17,
malformed headers/blocks/names/tokens, resource limits, derived values, and
CLI/MCP delivery including retained pages after removing the input. The
optional real lane requires **dtc 1.8.1**:

```bash
npm run build:cached
node scripts/verify/firmware/devicetree.mjs
```

It compiles a DTS with reserved-memory, chosen, aliases and phandles, compares
REA's node paths against `dtc -I dtb -O dts`, and checks the derived report.
`REA_DTC_PATH` selects the verification executable; it is not runtime setup.

The dtc 1.8.1 lane ran on macOS arm64 with Node 26.5.0. Its seven node paths
matched the decompiled tree. The report included `model: "REA DTB verification"`,
`bootargs: "console=ttyS0"`, alias `serial0 -> /serial@1000`, reservation
`0x80000000 + 0x1000`, and a resolved reference from `/consumer` to
`/serial@1000`. The deliberately minimal remote-endpoint fixture produces dtc
graph-binding warnings; this lane verifies FDT structure and selected property
derivations, not hardware-binding validity.

A repeat run of that complete compile/decompile/CLI verification took 2.13 s
elapsed, 1.52 s user CPU and 0.27 s system CPU under `/usr/bin/time -l`. This is a
small fixture with warm filesystem caches, not a cold-start or large-board
benchmark. Peak process-family memory and whole-workflow token usage were not
measured; the sandbox denied the memory-reporting system query. No pre-feature
equivalent REA workflow exists for comparison. The pinned Node 24.22.1/npm
11.16.0 toolchain was unavailable; dependency installation used the local cache
with Node 26.5.0/npm 12.2.0 instead.
