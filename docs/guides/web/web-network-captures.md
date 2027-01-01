# Historical web network captures

Use `inspect_web_network_capture` / `inspect-web-network-capture` to inspect
retained producer evidence. This is an offline operation: recorded URLs are
never fetched, and no browser or proxy listener is started.

```sh
rea inspect-web-network-capture /absolute/session.har har --json
rea inspect-web-network-capture /absolute/session.har har --record 2 --record 0 --json
```

```json
{
  "name": "inspect_web_network_capture",
  "arguments": {
    "capture_path": "/absolute/session.har",
    "format": "har",
    "record_ordinals": [2, 0]
  }
}
```

Omit ordinals to return every record. Explicit selection preserves caller order
and original zero-based producer ordinals; duplicate or out-of-range selections
are input errors. Every record is validated before selection, so selecting one
entry does not hide a malformed entry elsewhere.

A capture view's `offset` counts rows in the selected Evidence. For the
`--record 2 --record 0` example above, request one row at a time with
`limit: 1`. At `offset: 0`, `normalized_result.items[0].ordinal` is `2` and
its `location.pointer` is `/log/entries/2`. At `offset: 1`, the ordinal is
`0` and the pointer is `/log/entries/0`. Use the pointer to locate the
request in the HAR and the offset to advance through the view.

For agent discovery over MCP, request `detail: "summary"`. REA retains the
complete selected Evidence in the session and returns identity and counts.
Use `normalized_result.parent_evidence_id` with `inspect_analysis_view`:

```json
{
  "source": {
    "kind": "retained-evidence",
    "evidence_id": "<parent_evidence_id>"
  },
  "view": { "kind": "capture", "detail": "preview", "offset": 0, "limit": 20 }
}
```

Preview pages select recorded HTTP headline fields, event names/times when
present, original locations and byte descriptors; they omit headers, XML and
payload content. Choose `detail: "complete"` in that view for exact record
pages, including all sidecars. Offsets follow the parent's selected record
order; producer ordinals remain unchanged. A page may stop before its requested
row limit to fit the 1 MiB page budget. Continue from `coverage.next_offset`
until it is null. `total_records` counts the original
capture while `retained_records` and page coverage count records in the parent.
An exhausted page does not establish absence from unselected records.

Check `reported.request.url` before sharing a HAR preview. The preview
omits the separate `queryString` array, but a URL such as
`https://example.test/search?q=sample` still includes the query value.
To exclude the literal `sample`, inspect the original capture again.

```sh
rea inspect-web-network-capture session.har har --sensitive-value sample --detail complete --json
```

Page the new Evidence. Both preview and complete rows now show
`reported.request.url: null`. When the HAR also records `sample` as the
first query value, the complete row keeps the name `q` and sets its value
to `null`. Check the row's `redactions` for `/request/url` and
`/request/queryString/0/value` to distinguish these exclusions from
missing data.

Check how each field spells the value. If the query array stores
`sample phrase` and the URL contains `?q=sample%20phrase`, passing only
`--sensitive-value 'sample phrase'` clears the array value and leaves
the encoded URL visible. Supply both spellings and verify both pointers
before sharing the result.

```sh
rea inspect-web-network-capture session.har har --sensitive-value 'sample phrase' --sensitive-value 'sample%20phrase' --detail complete --json
```

Views do not reopen the file or rerun its decoder. They remain historical
Evidence if the source changes or disappears; inspect the capture again to
observe new bytes.

`inspect_web_network_capture` is an
[agent-budget operation](../../reference/limits-and-recovery.md#agent-result-budget).
With `detail` omitted, the CLI and an MCP session that retains Evidence and
offers `inspect_analysis_view` return complete Evidence inline when it fits the
agent result budget, which defaults to 32,768 compact JSON bytes. Larger
results include `delivery` facts and return a summary when it also fits. Follow
`delivery.next` when present to page the retained complete record through
`inspect_analysis_view`. When the summary is withheld, the CLI prints the
delivery facts and MCP returns `resource_constraint` with its paging call at
`details.reported_limits.agent_budget.next`. Sessions without retention or
paging return complete Evidence within the transport limit.

For CLI use, request `--detail complete`, save the inspection JSON, and pass it
as inline Evidence to `inspect-analysis-view`. Use
`--detail summary --evidence_output FILE` to save a bundle and print a compact
summary. Explicit `detail: "complete"` requests the full Evidence inline, and
explicit `detail: "summary"` requires an MCP session that retains Evidence. If a
single complete record exceeds the page budget, export the retained Evidence to
read that record in full.

If decoding completes before cancellation or private-root cleanup fails, the
failure retains the completed capture as Evidence with the requested record
selection and explicit sensitivity exclusions. Earlier decode failures remain
primary. Failed cleanup stays linked to its exact owner, including through
redaction, and its live status clears only after a confirmed retry.

## Formats and upstream profiles

Unsupported format and decoder errors identify the reported requirement and
include its source location when the decoder supplies one.

HAR uses `har-schema@2.0.0` draft-06 schemas, `ajv@8.20.0`,
`ajv-formats@3.0.1`, the `jsonc-parser` JSON visitor, and `lossless-json`
numeric representations. HAR and qlog evidence report the locked versions of both
JSON libraries in `decoder.version`.
Only the HAR 1.2 profile is supported. Unknown extensions remain reported
evidence. Duplicate object keys, including equal values and escaped spellings,
are rejected before materialization. Prototype-named members such as
`__proto__` are preserved as ordinary own JSON members without prototype
mutation. Original capture files remain unchanged.
REA owns specific schema corrections because pinned upstream schemas omit
object types and use the unrecognized `min` keyword. The pinned schema also
checks `request.url` as an RFC 3986 `uri`, while HAR 1.2 defines it only as the
absolute request URL. REA additionally admits a URL that WHATWG URL
serialization reproduces unchanged, which is how browsers record and send it,
for example with an unescaped `|` or `{` in the query. Every URL the RFC 3986
check accepts stays admitted, even when WHATWG would rewrite it, such as an
uppercase host. Spellings that fail the RFC 3986 check and that WHATWG would
rewrite, such as a backslash authority, a tab or a space, still fail.
Following
[HAR 1.2](https://github.com/ahmadnassri/har-spec/blob/81adb2fcf845e81ff3de728cf6829a0e6ad63e95/versions/1.2.md#timings),
`timings` must be an object with nonnegative `send`, `wait` and `receive`;
optional `blocked`, `dns`, `connect` and `ssl` may be absent, `-1`, or
nonnegative. Entry `time` must be nonnegative; page `onContentLoad` and `onLoad`
may be absent, `-1`, or nonnegative. `cache` must be an object, while its optional
`beforeRequest` and `afterRequest` retain their specified nullable forms.
Invalid values fail with their source JSON pointer before record selection or
sensitivity projection. Measurements are not invented or repaired. Decoder
provenance names these corrections as `har-schema-corrections@1`.
The observed mitmproxy 12.2.3/12.3.1 `SaveHar` profile can emit `postData.text: null`
for a missing request body. REA preserves that reported null, omitting the
optional field only from its validation copy for this exact producer profile;
it does not invent an empty string or body bytes.
When a request has no response, such as after a refused connection or a failed
DNS lookup, mitmproxy 12.2.3, 12.3.1 and 12.3.2 report `response.status` `0` with
an empty `response.content` and any error in `response._error`. REA keeps the
entry as recorded and fills in the required `size` and `mimeType` only in its
validation copy. The record's `limitations` say that it holds no response. Other
mitmproxy versions with such an entry stay validation failures.
The observed Playwright 1.58.2, 1.64.1, 1.65.1, 1.65.2, 1.66.0 and 1.66.1 profiles can report a bracketed IPv6
`serverIPAddress`, forwarded from Chromium's `remoteIPAddress` through
[Playwright's HAR tracer](https://github.com/microsoft/playwright/blob/v1.64.1/packages/playwright-core/src/server/har/harTracer.ts).
Chromium DevTools exports (declared as `WebInspector` `537.36`, the frozen
AppleWebKit version in Chromium's user agent) report the same bracketed form:
[its HAR writer](https://github.com/ChromeDevTools/devtools-frontend/blob/63739e8ec45ca01b9e4be9b8b05946acdadd8f1f/front_end/models/har/Log.ts)
strips the port but not the brackets.
REA preserves the original spelling in reported Evidence and removes brackets
only from its validation copy, only for these declared producers and a valid
IPv6 literal. Invalid addresses, bracketed IPv4, ports and zone identifiers remain
validation failures. Producer declarations do not authenticate origin.
The same Chromium DevTools writer reports `serverIPAddress` as `""` when a
request has no remote address, such as a refused connection, an aborted request
or an internal redirect: it copies `NetworkRequest.remoteAddress()`, which
starts empty. REA retains that empty value in reported Evidence, omits the
optional field only from its validation copy for this declared producer, and
adds a record limitation that the server address is unknown. Other producers'
empty addresses remain validation failures.
The same writer can report a negative `timings.wait`, or a negative
`timings.blocked` other than `-1`, for an internal redirect, a cached response
or a request without a response. It calculates both values from clock readings
without a lower bound. REA retains finite negative values in reported Evidence
and replaces them only in its validation copy for this declared producer. The
record's `limitations` say that a negative time is not a measurement. The rules
for other timings and other producers stay the same.
The same writer reports `null` for a page's `onContentLoad` or `onLoad` when it
recorded no such event, for example when you save the log while the page is still
loading:
[it subtracts the page start from a time that was never set](https://github.com/ChromeDevTools/devtools-frontend/blob/63739e8ec45ca01b9e4be9b8b05946acdadd8f1f/front_end/models/har/Log.ts#L69-L75).
REA retains the `null` in reported Evidence and omits the field only from
its validation copy for this declared producer. The capture's `limitations` say
that the time is unknown and that unfinished requests may be missing.
Safari exports, declared as `WebKit Web Inspector` `605.1.15` or `1.0`, report
`expires` as `""` for a response cookie without an expiry date:
[the WebKit HAR writer](https://github.com/WebKit/WebKit/blob/35617c1d20f05dcbc0ebcbb326d29723edc30105/Source/WebInspectorUI/UserInterface/Controllers/HARBuilder.js)
formats a missing date as an empty string. REA retains that value in reported
Evidence, omits the optional field only from its validation copy for these
declared producers, and adds a record limitation. An empty `expires` does not
prove a session cookie. Before
[a fix in December 2026](https://commits.webkit.org/328217@main), some WebKit
versions also wrote it when `Set-Cookie` had only `Max-Age`, and the declared
version does not tell these cases apart. REA excludes `Set-Cookie` values from the report, so
check that header in the original file. Empty values from other producers or on
request cookies, and other invalid dates, remain validation failures.
The same Safari exports can report a negative value in `timings`, such as a
`send` of `-0.41`. The writer subtracts recorded instants without a lower bound,
so a request that starts before its connection is recorded as complete has a
negative `send`. REA retains finite negative values in reported Evidence and
replaces them only in its validation copy for these declared producers. The
record's `limitations` say that a negative time is not a measurement.
For an IPv6 server, the same Safari exports report `serverIPAddress` with a dot
and the port at the end, such as `2606:2800:220:1:248:1893:25c8:1946.80`. The
writer removes a port only after a colon, and its `_serverPort` is then the last
group of the address, here `1946`. REA retains both values in reported Evidence
and removes the port only from its validation copy for these declared producers.
Other malformed addresses remain validation failures.
The observed Playwright 1.64.1, 1.65.1, 1.65.2, 1.66.0 and 1.66.1 profiles report `-1` for an entry's `time` and
for mandatory timings that they did not measure:
[their HAR writer](https://github.com/microsoft/playwright/blob/v1.65.2/packages/playwright-core/src/server/har/harTracer.ts)
starts every entry with these values. Some or all of them stay in the file for a
failed or unfinished request, a WebSocket, an open event stream, and every entry
of a `mode: "minimal"` recording. The entry `time` can then leave out the parts
that were not measured. REA keeps the reported values, replaces exactly
`-1` with zero only in the disposable validation copy, and adds a record
limitation. Other negative times remain validation failures.

A request can fail after the headers arrive. For example, a Playwright
1.65.1 entry can report `response.status: 200` alongside
`response._failureText: "net::ERR_CONTENT_LENGTH_MISMATCH"` and
`timings.receive: -1`. Check `response._failureText` and the record's `limitations` before treating the
transfer as complete or counting the receive time as zero.

Firefox DevTools exports leave out some values that HAR 1.2 requires. After a
`304` response, `cache.afterRequest` has Firefox's own fields, such as
`lastFetched` and `fetchCount`, instead of `lastAccess` and `hitCount`. Its
`expires` can be a number of seconds written as text. A request that Firefox
answered from its own cache can have an empty `timings` object with a `time` of
0, a null `request.headersSize`, or no `response.headersSize` or
`content.size`. REA accepts these omissions from Firefox 76 and later, where
[the HAR writer](https://github.com/mozilla-firefox/firefox/blob/FIREFOX_146_0_RELEASE/devtools/client/netmonitor/src/har/har-builder.js)
began to write its own cache fields as text. The reported values stay as recorded, the
changes apply only to the validation copy, and the record's `limitations` say
which values can be unknown. Other missing or malformed fields remain validation
failures.

Charles exports copy a response cookie's `expires` from its `Set-Cookie` header.
The value is then an HTTP date, such as `Thu, 01-Jan-1970 00:00:01 GMT`, where
HAR requires an ISO 8601 date. REA accepts these dates from the observed Charles
versions 4.0 to 5.2.1. The recorded text stays as it is, the change applies only
to the validation copy, and the record has a limitation. Other text in `expires`
and other producers' HTTP dates stay validation failures.

Exports from Proxyman 2.5.3, 4.14.0 and 6.7.0 report `-1` for `timings.send`,
`timings.wait` and `timings.receive`, and can report `serverIPAddress` as `""`.
HAR allows `-1` only for the optional timings. REA accepts both from these
observed versions. The reported values stay as recorded, the changes apply only
to the validation copy, and the record's `limitations` say that the times or
the server address are unknown. In the observed exports `timings.connect` is
always `1`, and `time` can be `0` for a request that received a body, so do not
read either value as a measured duration. Other negative times and other
Proxyman versions stay validation failures.

Exports from Reqable 2.8.2, 2.33.12, 3.0.38 and 3.2.23 report the same `-1`
timings and can have the same empty address. REA accepts them in the same way.
They also leave out `response.content.mimeType` when a response declares no
content type. A request without a recorded response can have a
`response.status` of `0`, no `response.statusText` and an entry `time` of `-1`.
REA fills in these fields only in the validation copy, and the record's
`limitations` say which facts are unknown. A missing `statusText` or a negative
`time` on a response with another status, and other Reqable versions, stay
validation failures.

Native mitmproxy decoding requires a caller-supplied **mitmdump 12.3.1 on
Linux**. Set its absolute executable path:

```sh
REA_MITMDUMP_COMMAND=/absolute/mitmdump rea inspect-web-network-capture /absolute/session.mitm mitmproxy --json
```

REA does not install mitmproxy. Its owned process uses a private configuration
directory, `--no-server`, and the unchanged upstream `mitmproxy.io.tnetstring`
decoder. It does not run `FlowReader` migrations or convert native states to
HAR. Raw IDs, state versions, flow types, backup states and unknown extensions
are preserved without synthesizing connections, timestamps or content. The
tested upstream source is tag `v12.3.1`, commit
`51c1d6b2d8d3367a773411eb7a3eeccec82b3ea7`; other native tool versions return
an explicit unsupported-profile diagnostic. Non-Linux native decoding is not
supported by this adapter.

## Reading Fiddler captures (`.saz`)

Fiddler Everywhere saves traffic in **Session Archive Zip (`.saz`)** files.
Inspect native SAZ directly, without installing Fiddler or converting to HAR:

```sh
rea inspect-web-network-capture /absolute/session.saz saz --json
rea inspect-web-network-capture /absolute/session.saz saz --record 0 --json
```

MCP uses the same `capture_path`, `format: "saz"`, and optional
`record_ordinals` fields as the examples above. REA pairs `raw/<id>_c.txt`
requests, `_s.txt` responses, and `_m.xml` metadata by filename stem. Archive
member names identify the source; zero-based ordinals follow each session's
first member in ZIP directory order, not its numeric ID or capture time.

If a request and response appear in separate records, compare their
`reported.session_id` strings. REA preserves leading zeros in the decimal
filename stem. For example, `raw/01_c.txt` and `raw/1_s.txt` produce two
records, each missing the other half. Pairing `raw/01_c.txt` with
`raw/01_s.txt` produces one record. An unrecognized file under `raw/`,
such as `raw/notes.txt`, causes the entire archive to be rejected even
when you select a single record.

HTTP fields and ordered duplicate headers are retained, with stored body bytes
in binary sidecars. Bodies are not dechunked or decompressed. Metadata is an
XML node tree; optional `_w.txt` and `_g.txt` files retain opaque WebSocket and
gRPC message bytes. Missing members remain null, distinct from empty bodies.
A zero-byte `_c.txt` or `_s.txt` member, which Fiddler writes for a session
without that message, is also null and adds a record limitation.
Request URLs keep one character per stored byte. A URL sent with an unescaped
`é` is reported with `Ã©`, one character for each of its two UTF-8 bytes.
See Telerik's [SAZ format reference](https://www.telerik.com/fiddler/fiddler-everywhere/documentation/knowledge-base/fiddler-archives).

## Protobuf and gRPC bodies

Selecting `record_ordinals` (CLI `--record`) also decodes retained bodies with
recognized protobuf or gRPC content types. Whole-capture inspection does not
perform this extra work. The original binary sidecar, SHA-256 and producer
ordinal remain the source; decoding adds flat body, frame and field facts.
Automatic binary Protobuf admission validates reserved MIME parameters:
`encoding` may be `binary`, while `charset` and the reserved `version` must be
absent. Illegal profiles retain the source body, add a limitation, and leave
protobuf coverage partial. Ordinary non-encoding parameters remain accepted;
an explicit framing choice interprets bytes independently of the MIME profile.
Admission follows HTTP token and quoted-string syntax: unterminated quotes and
conflicting repeated reserved parameters remain invalid. Repeated headers with
implicit binary encoding and `encoding=binary` agree without rewriting either
header. Invalid declarations remain visible even with explicit framing, and
declared gRPC bodies still receive credential checks before a MIME refusal.
HAR `mimeType` controls automatic interpretation and remains unknown when
excluded. Each visible Content-Type declaration still informs credential checks,
including when it disagrees with the HAR MIME field or another header.

Native gRPC admits only data-frame flags 0/1; gRPC-web additionally admits its
terminal trailer frame. `grpc-web-text` supports independently padded base64
chunks. Its offsets refer to **base64-decoded body bytes**; other offsets refer
to retained body bytes. Every field has a body-scoped `field_id` derived from
its byte offset, a `frame_index`, and a `parent_field_id` for schema-driven
nested messages or groups. Repeated field numbers remain separate occurrences.
Trailer blocks are parsed as HTTP field bytes. Valid UTF-8 values are retained;
when a field contains opaque non-UTF-8 bytes, that field is omitted and the
trailer frame is partial, while other valid trailer fields remain available.
The retained body and frame byte range preserve the original opaque value.

Without a schema, varints and fixed-width values retain exact unsigned decimal
representations. Length-delimited UTF-8, nested-message and packed readings
are candidates; REA does not choose one or invent field names or signedness.
Nested candidate ranges remain accessible without recursively expanding them.
Malformed messages retain the parsed prefix and an exact error offset.
Compressed frames and encoded HTTP bodies remain unknown; they are not
silently treated as empty messages.

For schema interpretation, supply a local compiled `FileDescriptorSet` and its
fully qualified message type. All imports must be included. REA never fetches
schemas or executes the selected application. Descriptor identity and parser
version remain in the body facts. Scalars, repeated numeric packing and nested
messages are interpreted alongside the unchanged wire facts; disagreements
remain explicit. Descriptor admission rejects duplicate field numbers within
each message, including nested messages and oneof fields, before schema
annotation. This does not reject repeated occurrences in captured wire bytes
or reuse of a number in a different message. Fully qualified message, enum,
service and extension names must also identify one declaration across the
descriptor set, including nested and synthetic map-entry messages. Different
packages or enclosing messages may reuse a local type name. Schema-admission
failures retain the partial capture Evidence and its original artifact identity.
REA also requires an unambiguous descriptor file identity. Repeated exact file
names are coalesced only when protobuf-es equality confirms matching field
presence, declared values and retained opaque unknown/custom-option fields.
Opaque fields must match in their retained order and bytes; REA does not
interpret them. Conflicting definitions are refused rather than selecting a
file by its position. This is REA's supplied-schema admission policy, separate
from protobuf wire validity and the [first-occurrence precedence in protoc v32.1](https://github.com/protocolbuffers/protobuf/blob/v32.1/src/google/protobuf/compiler/command_line_interface.cc#L1402).
The descriptor-set byte count and SHA-256 continue to identify the complete
original input, including repeated file facts.
Map semantics, extensions and required-field validation are
unsupported. A supplied schema does not establish the sender's actual schema.
An invalid nested interpretation records `schema_status: "invalid-message"`
and `schema_error` locally; later outer fields remain available. Valid string
contents, including a leading U+FEFF, are preserved. Descriptor wire failures
name `protobuf.schema.descriptor_set_path` with the wire reason and byte offset;
a missing selected type names `protobuf.schema.message_type`. Duplicate field
numbers in a message are refused before registry construction, independently of
declaration order. Resource exhaustion and cancellation keep their own outcomes
and previously admitted capture Evidence remains available.

```bash
# Compile your own schema with your existing protoc, including local imports:
protoc --include_imports --descriptor_set_out=/evidence/api.pb api.proto
rea inspect-web-network-capture /evidence/session.har har --record 3 \
  --protobuf-schema /evidence/api.pb --protobuf-message example.Response \
  --detail summary --evidence_output /evidence/session-evidence.json --json
```

MCP accepts the same choices as `protobuf: {schema: {descriptor_set_path:
"/evidence/api.pb", message_type: "example.Response"}}`, with explicit
`record_ordinals`. Optional `body_pointers` batch-select exact binary pointers;
`framing` can explicitly select `raw`, `grpc`, `grpc-web` or `grpc-web-text`
when MIME metadata is unavailable. CLI exposes `--protobuf-body-pointer` and
`--protobuf-framing`.

For HAR, copy the record-relative pointer from `binary_fields[].pointer`.
For example, to decode a retained Protobuf response in the second entry, use:

```sh
rea inspect-web-network-capture session.har har --record 1 \
  --protobuf-body-pointer /response/content/text --detail complete --json
```

The record's `location.pointer` is `/log/entries/1`. Prepending it to the
body pointer selects no matching body. Even then, `protobuf_coverage.status`
can be `complete` for the selected records. Check the returned record's
`protobuf[].pointer` to verify which bodies were decoded.

Filters never invent bytes excluded by source redaction. Decoding an extra
base64 layer also checks explicit exclusions; newly recognized trailer
credentials exclude the entire affected binary sidecar and its reported
encoding, preserving a redaction coordinate instead of a credential digest.
Credential checks use visible transport declarations for format-owned bodies in
selected records before descriptor reads or field expansion. The `body_pointers`
filter applies to wire interpretation. Later capacity or schema failures can
retain the sanitized source even with explicit sensitivity options. An interrupted
source pass withholds unchecked bodies from partial Evidence.
Framing overrides apply only to format-owned body coordinates and preserve
exclusions for the transport declared in MIME metadata.
Explicitly excluded or conflicting MIME metadata is not treated as absent:
automatic framing leaves such a non-empty body uninterpreted, adds a record
limitation and keeps `protobuf_coverage` partial unless `framing` is selected.
Unknown or explicitly excluded HTTP coding metadata is not treated as absent:
SAZ/native bodies remain opaque until identity coding is established. Raw
header values and retained body bytes remain available in source Evidence.
Skipping wire analysis still runs the independent credential check. If HTTP
coding metadata is unavailable and that check cannot complete, the operation
returns unavailable without publishing unchecked capture bodies as Evidence.

Use `detail: "summary"`, then `inspect_analysis_view` with its retained parent:

```json
{"kind":"protobuf","collection":"bodies","offset":0,"limit":16}
{"kind":"protobuf","collection":"frames","record_ordinals":[3],"offset":0,"limit":16}
{"kind":"protobuf","collection":"fields","record_ordinals":[3],"field_numbers":[1,4],"fields":["number","schema_name","schema_value"],"offset":0,"limit":32}
```

Filters intersect; an empty filter selects nothing. Field pages also accept
`field_ids`, `frame_indices` and `schema_names`. Default field pages omit `text`,
`schema_value` and enum alias inventories; select these columns when needed. Identity, source offset
basis and body status survive column selection. A page may contain fewer rows
than the requested limit to fit the 1 MiB analysis-view page budget; continue
from `coverage.next_offset` with the same selection until it is null. If one
selected row cannot fit, select fewer fields or narrow the selection. Complete
Evidence retains all decoded values, and ordinary capture previews expose
counts. Page exhaustion covers retained facts only; a partial source does not
establish absence.

Authenticated immutable parents reuse validation and the most recent field
filter per capture. These caches live only with retained Evidence, hold references
to existing facts and never reopen either file. Cached selector text is bounded
by retained field cardinality; larger selections use an uncached scan. Mutable
input is revalidated.
The existing 96 MiB report budget includes the original decoder reply plus
conservative charges for new facts, strings and descriptor expansion. The explicit
`protobuf_coverage` reports selected and inspected record counts, preserving
partial decoding through composed views. Capacity failure retains the source
observation as partial Evidence; cancellation yields
between bounded work batches. Real elapsed time and process-family memory
still depend on the selected capture and schema.

## Fiddler Everywhere MCP and public skills

For agent-driven traffic debugging, connect Everywhere's MCP server separately
from REA. Run a current Everywhere release with MCP access (Trial, Pro, or
higher), internet access, and a compatible MCP client. Use
**Settings > MCP Server > Coding agent**, or **Manual setup** with the generated
API key. The default endpoint is `http://localhost:8868/mcp`. See Telerik's
[MCP setup guide](https://www.telerik.com/fiddler/fiddler-everywhere/documentation/agent-tools/fiddler-mcp-server)
and [agent-skills prerequisites](https://www.telerik.com/fiddler/fiddler-everywhere/documentation/agent-tools/agent-skills).

Telerik's [public skills](https://github.com/telerik/fiddler-agent-tools) cover
installation (`fiddler-download-setup`), connection setup, and traffic analysis:

```sh
npx skills add telerik/fiddler-agent-tools --skill fiddler-mcp-setup
npx skills add telerik/fiddler-agent-tools --skill fiddler-traffic-debugging
```

After setup, reload the agent client and use the connected server's advertised
tool names and schemas. Check status, list sessions, then inspect relevant
session IDs. Set `sessionsSource` to `LiveTraffic` for HTTP(S) traffic or
`AgentCalls` for enriched LLM calls; active filters affect the session list.
For an existing run, skip the skill's pre-capture steps that replace process
filters and clear sessions. The documented MCP session sources do not provide
a saved-snapshot selector; use the SAZ workflow above for saved files. REA does
not register or wrap the Fiddler MCP server.

## Reading the evidence

- `artifact` identifies the caller-selected file and stable snapshot digest.
- `records` follow the requested order when you select records and producer
  order otherwise. Each record keeps its producer ordinal and original JSON
  pointer, byte range, or SAZ member name. No live browser transaction or
  scenario IDs are invented.
- `reported` retains the producer's fields. HAR container metadata is returned
  separately, with `log.entries` replaced by `null` and `records_pointer`
  identifying the record collection. This is an inspection representation,
  not a reconstructed HAR file.
- `numeric_literals` preserve HAR number lexemes and native integer/float
  representations, including unsafe integers and non-finite native floats.
  Values that cannot be safely represented as JSON numbers are `null` in the
  reported view. Schema-valid HAR numbers are admitted even when they cannot
  be published safely as JSON numbers; their exact lexemes remain in
  `numeric_literals`. Standard numeric fields must still satisfy the pinned
  schema, including integer requirements judged from the numeric lexeme.
- `binary_fields` retain exposed bytes, base64 and SHA-256 independently of
  declared sizes. Valid HAR `content.encoding: "base64"` is decoded exactly;
  producer-decoded Unicode text, missing text and unknown encodings do not
  establish original body bytes. Response readers expose decoded text only when
  `encoding` is absent or supported base64 bytes decode as UTF-8. Other declared
  encodings remain opaque: original text and encoding stay in Evidence, while
  replay and state extraction treat the decoded body as unavailable. A redacted
  encoding declaration does not establish plain text. See the
  [HAR content representation](https://github.com/ahmadnassri/har-spec/blob/81adb2fcf845e81ff3de728cf6829a0e6ad63e95/versions/1.2.md#content).
  Post-data parameters do not reconstruct a
  multipart body. Native byte fields also have an exact UTF-8 display view
  when valid; binary sidecars establish their actual representation. Native
  missing content and empty content remain distinct.
- For HAR responses marked `encoding: "base64"`, REA removes spaces, tabs,
  carriage returns and line feeds before checking for canonical base64.
  For example, `"Y Q=\n="` stays as reported in `response.content.text`,
  while `binary_fields[].content_base64` contains `YQ==` for the single byte
  `a`. Missing padding (`YQ`) or nonzero padding bits (`YR==`) cause
  `invalid_request` even if `--record` selects a different entry. The error's
  path names the first such entry, for example
  `/log/entries/3/response/content/text`.
- `redactions` identify known transport authentication exclusions and explicit
  sensitive-value exclusions. Redacted byte fields retain neither original
  bytes nor their digest. Unknown extension names and token-looking query
  parameters do not establish sensitivity.
  HAR authentication fields, transport URLs and base64 content are interpreted
  only inside `log.entries`. Similarly named unknown fields in the document
  container remain opaque evidence; explicit sensitive-value declarations still
  apply to both scopes.

Mark sensitive literal string/UTF-8 byte values with MCP `sensitive_values`, or
repeat CLI `--sensitive-value`. These declarations are never persisted in
Evidence parameters; the count is retained. Explicit text/UTF-8 byte matches
exclude the entire field with a reported `null` rather than substitute a text
marker or rewrite payload bytes. This prevents replacement markers from
reintroducing declared literals. The file digest identifies the original artifact
unless it matches an explicit declaration; in that case `artifact.sha256` and
Evidence `subject` are null with an explanation. A sensitive property name excludes that
entire property and its sidecars; a `scope: "property-name"` redaction points
to its actual parent. No substitute property name or child pointer is invented.
Omitted subtrees are still validated, including canonical HAR base64. Explicitly sensitive artifact
paths are empty in Evidence and omitted from locations, while the original
SHA-256 and size remain available unless the digest itself is explicitly excluded.
CLI [caller-selected paths](../../reference/mcp-contracts.md#caller-selected-paths)
are excluded independently: a sensitive capture spelling can be omitted while a
safe `descriptor_set_path` remains, and a safe relative spelling can remain even
when its resolved parent path is sensitive. Failure messages, diagnostics and cleanup
resources follow the same explicit declarations without changing error types;
sensitive issue pointers identify a real ancestor instead of a fabricated
coordinate. Header/cookie authentication values and known
transport URL userinfo are excluded structurally, including native backups.
HAR redaction and API-surface projection share the same recorded-URL parser.
Canonical userinfo spans are removed without rewriting the remaining source
text. Credential-bearing spellings without a safe raw span, such as slashless
or extra-slash HTTP URLs, are excluded as a whole transport field. Ordinary
extension text and noncredential path/query values remain unchanged.

Generated free-text limitations follow the same literal declarations, including
global, per-record and Evidence explanations added during projection. Contract
field names, typed discriminators and exact decoder identities keep their
canonical meanings; declarations do not rename formats or providers.

A HAR capture's header names, query parameter names and JSON or form body
member names that look like credentials (whole name segments such as `token`,
`secret`, `password`, `api_key`, `authorization` or `session`) and hold a
retained value are counted in a limitation that lists up to 20 of them by
record and pointer (`record 3 request header X-Api-Key`) within about 1 KiB
of text, says how many are not listed, and never names a value; the
[environment build](../../agent-environments.md) runs the same scan as its
`credential-named-members` warning. Values already excluded, such as the
standard authentication headers or declared sensitive values, are not counted.
The scan reads at most 524288 values in all across the selected records: a
body's values are bounded from its text before it is parsed, and a header
list, query string or form-parameter list is charged by its length before it
is read, so a body larger than 4 MiB of UTF-8 text, or any of these that would
take the scan past its budget, is not scanned, and a second limitation counts
them by record and side. Names do not establish sensitivity, so nothing is excluded on
them; declare the values as sensitive to exclude them. Other capture formats
are not scanned.

When a HAR request records both `postData.text` and `postData.params`,
the name scan uses one representation. For example, suppose the first
request has `mimeType: "application/json"` and a parameter named
`api_key` with a nonempty value. With `text: ""`, the scan falls back
to the parameter list and reports `record 0 request /api_key`. With
`text: "{}"`, it scans the JSON object instead. The parameter remains
in `normalized_result.records[0].reported.request.postData.params`
even though it no longer triggers a warning. Review both representations
before sharing a capture.

Historical evidence does not prove runtime attribution, execution or deployment
authenticity. Mitmproxy messages are upstream-assembled messages, not recovered
wire fragments. Native dictionary duplicate keys have the unchanged upstream
decoder's last-value semantics; this adapter does not claim to recover discarded
duplicates or the original numeric spelling of parsed native floats.

## Derived API surface

Pass retained HAR Evidence to `inspect_analysis_view` with
`view: {"kind":"api-surface","offset":0,"limit":50}`. Omitted offset and limit
are 0 and 50. The view groups request lines by method, WHATWG URL origin and
path template, sorted by origin, template and method. Query strings, fragments,
credentials, headers and bodies are not copied into groups.

Select `include_query_parameter_names: true` in the view to include distinct
observed query names per group. The default and explicit `false` omit the
`query_parameter_names` field. Selected groups include an array of
`{name, record_ordinals}` entries, sorted by Unicode code point; each name's
ordinals follow the parent's selected record order and occur once per record.
For `/products?category=books&page=1` and
`/products?category=games&sort=price`, names are `category`, `page` and `sort`.
Query values and fragments are not copied into this inventory.

The name inventory reads the query in `reported.request.url`. It does
not merge names from the HAR `request.queryString` array. For example,
suppose record 0 requests `/items?tag=a&tag=b` and record 1 requests
`/items` on the same origin with the same method. Even if both arrays list
`page`, the group reports only `{ "name": "tag", "record_ordinals": [0] }`.
Check the complete parent records for differences between the two fields.

Names use WHATWG `URLSearchParams` form-query decoding: literal `+` becomes
space, `%2B` becomes `+`, percent escapes decode as UTF-8, and empty names are
retained. Empty query pairs are ignored. Original URLs stay in parent Evidence;
name decoding does not normalize the recorded paths used for grouping.
The inventory describes observed names, without inferring required parameters,
value types or a complete API schema. Sensitive-parent refusals still apply.

Select `include_request_header_names: true` in the view to include the header,
cookie and set-cookie names recorded for each group. The default and explicit
`false` omit the `request_header_names` field. Selected groups carry
`request_headers`, `cookie_names` and `set_cookie_names`, each an array of
`{name, record_ordinals}` entries sorted by Unicode code point and listed once
per record. `request_headers` holds the `request.headers` names verbatim, so
`Accept` and `accept` stay distinct, while credential header names such as
`Authorization` and `Cookie` appear as names only. `cookie_names` holds the
`request.cookies` names and `set_cookie_names` the `response.cookies` names.
No header, cookie or set-cookie value, prefix, digest or substring is copied,
including from headers whose value was redacted at capture time. A name's
presence does not establish authentication, session semantics, a required
header or a complete header schema.

| Rule       | Exact segment format                                 | Placeholder  |
| ---------- | ---------------------------------------------------- | ------------ |
| `numeric`  | ASCII digits only                                    | `{numeric}`  |
| `uuid`     | RFC 9562 textual UUID, any version, case-insensitive | `{uuid}`     |
| `hex`      | At least 32 hexadecimal digits                       | `{hex}`      |
| `iso-date` | Valid calendar date `YYYY-MM-DD`                     | `{iso-date}` |

Rules apply in table order to the recorded, still-encoded request path, read
before WHATWG dot-segment removal, so `/a/%2e%2e/admin` and `/admin` stay distinct. Segment indexes start
at zero after the leading slash. Each matched segment lists its observed literals
and `basis: "inferred"`. `templated_groups` counts templated groups across every
page. Because paging follows the full grouping, every page is inferred Evidence
when that count is nonzero, and derived Evidence only when no group was templated. Version prefixes, short opaque IDs
and digit-bearing route names stay literal. Samples merge only when method,
origin, and exact segment rules match. The view does not infer further
cross-sample patterns.

Groups cite parent record ordinals and distinct statuses and MIME types (lowercase
type/subtype without parameters). An invalid type/subtype essence is unknown;
parameters do not affect this projection. Flags report single samples, mixed
statuses or mixed content types.
`coverage` pages groups; `records` separately reports examined, total and excluded
parent records. Ordinal subsets carry a limitation. Null URLs are excluded as
`url-redacted`; unparseable URLs, URLs without an origin, spellings without
`scheme://authority` (such as `https:host/path`), and authorities containing a
tab or newline as `url-unparseable`.
Unavailable request objects or methods are explicitly excluded. Unavailable
response fields, including HAR's `status: 0` and an empty `mimeType`, remain
unknown, not invented statuses or MIME types.

The view makes no handler-identity, schema or causality claim. It performs no
network activity. Native mitmproxy, SAZ and qlog captures return a typed unsupported error.
Parents inspected with `sensitive_values`, or whose Evidence does not record
`sensitive_value_count`, return a typed unsupported error whose reason is the
canonical token `sensitive_values_unretained`. The view would write path
templates and limitation text that it cannot check against declarations the
parent does not retain, so the refusal does not repeat declaration text.

One accumulator owns group identity, observed-value/status/MIME sets, ordinals,
exclusions and deduplicated limitations. It scans path spans without splitting
literal paths into arrays. Before schema parsing, it reserves the capture clone
and validation scratch by walking the parent without cloning it. Inline requests
borrow the Evidence value through CLI/MCP envelope validation; the application
admits the entire portable envelope before authenticated parsing or hashing. An
`evidence-file` source is read and authenticated first and then admitted like
retained Evidence, so its strings are not charged as inline envelope text: a
capture too large to project inline can be projected from its file. Before
authentication REA checks that live heap headroom holds its copies of the parsed
Evidence, and over MCP the read follows the request's cancellation.
An invalid Evidence file returns `EvidenceFileError` with the selected `path`
and `content_issues` relative to the file's JSON root; those locations do not
refer to the request's `source.path` string.
The envelope clone, hash scratch and capture clone stay charged during grouping.
Temporary URL/path/MIME/query work and retained state must
fit together within the projection representation budget: 96 MiB by default,
or `view.max_projection_bytes` (1 byte to 1 GiB) for this call. A whole group or
merge is admitted before allocating its retained sets, map entries or array
values. Fixed group storage, distinct text, exclusions and limitations count as
well as matched segments. Per-record reservations are released after each
record; repeated values do not accumulate another retained charge. Only the
requested page is materialized as output groups.
Opt-in query projection reserves parser tuples and the per-record name set
before decoding, then admits distinct retained names and source ordinals before
changing a group. Repeated names within a request retain that ordinal once.

The representation budget uses conservative storage and worst-case JSON-escaping
allowances; it is not an enforced V8 heap or process-memory limit. It is separate
from the decoder's actual reply-byte limit and MCP transport admission. Exceeding
it returns `resource_constraint` without a partial view, and `details.limit`
names `view.max_projection_bytes`. Projection stops at the first excess, so the
refusal carries no `required_value`; raise the field, or for an inline source
pass the capture as an `evidence-file`. The selected value is echoed in the
result's `view`. Limitations on the
parent envelope, capture and examined records are deduplicated onto the view.
Portable captures must retain unique ordinals within their declared total;
caller-selected subsets can preserve any requested ordinal order.

## Compare static JavaScript endpoints with HAR

`compare_static_and_observed_endpoints` answers which supplied static network
references correspond to captured request groups. Supply `application` from
`analyze_javascript_application` and `capture` from `inspect_web_network_capture`
with HAR format. Both accept inline Evidence or exact retained references.
For normal MCP investigations, request producer summaries, then pass their
`parent_evidence_id` values; large inline graphs can exceed transport admission.
Existing Evidence bundles can instead be loaded with `import_evidence_bundle`.

```json
{
  "application": {
    "kind": "retained-evidence",
    "evidence_id": "ev_<application-digest>"
  },
  "capture": {
    "kind": "retained-evidence",
    "evidence_id": "ev_<capture-digest>"
  },
  "origin": "https://api.example.test"
}
```

MCP defaults to a summary with source identities, counts, source coverage and
the complete comparison's `parent_evidence_id`. Select `detail: "complete"` for
all facts. An optional `view` can return a selected `endpoint-comparison` page
in this initial call and takes precedence over `detail`; it uses the same
projector as later retained queries. This answers a selected question without
an extra call or requiring the client's generic view-output schema preparation.
To read another page, call `inspect_analysis_view` on the retained parent:

```json
{
  "source": {
    "kind": "retained-evidence",
    "evidence_id": "ev_<comparison-digest>"
  },
  "view": {
    "kind": "endpoint-comparison",
    "collection": "static-endpoints",
    "statuses": ["unknown"],
    "fields": ["path", "status", "reason"],
    "offset": 0,
    "limit": 32
  }
}
```

Collections are `static-endpoints`, `observed-groups` and `matches`. Exact
`endpoint_ids` or `group_ids` select batches where applicable. Fields are
collection-specific; row identities always remain. Empty filters select none.
Pages classify the complete source pair before filtering, and page exhaustion
never upgrades source coverage. Observed-group pages omit potentially large
`record_ordinals` by default; explicitly select that field when needed.

Each static network **observation** is matched, not observed in this capture,
or unknown. Each unmatched observed group is reported separately. Match rows
link stable endpoint/group identities, identify `exact` or inferred
`template-compatible` basis, and name one `supporting_record_ordinal`. An exact
witness identifies a real whole path within the group; other group members can
have different literal paths. Segment-value combinations are never evidence
that a whole path occurred. Group templates use the existing API-surface owner.

`origin` is a caller assertion for root-relative targets, never a captured base
URL. Without it those targets remain unknown. Candidate values, unconfirmed
static observations, unresolved
expressions, non-URL GraphQL/tRPC operation names, non-HTTP targets and spellings
requiring URL normalization remain unknown. Known method spellings and the
EventSource/sendBeacon API definitions constrain matching; unavailable methods
stay null and multiple possible methods remain ambiguous. Fetch options and
XHR method arguments are not recovered by this comparison.
If multiple observed methods prevent pairing, those groups also stay unknown
unless another static observation establishes a match; they do not count as
observed-without-static-match.

Not-observed requires an exercised origin, every parent record retained, and
no excluded request lines. It never means hidden, unused or inaccessible.
Source-specific limitations remain accessible on the linked source Evidence;
the comparison reports their counts without copying unrelated source text.
Query strings, fragments, headers and bodies are not projected. Sensitive-parent
refusals are the same as API-surface. Sources, grouping, whole-path witnesses
and derived rows share one representation allowance, `max_projection_bytes`
(96 MiB by default, 1 byte to 1 GiB); a refusal names it in `details.limit`.
Raising it changes neither the facts nor `comparison_id`. No URL is contacted,
and this workflow does not reopen targets or rerun static analysis.

CLI uses the same comparison and standard Evidence publication. Put
`application`, `capture` and optional `origin` and `max_projection_bytes` in the
input JSON; delivery uses flags.

On the CLI, omitting `--detail` applies the
[agent result budget](../../reference/limits-and-recovery.md#agent-result-budget).
Complete Evidence returns inline when it fits. A larger result returns
`delivery` information for recovering the comparison, with a summary when
that also fits the budget. Pass
`--detail complete` to return all facts inline. An explicit `--detail summary`
or `--view` requires `--evidence_output`. The bundle keeps the comparison and
its inputs for later `inspect-analysis-view` calls.

```bash
rea compare-static-and-observed-endpoints /evidence/compare-input.json \
  --detail summary --evidence_output /evidence/comparison.json --json
```

Add `--view '{"kind":"endpoint-comparison","collection":"static-endpoints","statuses":["not-observed-in-capture"],"fields":["path","status","reason"]}'`
to return that selection immediately. CLI views require summary detail and a
bundle, preserving complete Evidence after exit.

CLI input can use retained IDs with `--evidence-bundle`. Later
`inspect-analysis-view` calls can use an `evidence-file` source pointing at the
saved bundle and the summary's complete parent ID.

## Environment manifest

Pass retained HAR Evidence to `inspect_analysis_view` with
`view: {"kind":"environment-manifest"}` to project one application's recorded
request lines into a replayable tool surface: the environment manifest that an
agent environment later serves from retained Evidence. The view reuses the
api-surface grouping, then keeps the groups on the primary origin, the origin
with the most JSON-like records (`application/json`, `application/*+json`,
`text/plain`, `text/markdown`), whose path starts with `/api/` or `/apis/` or
whose content types are JSON-like, and the write groups answered with no body
(a bodiless `204 DELETE`). Empty retained response text establishes a bodiless
write only when its encoding is understood and unredacted; an opaque or hidden
encoding leaves the body unknown. Every other group is listed under
`excluded` with reason `other-origin`, `ui-page-or-asset` or `non-json`, and
retained records without a usable request line are counted in a limitation.

The parent may instead be `capture_browser_scenario` Evidence whose scenario
selected response bodies or header values: each network transaction is then
one record, in request order, and the result names
`parent_operation: "capture_browser_scenario"` with an empty `artifact`, since
a scenario records no file. See
[agent environments](../../agent-environments.md#from-a-browser-scenario).

```json
{
  "name": "inspect_analysis_view",
  "arguments": {
    "source": { "kind": "retained-evidence", "evidence_id": "ev_..." },
    "view": {
      "kind": "environment-manifest",
      "template_rules": [
        "after-uid-literal",
        "opaque-token",
        "sibling-variance"
      ],
      "include_query_parameter_names": true
    }
  }
}
```

`origin` and `name` identify the environment; the name is the kebab-case
primary host with dots and ports replaced by hyphens, `grafana-example` for
`http://grafana.example`. Each tool carries a deterministic `name`, `method`,
`path_template`, `api_surface_template` (the four-rule template of its
earliest record), `params`, `query_parameter_names`, `body_shape`,
`statuses`, `content_types` and `record_ordinals`. `records` lists one pointer
`{ordinal, method, path, status, content_type}` per record a tool cites and
never a header, cookie or body. Tools sort by template then method.

Without `template_rules`, every `path_template` equals the api-surface
template and `params` carry the four format rules with names `id`, `uuid`,
`hash` and `date`; a repeated name gets a numeric suffix. Opt-in rules apply
only when listed, each at most once (a repeated rule is an `invalid_request`),
in this order:

| Rule                    | Applies to                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                              | Parameter                                               |
| ----------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------- |
| `after-uid-literal`     | The literal segment right after a literal `uid`, unless it is a stop word                                                                                                                                                                                                                                                                                                                                                                                                                                                               | `uid`                                                   |
| `opaque-token`          | A lowercase alphanumeric segment of twelve or more characters mixing letters and digits that is not a `v1`-style version                                                                                                                                                                                                                                                                                                                                                                                                                | `uid`                                                   |
| `sibling-pair-variance` | Groups equal in method, origin and segment count that differ in two adjacent literals right after a plural literal at index 2 or later and followed by a literal, with at least three distinct pairs and both positions varying (`/repos/{owner}/{repo}/issues`); stop words and `v1`-style versions never qualify                                                                                                                                                                                                                      | singular plural literal plus `_namespace`, then `_name` |
| `sibling-variance`      | Groups equal in method, origin and segment count that differ in one literal at index 2 or later; the siblings whose literal is identifier-like (a digit or `:`, or three or more hyphenated names under a plural literal) merge, never a stop word, and the other literals stay their own tools                                                                                                                                                                                                                                         | singular previous literal plus `_id`, else `id`         |
| `prefix-variance`       | A literal at a position that another tool, of any method or segment count, templates by one of the rules above after the same preceding segments, when the literal is one of that parameter's observed values, carries a digit and has the length and character classes (digits, lower case, upper case, each other character) of one, or has the single length of eight or more characters every observed value has and only their character classes; stop words and `v1`-style versions never qualify, and tools that now match merge | the name of the parameter it shares                     |

With `sibling-variance` selected, literal siblings within its comparison scope
fold into existing opt-in parameters as observed values unless they are stop words.
For example, select both `opaque-token` and `sibling-variance` so
`/api/folders/{uid}` lists `general` beside the recorded token. With only
`opaque-token`, `/api/folders/general` stays a separate literal tool.
A position templated by one of the four format rules
absorbs no literal, so `/api/teams/{numeric}` keeps its exact-format meaning
and `/api/teams/search` stays its own tool. Opt-in placeholders use the
parameter name; format-rule placeholders keep their api-surface spelling. Tool names are
`<method>_<literals>` with `api`, `apis`, `namespaces`, `default`, `v`-prefixed
version tokens and a `uid` literal before a parameter dropped, dotted literals
cut to their first label, `_by_<params>` appended when parameters exist,
sanitized to `[a-z0-9_]`, at most 60 characters and made unique with numeric
suffixes: `get_dashboards_by_uid`, `get_plugins_settings_by_plugin_id`.

`prefix-variance` runs last so it can share the parameters the other rules
produce: with `sibling-variance`, a `PATCH` or `DELETE` of the one entity a
session edited, `/api/v1/collections/0RZ576QZQA5KG`, becomes
`/api/v1/collections/{collection_id}` beside the reads that varied there, and
so do deeper routes such as `/api/v1/collections/{collection_id}/books`. Its
parameter is labelled `prefix-variance`, unless a merged tool templated the
position by its own rule. When parameters of different rules share a position,
a literal shares the one that observed it, else the earliest one it is spelled
like.

`sibling-variance`, `sibling-pair-variance` and `prefix-variance` compare routes of at most 32 segments; longer routes keep
their grouped templates and the manifest says so in a limitation. `body_shape`
is derived for `POST`, `PUT` and `PATCH` from the tool's earliest record when it
carries an `application/json` or `application/*+json` request body: top-level
keys and their JSON type names, never values and never nested structure; a body
on a later record adds nothing. `unknowns` always states three facts: the authorization model, response
semantics and state transitions are not established by a capture.
`templated_groups` counts tools and excluded groups with a templated segment;
whenever it is nonzero the Evidence is inferred, otherwise derived. The view
performs no network activity and replays nothing. Native mitmproxy, SAZ and
qlog captures, and parents inspected with `sensitive_values`, return the same
typed unsupported errors as the api-surface view, including the canonical
token `sensitive_values_unretained`. A `capture_browser_scenario` parent is not
refused for declaring secrets: the capture redacted them as it recorded, a
transaction whose URL was redacted is left unrepresented, and a response body
keeps the capture's redaction markers, which a manifest limitation counts.

The manifest accumulator shares the api-surface admission model: the capture
clone, the inline envelope (for an inline source), record pointers, groups, every route part, observed
values, query names and body-shape keys are admitted before allocation, and each
recorded body is charged as temporary bytes before it is parsed. Retained state and
temporary work must fit together within the same `view.max_projection_bytes`
budget, 96 MiB by default; exceeding it returns `resource_constraint` without a partial manifest.
Name a large capture with `{"kind": "evidence-file", "path": "/abs/capture.json"}`
rather than inline: response bodies the manifest never reads are then charged
once per value in the capture clone, not per character. A
`capture_browser_scenario` parent is also charged, before validation, for
checking its largest body and for the decoded text of its request bodies.

## Environment state

Pass the same parent to `inspect_analysis_view` with
`view: {"kind":"environment-state"}` to extract the initial state the
capture's reads observed, and a render plan per read tool that reproduces those
reads from it. Where the environment manifest names an application's tools, the
state holds its data: entities by type and identity, plus documents for reads
that are not entities. Use the `template_rules` of the manifest the state
accompanies so tool names match; the view groups records the same way.

```json
{
  "name": "inspect_analysis_view",
  "arguments": {
    "source": { "kind": "retained-evidence", "evidence_id": "ev_..." },
    "view": {
      "kind": "environment-state",
      "template_rules": [
        "after-uid-literal",
        "opaque-token",
        "sibling-variance"
      ]
    }
  }
}
```

The `timeline` field reports which order REA used for the primary origin.
HAR and browser scenario captures use recorded start times when all relevant
records have one. Otherwise REA uses record order. A `POST`, `PUT`, `PATCH` or `DELETE` with a
2xx or 3xx status, or no status, may change state, unless it is a `POST` whose
path has a segment such as `search`, `query`, `list`, `find`, `fuzzy`,
`count` or `stats`, which queries state instead. A type's state comes from its
successful reads that finished before the first such write under the same root:
the path's API base (the literal segments every tool sharing its first segment
has), any `v1`-style version segments, then one more segment. A read that
overlaps that write in time is left out. A write whose URL a scenario redacted
has an unknown target, so it ends the state of every type, and a limitation
counts such writes. Values from a `capture_browser_scenario` parent keep the
capture's redaction markers in place of declared secrets; the state is not
refused for them, as the manifest is not.

Each `GET` tool whose template ends in a parameter is an item tool, and its
type's `collection_template` is the template without that parameter; any other
`GET` tool is a list tool of its own template. Interior empty segments remain
meaningful: `/api/books` and `/api//books` name distinct collections. A single
trailing slash names the same collection. An item tool proves its type's
`id_field` when every initial response carries the requested path value in the
same field of one entity object (`id_basis: "path-parameter"`). The object is
the response itself or one wrapper member; failing both, it is the only element
of a one-element array at the root (pointer `/0`) or in one member
(`/<member>/0`), as in `{"posts":[{...}]}` or `{"data":[{...}]}`, provided one
of the identity names below repeats the value, since a filtered list may also
answer with one element that repeats its parent's value. Otherwise the field is
the first of `id`, `uid`, `uuid`, `_id`, `ID`, `UID`, `Id`, `guid`, `key`,
`slug` and `name` that every listed item carries as a distinct string or
number; when none does, it is the first key of the first listed item, in its
order, whose name ends in `Id` or `_id` (such as `orgId` or `user_id`), that
every item carries as a distinct string or number, and that at least one
initial response shows distinct across two or more items
(`id_basis: "field-name"`). A single listed item is distinct from nothing, and
its suffix-named fields are often foreign keys, so a list that only ever held
one item is left to a document. Empty initial lists constrain no field. A list
is the response array, or the one array of objects in an envelope that is not
itself an entity, preferring an array whose items an identity name identifies,
then an array of two or more items a suffix-named field identifies.

`entities` merge every initial observation of one identity within one
collection path: an item view's latest values win over a list view's, a view
whose latest values differ keeps them in `view_fields`, and a field whose value
changed between one tool's observations with no recorded write between is named
in the type's `volatile_fields`, keeping the latest value. A value that changed
across a write under another root may be that write's effect, so the type's
initial reads end at the earliest write within the change, reads that overlap
it are left out, and the state is extracted again once; the same holds for a
value one tool read before a write and another tool read after it, and for
repeated reads of one full request line whose list membership changes across a
write, including transitions to or from an empty list, or whose entity fields
are added or removed. A type whose reads still disagree keeps every tool a
recorded view with reason `fields-differ`. Different query strings remain distinct request lines. Sparse responses do not erase the last observation of a field supplied by another request line. Entities are ordered
by type and collection, and within a collection as the first line that lists
every entity any initial read shows in it and names no sort, direction or
random parameter (`random`, `rand`, `shuffle`, `seed`) lists them; a collection
without such a line keeps its entities' earliest sightings. That order is a
list's state order.
Every entity cites its `record_ordinals`.

`views` lists one plan per read tool in tool order:

| Shape      | Plan                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                   |
| ---------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| `item`     | The entity object at `pointer` (the root, one member, or `/0` or `/<member>/0`), the ordered `fields` the view shows and the `required_fields` every recording had (the fields include those only reads after the type's first write show, of entities that hold its identity, when no initial entity holds them, as Vikunja adds `subscription` to the tasks it creates; they are never required), and `envelope_ordinal`: the recording whose response, with the entity replaced, every item response shares, leaving out the `per_response_members` each response there mints: a top-level UUID or clock that differed on every repeat of every concrete path the view answers, with no write between, and never stayed the same on a repeat elsewhere; list views name theirs too                                                                                                                                                                                                                                                                                                                                                                                                                  |
| `list`     | The array at `pointer`, its `fields`, `membership` (`all`: every entity of the collection in state order, when each recording listed exactly that, had no query or only paging parameters (`limit`, `count`, `take`, `itemsPerPage`, `offset`, `skip`, `page`, `per_page`, `perpage`, `page_size`, `pagesize`, `maxsize`, `max_results`, `maxresults`, `size`, `start`, `_start`, `_end`, ignoring case), no item-total member (`total`, `count`, `totalCount`, `item_count`, `totalcount`, `itemcount`, `numberOfElements`, but not `total_pages` or `per_page`; a number or a string of digits; top-level, or in a top-level object beside the list such as `pageInfo.totalRows`) differing from the number listed, and no `has_more`, `next` or next-page token member set; `recorded`: the entities each recording listed, except on the lines `all_record_ordinals` names, which each meet those conditions on their own and list every entity), `counters` that equal the number listed, and `listed_ids`: top-level members that list two or more listed entities' identity values in list order (Paperless's `all`), which a rendered list sets to its own unless it is a page of more matches |
| `document` | The latest initial value of a list tool whose responses hold no identified list, when its initial reads share one request line; held in `documents` with that `path`, whether or not the capture writes it, unless its value changed across any recorded write between those reads (`fields-differ`); its `per_response_members` are the members of the value each response on that path mints                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                         |
| `recorded` | A `reason` the tool replays its recordings instead                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                     |

An item or list plan is kept only when it reproduces the latest initial
recording of each request line from the state, comparing JSON values without
regard to member order; a volatile field compares its recorded value. Each
plan lists the `checked_record_ordinals`. A request line that shows the
entities in another representation (an expanding or reducing query, or one
asking for some fields only) is left out of those checks when a query key tells
it from the others: the plan lists its latest recordings in
`projected_record_ordinals` and the keys in `projected_query_keys` (`name`,
with a `value` or `absent: true`), and serving replays calls matching them and
calls asking for fields the checked lines do not show.
Page sizes such as `maxSize`, `max_results` and `maxResults` do not become
replay keys when an item on another page has extra fields.
Otherwise the tool is a recorded view
with reason `envelope-varies`, `fields-differ` or `list-differs`; the other
reasons are `query-body` (a query `POST`, or one the capture shows only reading),
`method-replay` (a safe `HEAD`, `OPTIONS` or `TRACE` call), `no-init-recording`,
`body-unusable`, `no-identity` (an item read without a proved identity),
`path-varies` (another read under more than one path, as a template with a
parameter before its end), `query-varies` (another read of one path under
more than one query) and `rendered-oversize` (a document value whose JSON
renders to more than 256 KiB). A document holds the value of its one `path`, so for such
a template it says nothing about the template's other paths. A body is usable
when its content type is
JSON-like, it is UTF-8 text of at most 256 KiB, and every number survives native
conversion exactly. JSON member names, including `__proto__`, remain ordinary
own data members through extraction and serving.

A list view also learns, from its checked lines that do not list the whole
collection, what each query parameter does, and names the result in `query`.
Each such line is explained by the first combination of roles that lists
exactly what it recorded from the collection's initial entities:

| Role        | Parameter                                                                                                                                                                                                                                                                | Effect                                                                                                                                                                                                                                               |
| ----------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `filter`    | any other, on a `field` every listed item holds the value in; one not named like the field (`shelf`, or `shelf_id`, for `shelf`) stands only when lines giving it two different values agree on it                                                                       | entities whose field equals the value as text, or whose array field holds it directly or as an object's `id`, `slug` or `name`                                                                                                                       |
| `search`    | `q`, `query`, `search`, `searchTerm`, `term`, `keyword`(s)                                                                                                                                                                                                               | entities with one of `fields` containing the value, ignoring case; the fields are those it matched in the listed items, URLs only where nothing else matched; a term that matched no field leaves the parameter inert until another line's term does |
| `sort`      | a name asking for an order in any common spelling: `sort`, `_sort`, `sort[]`, `sort[0][field]`, `sorters[...]`, `sortBy`, `sort-column`, `sortKey`, `order`, `orderBy`, `ordering`                                                                                       | ordered by the named field (`name`, `-name`, `name:desc`, `name-ASC`) using the rules below                                                                                                                                                          |
| `direction` | a direction name (`dir`, `direction`, `sortDir`, `sortOrder`, `sortDirection`, `order_direction`, json-server's `_order`, and `order`) given `asc`, `desc`, `ascending` or `descending`; given anything else, `order` is a `sort` and the others are ordinary parameters | the sort's direction                                                                                                                                                                                                                                 |
| `limit`     | `limit`, `per_page`, `perPage`, `page_size`, `size`, `count`, `take`, `itemsPerPage`, `maxSize`, `max_results`, `maxResults`                                                                                                                                             | page size; zero or a negative value lists every match                                                                                                                                                                                                |
| `offset`    | `offset`, `start`, `_start`, `skip`                                                                                                                                                                                                                                      | matches skipped before the page                                                                                                                                                                                                                      |
| `page`      | `page`                                                                                                                                                                                                                                                                   | page number, counted from `first` (1 or 0, whichever explains the line)                                                                                                                                                                              |
| `inert`     | any that names no order or direction; never a true `reverse`, or a paging value that is not a safe integer                                                                                                                                                               | changes nothing for its recorded `values`; other values are not computed                                                                                                                                                                             |

Sorting uses the matching entities before pagination. If all present keys are
numbers, sort by numeric value. If any present key has another type, compare
present keys as case-insensitive text. For example, `10` comes before `2` in
ascending order when the matches also include a text key. Null or missing keys
do not affect how the other keys are compared. They sort last in ascending
order and first in descending order by default. Ties keep their state order.

Indexed `sort` and `sorters` parameters accept `[dir]` or `[direction]` for
the direction, so `sorters[0][field]=title&sorters[0][dir]=desc` sorts by title
in descending order.

No two parameters of one call take the same `sort`, `direction` or paging role,
and a line with more than 12 query parameters is left unexplained. Lines that
disagree on a parameter's role drop it, inert values gather and search fields
unite. `query.record_ordinals` are the lines the merged roles
reproduce, envelope and fields included, and `query.totals` the envelope
members that count every match before paging on each of them, top-level or one
level down in a paging object (`/pageInfo/totalRows`). A field such as
`numberOfElements` counts the page. An explicit total such as
`totalNumberOfItems` can count all matches when the recorded values agree.
A line the inferred roles do not reproduce keeps its recorded members.

`writes` lists one plan per tool whose request may change state, in tool
order. Its `effect` is `create` for a `POST` to a type's
`collection_template`, `update` for a `PUT`, `PATCH` or `POST` to that template
plus one trailing parameter, or to that item path plus one action segment,
`delete` for a `DELETE` to it, `document` for a `PUT`, `PATCH` or `POST` to a
document's path, an `update` or `delete` of each entity a write at the
collection names by id in its body, a `create` for a `POST` whose answer names
an id (at its top level, in an object member or in the one object of a
one-element array member) that a later item read of a type first shows (served
only with the path values its recorded call sent, unless it creates into the
type's own collection, whose path has no parameters, and a `path` rule stores
each of its path values), and otherwise `none` with reason `no-state-target`. A plan is built from the tool's first successful call: its
request body must be a usable JSON object (as response bodies are usable), or
absent for an item action (a scenario request is absent when Playwright exposed
no body and it names no `Content-Type`, which the bodies browsers send carry), and
the written entity must show in that call's response or in a later read before
the next write. Each field of a created entity gets the first rule that
explains it: generated `identity` (a sequence, UUID or token, by the recorded
value's shape), `echo` of a body member (`sorted` when the application stored
its strings in code-point order rather than as sent), `copy` of a body string of
8 or more characters, a `path` value, a `slug` of a body member, a `clock` value within 10
minutes of the request in its recorded format, a `sequence` one past the
largest value of its collection or type, and never below its `start`, a `unique` UUID, opaque token or
integer of 10 or more digits that no entity of the type holds (where every one
holds a distinct integer of the same length, as time-based ids do), a
`nested-clock` object whose clocks the request stamped, a `made-object` no
other entity of the type holds otherwise, whose `clocks` the request stamped and
whose other members hold the entity's own identity (`own`), one past the largest
value held objects show (`counts`, each from a `start`), or what every held
object shows, a `template` around
a generated value, a `reference` to an entity, or a `composed` string; other
fields keep the observed value. When the first read of a created entity before
the next write shows fields the create's answer lacks, its clocks to another
precision, or values the answer had not loaded (an empty, zero or `false` value,
Go's zero time, or an object whose members are each loaded so), the observed
entity takes them (`observation.read`, whose `unloaded` points to the values the
answer had not loaded). An item read
that agrees with the answer otherwise lends its fields and clock spellings and
no longer confirms the create; one that disagrees or omits an answer field its
item view renders still checks it. Clock agreement uses the coarser recorded
precision, including microseconds. A list read
only adds fields the answer lacks and still checks it. Serving answers a create
in its answer's shape and clock precision, with empty lists and maps the call
did not send spelled (`null`, `[]` or `{}`) as its answer spelled them and the
values it had not loaded as it answered them (unless the call sent one the plan
stores as sent), leaving out members the read added inside an object the answer
showed, and stores the fields of both,
as the item read-back shows them, with its clock precision. Updates
answer empty lists and maps they did not send as their answers spelled them
too; a member a call sent is answered as sent. An update or delete that answers
with the entity leaves out a field only later reads showed, which no initial
entity holds, when the entity does not hold it, as Vikunja's reads of tasks it
did not create show no `subscription`. A `reference` is an object
holding fields of the
entity a sent member names, as the state holds it (a parent beside `parentId`),
or a list of them, one per id a sent list names, in its order (`many`, tags
beside `tagIds`, `tagIDs` or `TAG_IDS`):
the member is accepted with any value, serving looks the entity up and refuses a
call naming one the environment does not hold or holds in more than one
collection, and the field is absent, from the entity and the create's answer,
when the call does not send the member. An id naming entities of one type in
several collections teaches no reference. Each later create widens its plan
when, explained on its own, it agrees with it: both calls show the same fields
but for a reference whose member a call without it did not send, or sent as
`null` or `[]` and stored so (one an earlier create added stays, and a call may
send the member empty as that create did; one leaving it out stores no such field
when the create the plan observes showed none), every field both rule they rule alike (an echo one showed
sorted stays sorted, unless a call stored its strings out of order as sent),
and a field neither rules holds one value, unless the later call's rule for it
spells the earlier calls' value too: a `composed` or `template` string, or a
`sequence` started at that value (`start`), as Vikunja numbers a project's tasks
past those deleted before the capture. Two `made-object` rules agree in their
clocks and own members, and a count only the later call shows starts at the
first object's value; a later create's made object must hold clocks its own
request stamped, in the rule's format. Members either call sent are accepted, only those every call sent are
required, and an echoed member a call left out takes the value that call stored
(`body.defaults`). A member one call sent and stored as sent, and another left
out and the application numbered one past the others, takes the value a call
sends, else that number (a `sequence` with `sent`), whichever call came first,
unless a call that left it out stored a fixed value (its `body.defaults`) or
the number a later call was given is not above every value an earlier create
sent in the sequence's scope (the type, or the later call's collection); an empty value a call sent is not applied to a call that leaves it out;
a later call that sends it must have stored what it sent, and the next number
follows the largest value any call took, a deleted entity's included. A member a create sent empty (`""`, `null`, `false`, `[]` or
`{}`), as a form sends a field left as it was, is not required: a call that
leaves it out is applied as sending that value (`body.blank`), unless a call
that left it out showed a default, which it then keeps. A call may send it as any
recorded call sent it empty, even after a default is learned, and one leaving it
out is applied as the earliest did, as when one create sent `false` and another
`null`. A clock rule widens to `trimmed` only when no held entity or
earlier call showed that clock at a fixed width, and a slug to spelling `&` as
the word (`ampersand: "and"`) only when no call the plan accepted nor entity the
type held dropped one. A later
create that disagrees leaves the plan as it was. A field the first create left
unexplained, such as an address whose two parts were the same text, takes the
`composed` rule a later create learns for it when that rule spells the first
create's value too, and the first create's body contract is learned again with
it. A `composed` string or `template` a later create's answer shows otherwise
or leaves out is `unexplained-change`. A create whose observed reference
differs from the
entity the plan rebuilds, whether or not it sent the reference member, is
`unexplained-change`. So is a create that left out an echoed member yet shows a
value different from the learned default, or that stored a field no rule writes
otherwise than the plan keeps it.

If several request fields produce the same slug after conversion, their
order cannot establish which one supplied it. When no higher-priority rule
explains the value, a create keeps all candidate inputs fixed. An update
that needs the ambiguous rule stays unexplained.

A `composed` string is literal text and parts read from the fields other rules
write: a field's value, its slug, or a clock's calendar digits
(`YYYYMMDDhhmmss`, `YYYYMMDD`, `YYYY-MM-DD` or `YYYY/MM/DD`, in the clock's
zone). A slug drops `&` unless the application spells it as the word, as Go's
gosimple/slug and JavaScript's slugify do (`ampersand: "and"`, on a `slug` rule
or part). When a create slugs no `&`, the entities the type holds show which,
and no `slug` rule is learned when they spell it both ways; a create whose slug
spells `&` otherwise than they do, or alongside one whose
slug neither spelling gives, has no `slug` rule; such a held slug also keeps a
later create from widening the spelling. An update learns the spelling the same way: a later update whose slug spells
`&` as the word refines a rule an earlier update learned from a name without
`&`, unless an accepted call or a held entity dropped it, and every earlier
update must still replay. An update whose slug spells no `&` takes the spelling the
entity's earlier value and the type's other entities show, as a create does,
and learns no slug rule when they spell it both ways. A create composes a string only when at least one other entity of the
type spells it with the same parts and none spells it otherwise. Where one text
could come from two sources serving could tell apart, such as an id that equals
the title's slug, the entities the type holds must leave exactly one reading. A
`composed` string that reads a field besides the generated value a `template`
would rebuild it around replaces the template. A clock format
is `trimmed` when the field's values differ only in how many fraction digits
they show and none ends a fraction in a zero, as Go spells nanoseconds: its
`fraction` is the most it shows, and serving drops trailing zeros and the point
with them. Other clocks the plan stamps take that spelling too unless their own
value shows a fixed width. A body that wraps one
object in a one-element array is that object, wrapped so on every call
(`body.envelope`). An update's members
echo when stored as sent. A clock sent back as the entity held it and stored as
a fresh clock near the call is a `clock`, and a member stored as the slug of
another member stored as sent is a `slug`, both accepted with any value, as a
whole-object write that sends what it read shows. A save that echoes an
already-derived slug or holds a clock in its own second remains compatible
with that derivation in either call order; earlier saves must also reproduce
a newly learned slug. Any other member stored
differently is accepted only with its
recorded value (`body.fixed`) and stores the value the call that showed it
recorded (the `value` of its `constant` rule), and a field it changed without
sending (an empty list or map one answer spells `null` and another `[]` or `{}`
is unchanged) must be a clock, a nested clock, an increment, a slug, a fresh `unique`
value, a `stamp` of the acting user, a value `derived` from the one member it
stores nowhere, a `reference` to the entity a sent member names (kept by a call that names the entity the field already repeats), a `composed` string whose parts read members it stored as sent
or fields it left as they were and spell the value before the call too, or for
an item action a `set` of a scalar to the value it showed (a `toggle` once a
later call flips back the boolean an earlier one set, when no call found it set
already), or, for a `PUT`, a
member it left out that the application cleared to an empty value, which calls
that leave it out then store (`body.defaults`) as long as every call that left
it out stored that value (a call naming a `reference` field's entity by its
member does not leave the field out), or the plan is
`unexplained-change`; an increment, slug, stamp, derived
value, set or toggle must hold for every call of the tool, and an action is
served only once a call found what it sets already set, or flipped back what it
toggles. A write is served only
with the query its first call sent, which serving applies to a call that
leaves a parameter out and the catalog advertises as required. Every member every call sent is required, except by `PATCH` and
`POST` updates and members a create sent empty. The state holds an update's
clock as the first read of the entity after it spells the same instant at a
coarser precision in the same zone and separator: replay and serving store every
update's clocks in the spelling of the read the plan keeps as
`observation.read`, so a later update whose read spells them otherwise
contradicts the plan, while answers keep the update's own; a create's clocks
stay as answered. A `PUT` default must agree with what every call that left the
member out stored, as its answer shows it or, where the answer leaves it out,
the read after the call.

A read on a line `query` answers is checked against the query evaluated over
the replayed state. It covers the collection only when every parameter sorts or
pages and the answer holds every match; otherwise it covers the entities it
lists, and those the line or the read listed that the state no longer holds.

The view then replays the timeline on a copy of the initial state. Modelled
writes apply their effect; only a `2xx` write is modelled or an example, and
any other write (a redirect, an unanswered or unmodelled one) leaves the entity
below whose item path it wrote unknown until a read shows it again (a whole
collection when the path names no held entity), and taints what it wrote at or
above. A read the served environment would answer from the state is compared
with its recording as the read plans are, as the whole response it would serve:
the entity or list rendered into the envelope of the item view's or the line's
base recording, with the members the state still holds. A 400, 404 or 410, a
`null` body, or an object marked deleted (`deleted`, `isDeleted` or `is_deleted`
`true`, as EspoCRM answers a read of a deleted record) agrees with an entity the
copy does not hold; such a read drops a held entity it names and adopts none,
while an initial read keeps the record it shows held, as its item read answers it.
The item view records the flag its reads set as `deleted_flag`, a field it shows
even when only a query read showed it, which serving answers by: later reads of
a served-deleted entity show it marked deleted, and a served delete answers with
the flag as its recorded answer showed it. A match confirms
the writes that changed its entity or collection since it was last read, less
those whose entity a read since showed absent, which no longer count for the
collection; a mismatch contradicts them, or, when an unmodelled write came after them, is
checked only on the members they sent; a mismatch no write explains marks the related writes since as
`side-effect`. A numeric response member that happens to equal the target ID
of a single-item update or delete could also be a count. To use it as an
ID, the simulator needs matching values for at least two distinct targets
and no conflicting reply among the single-item writes it applied.
Without that evidence, an otherwise eligible plan stays `unconfirmed`.

A plan is `served` when a read confirmed it and none
contradicted it; otherwise its `reason` is the first of its build reason
(`no-call`, `body-unusable`, `no-observation`, `unexplained-change`),
`contradicted` (with `contradicted_by`), `side-effect`, `unconfirmed` and `incomplete-entities` (an update or delete that answers with the entity, when no initial entity holds every field its recorded answer shows but those only later reads showed, counting for an update the fields its rules write, so it could answer only for entities the environment created). An otherwise served plan whose learned rules generate clock values is withheld with `unknown-clock` when no global clock start is established; its learned rules and confirming reads remain retained.
`checked_record_ordinals` lists the confirming reads, `insert` places created
entities (sorted by a field the collection's recorded order shows, else last;
a create a whole listing in collection order placed last is placed again by a
field a later such listing shows it sorted by and no earlier one ruled out, the
type's id field last),
and `write_clock` is the end of the last timed record, to the next second, when
all request completions are known; otherwise it is null. An
update that writes the field its type's creates are sorted by moves its entity
to where the new value sorts (its own `insert`); a bulk update moves each entity
it writes in turn, as replay applies them. When a read listing the whole
collection in its own order, not one its query sorts, fails after an update and the type's creates are not sorted by a field
that update writes, the view tries the order serving gives when each write since
a list in the collection's own order showed its entity moves it in turn by such a
field, against the others' values before their own writes, when
the entities no write has changed since a list in the collection's own order last
showed them already follow it, as serving moves only the entities a write
changes, and unless an earlier read listing the whole collection in its own
order showed a write that changed such a field where moving it by that order
would not have put it, a create was placed by a sort that excludes it, or a read listing the whole
collection in its own order, not one its query sorts, that placed a create did
not follow it; on a match, the type's creates
and updates take that order, as Grafana keeps folders by title though no earlier
read could tell that from creation order, or from id order where both ascend.
An update moves its entity by its creates' sort only when a list read showed a
create placed, in replay as in serving, so no read confirms an update by a sort
a create only guessed from the initial order.

Values in the state are recorded data, so the view refuses the same parents as
the manifest, including those inspected with `sensitive_values`, and a
`capture_browser_scenario` parent must have selected response bodies. Types and
identity are inferences, so the Evidence is always inferred. `unknowns` states
that the state establishes no authorization model, no way the application
computes responses or derived values, and write effects only as modelled from
recorded calls. The state
accumulator charges the manifest's admission and grouping, every record line,
each body as temporary bytes before it is decoded and parsed, and every value
it keeps, within the same `view.max_projection_bytes` budget. Documents hold whole recorded response
values whose recorded text and rendered JSON are each at most 256 KiB, so a
capture with many read-only paths yields a correspondingly larger state result.
The view performs no network activity and serves nothing; `rea environment-serve`
derives it from the capture at startup, serves read tools and the served write
plans from it and loads replacement states through the AgentEnv data plane, as
[serve from the state](../../agent-environments.md#serve-from-the-state) describes.

## Environment coverage

`view: {"kind":"environment-coverage"}` with the same `template_rules` reports
what the state an environment derives from the parent would serve, without the
state's entities: `reads.state` counts read tools answered from the state,
`reads.recorded` those that replay their recordings with
`reads.recorded_reasons` per view reason, `writes.served` lists the write tools
whose effect later reads confirmed, and `writes.withheld` lists every other
write tool with its reason, the record its plan was built from
(`exemplar_ordinal`), the read that disagreed (`contradicted_by`) and a `hint`
about what to record next. Hints are advice; they never change what is served.
The view projects the environment-state view and summarizes it, so it refuses
every parent that view refuses, with the same errors, and it is always
inferred. Call it after each recording to see which writes an environment
built from it would serve. It does not apply the serve-time admission checks:
an environment whose served catalog exceeds the discovery budget, or whose
state exceeds what `data/add` loads, serves replay, and `rea environment-build`
then reports `coverage: null`; otherwise the build prints this summary as its
`coverage`. See
[Build a bundle in one step](../../agent-environments.md#build-a-bundle-in-one-step)
for the hint per reason.

## Resource and lifecycle boundaries

Complete evidence defaults to a 32 MiB input, 96 MiB decoder reply and
64-level nesting allowance. Set `max_input_bytes`, `max_reply_bytes` or
`max_nesting_depth` on the next `inspect_web_network_capture` call to change
that operation's policy; CLI equivalents are `--max-input-bytes`,
`--max-reply-bytes` and `--max-nesting-depth`. No REA restart is required.
Byte allowances are positive safe integers; nesting is bounded by REA's
advertised maximum of 996 levels, derived by reserving four enclosing
reply/Evidence levels within the 1,000-level JSON representation. Input admission also covers expanded SAZ
members and protobuf descriptor/body reads. Reply admission covers the complete
child reply and protobuf interpretation work. These choices do not raise the
separately owned worker heap, CPU limits or client deadline/receive buffer.
Record selection takes place after complete decoding, so it cannot bypass
whole-capture admission. A refusal names the exhausted control; increase that
control and retry the same unchanged capture after cleanup. No completed capture
Evidence exists for a refused decode.

The decoder has a separate 30,000 ms deadline from process start through
exit. If `inspect_web_network_capture` reports `deadlineExpired` for
`capture_timeout_ms`, it returns no partial capture. To allow more time,
increase `capture_timeout_ms` (CLI `--capture-timeout-ms`) on the next
inspection. This leaves the byte and nesting limits and the MCP client's
own deadline unchanged.

Observed decoder memory exhaustion returns `resource_constraint`, with the
selected capture, applicable limits and retained process diagnostics. Raising
host memory or `NODE_OPTIONS` does not raise the old-generation heap. Update
`capture.decoder_old_generation_mib` through MCP, or set
`REA_CAPTURE_DECODER_OLD_GENERATION_MIB` before starting a new REA process.
Retry after owned cleanup completes; the update does not release resources.
See the [analysis settings and recovery](../../reference/limits-and-recovery.md#failure-and-retry).
Record selection happens after complete decoding and does not reduce that
workload. Use a smaller capture exported by its producer or another decoder
with sufficient capacity, retaining the original for provenance. Subsets do
not establish complete-capture coverage. Repeating the same workload or
running provider health diagnostics does not resolve the heap constraint.

Stable regular-file reads reject symlinks, replacement and concurrent changes.
Private snapshots, declarations and tool configuration are removed before the
result returns. Cleanup uncertainty retains the selected capture, resource and
original failure information. The original capture is never changed.

## Excluded coordinates and read failures

Explicitly marked values also exclude matching source coordinates and their sidecars. A hidden record coordinate is reported as `location.kind: "unknown"`; REA does not invent a replacement pointer. Original record ordinals and artifact digests remain available.

Host filesystem read denials return `code: "access_denied"`, `category: "unavailable"`, the actual `EACCES`/`EPERM` code and read-access guidance. Missing files remain input failures. Cleanup failures retain the prior structured error, including its input constraints or provider diagnostics, with explicitly marked text excluded.

An observed replacement or in-place change during stable artifact acquisition
returns `code: "artifact_changed"`, `category: "integrity_mismatch"` and
`retryable: true`, retaining the selected path and reader's reason. Wait until
the capture file is stable before retrying. No unstable snapshot is decoded.
Command cleanup failures retain the original status and both diagnostic streams;
the decoder's ownership preparation receives the same cancellation signal.

MCP advertises the same strict named input contract used by the application. Historical inspection delegates argument validation to that shared application boundary so accepted explicit-sensitive declarations also cover invalid argument names and other correction details. The SDK receives raw arguments through its Standard Schema interface; malformed inputs still fail before decoder or filesystem effects and return the normal structured REA error. Protocol-envelope validation remains owned by MCP.

## Retained aioquic qlog

Select `format: "qlog"` through `inspect_web_network_capture`, or:

```bash
rea inspect-web-network-capture /absolute/origin.qlog qlog --json
rea inspect-web-network-capture /absolute/origin.qlog qlog --record 95 --record 0 --json
```

The initial profile is **aioquic 1.5.0, JSON qlog 0.3**: one JSON object with
`qlog_format: "JSON"`, `qlog_version: "0.3"`, `traces` containing object events
with `name`, finite numeric `time` and object `data`. JSON-SEQ, JSONL, columnar
array events and other versions are unsupported. Duplicate JSON members,
malformed UTF-8, invalid interpreted QUIC integers and excessive nesting fail
without partial success, including in events outside the selected ordinals.
Well-formed event subsets and missing frame metadata remain inspectable.
Unknown extensions are retained; this is not validation of every qlog schema.

Choosing the format selects the interpretation profile; the file does not
necessarily report or authenticate an aioquic version. The profile's clock
uses Unix-epoch milliseconds, verified in aioquic 1.5.0's `QuicLoggerTrace`
`log_event`/`encode_time`. The `qlog.clock.basis` and Evidence analysis profile
state that assumption explicitly. Numeric lexemes survive independently of
safe JSON-number projections; decimal spelling does not establish physical
clock precision or monotonicity.

Every event has a global ordinal from trace/event source traversal and its
original `/traces/T/events/E` pointer. This order is not a global time sort.
Trace index and the selected artifact identify a connection observation;
reported ODCID is preserved without claiming global uniqueness. Streams are
scoped by trace, stream ID and sent/received direction. Control/QPACK streams
are retained, so counting streams does not count HTTP requests.

`qlog` is a typed facet required exactly for this format. Its scope is
`all-recorded-events-before-selection`: selection changes returned event
records while facts cite the original ordinals across the entire recorded
file. The container retains trace metadata with each events array replaced
by null; there is no single events pointer shared by all traces.

| Fact                                | Basis and limits                                                                                                                                                                                                                                                              |
| ----------------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Original event and loss declaration | Observed endpoint report; `recovery:packet_lost` does not prove actual network loss. Missing packet number/type remains unknown.                                                                                                                                              |
| STREAM ranges and byte totals       | Derived per trace and direction from reported offsets and lengths using exact integer arithmetic. `unique_bytes` unions intervals; `frame_length_sum` includes overlaps; `repeated_bytes` is their difference. Overlap alone does not prove retransmission or equal contents. |
| FIN final sizes                     | Reported offset plus length where FIN is true; multiple conflicting sizes remain visible. A final size does not establish complete coverage or a received body.                                                                                                               |
| Incomplete fact records             | Ordinals with omitted/redacted interpretable frame metadata, including an unknown STREAM FIN; usable fields such as known ranges in that record survive. An empty list does not establish complete logging or capture.                                                        |
| HTTP bodies and causality           | `body_bytes: "not-reported"`; lengths and headers are metadata, with no reconstructed body, hash, timing causality or live process attribution.                                                                                                                               |

When comparing `qlog.traces[].loss_declarations` within one trace,
check `packet_number_space` alongside `packet_number.value`. For example,
the same number `"7"` can occur in an Initial, a Handshake and a 0-RTT
loss declaration. Their spaces are `initial`, `handshake` and
`application`, respectively. Grouping by number alone would collapse
three distinct packets. Grouping by `packet_type` would split the
`application` space because both `0RTT` and `1RTT` use it. Keep
`record_ordinal` to locate each original declaration.

If a STREAM frame appears in an event but its stream is missing from
`qlog.traces[].streams`, check the event ordinal in `incomplete_fact_records`.
For example, a frame with length 10 and no offset contributes no range or
byte count. If it is the only frame for that stream and direction, there is
no stream row. A zero-length frame with offset 12 and FIN set does produce a
row. On its own it has `covered_ranges: []`, `unique_bytes: "0"` and
`reported_final_sizes: ["12"]`. None of the first 12 bytes were observed
in that frame.

QUIC integer fields interpreted here accept exact nonnegative JSON integer
values through `2^62 - 1`, including equivalent exponent notation. Offsets plus
lengths must fit that range. Derived sums are decimal strings and are not
rounded to JavaScript numbers. A missing offset is unknown, never defaulted to
zero. Ranges can start above zero or contain gaps. Packet headers, HTTP events,
raw lengths and unknown extensions remain producer evidence rather than being
normalized into invented HAR requests.

The adapter excludes authorization/proxy authorization/cookie/set-cookie
values in known HTTP frame events, reset tokens in transport parameters and
NEW_CONNECTION_ID frames, and NEW_TOKEN frame tokens. Known URL header userinfo
and explicit sensitive values follow the shared exclusions. Ordinary extension
fields and token-looking query text remain retained. Explicit declarations also
cover normalized numeric projections, derived totals and trace pointers; facts
that cannot be safely shown are omitted with incomplete-record coordinates.
No keylog, PCAP, live URL or recorded target is opened by the qlog decoder.

To repeat the real-provider lane with **local caller-supplied evidence** from
the educational aioquic 1.5.0 experiment (one origin trace, known 32,803-byte
stream coverage and one 1,169-byte repeated range in the loss case):

```bash
npm run verify:web:qlog -- /absolute/control/origin.qlog /absolute/loss/origin.qlog /absolute/new-report.json
```

This lane checks built CLI/stdio MCP parity, SDK-converted JSON Schemas,
artifact digests, original event count, selection scope, retained parent lookup,
credential exclusions and the known control/loss facts. The report is created
exclusively and contains no keys or captured credential values. It is a
fixture-specific verification, not a general loss detector. CI uses synthetic
format inputs for malformed cases and limits; those tests do not establish
producer provenance. PCAP parsing and correlation remain outside this stage.

### Focused qlog views

Use MCP `inspect_web_network_capture` with `format: "qlog", detail: "summary"`
for identity, profile, scope and retained-fact counts. Then pass its
`normalized_result.parent_evidence_id` to `inspect_analysis_view` as a
`retained-evidence` source.

```json
{"kind":"qlog","facet":"traces","offset":0,"limit":10}
{"kind":"qlog","facet":"streams","trace_index":0,"offset":0,"limit":10}
{"kind":"qlog","facet":"contributions","trace_index":0,"stream_id":"0","direction":"sent","offset":0,"limit":20}
```

Trace pages omit nested lists and give their counts. Stream pages preserve
exact byte totals but omit contributions, ranges and final-size lists. For
those lists select `contributions`, `ranges` or `final-sizes` with all three
stream selectors. `loss-declarations` and `incomplete-records` need only
`trace_index`. Offsets count rows in that retained facet; defaults are 0 and 64.
A page can return fewer rows than `limit` to fit the 1 MiB analysis-view page
budget; continue from `coverage.next_offset`. If one row cannot fit, that page
is refused and the complete parent Evidence remains available. Missing or ambiguous selectors fail rather than choosing a connection.

These views page already interpreted facts without decoding again or opening
the source, and work after its deletion. Facts still cover all recorded events
before parent record selection. Their exhaustion does not prove logging or
network completeness. Event preview/complete pages remain available through
kind `capture`, with original numeric lexemes and producer ordinals preserved.
