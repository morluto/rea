# PE Authenticode certificate tables

`inspect_pe_certificates` / `inspect-pe-certificates` answers whether one
selected local PE32/PE32+ image declares an `IMAGE_DIRECTORY_ENTRY_SECURITY`
table, which `WIN_CERTIFICATE` entries that table stores, and which PKCS#7
signer and X.509 fields those entries carry. It reads the file without
executing it and does not require a Windows SDK, catalog file, or disassembler.

```bash
rea inspect-pe-certificates /absolute/path/to/application.exe --json
```

The CLI resolves relative paths against the caller's working directory. MCP
and the advertised input schema require an absolute filesystem path and
preserve that exact selection:

```json
{
  "name": "inspect_pe_certificates",
  "arguments": { "path": "/artifacts/application.exe" }
}
```

## Observations

The inline Evidence result contains the artifact path, SHA-256, and byte length.
`table` is the file-offset security directory, or `null` when the directory is
absent or both its file offset and size are zero. Each `entries[]` item reports
`WIN_CERTIFICATE` length, revision, type, and the payload SHA-256.

Check both directory fields when diagnosing a missing table. For example,
a PE32 image can declare a 16-byte table at file offset 512. Clearing
either field alone produces `unsupported_target` with
`details.failure_kind` set to `malformed`. With both fields zero,
inspection reports `table: null` and `coverage.examined_entries: 0` even
if the original 16 bytes remain in the file.

Type-2 entries may count their zero alignment padding in `dwLength`. The PE
entry owner accepts only the exact gap to the next eight-byte boundary after
the parsed ContentInfo; extra data or nonzero counted padding fails. Entry
ranges retain all declared bytes, including counted padding. CMS payload
ranges and hashes exclude counted padding.

For `WIN_CERTIFICATE` type 2 (PKCS#7 signedData) `pkcs7` contains digest
algorithm OIDs, embedded X.509 serial/issuer/subject/validity fields, and
signer identifier facts. A signer identified by subject key identifier reports
that value as `subject_key_identifier_hex`. Other certificate types keep
`pkcs7` null.

Check `coverage.examined_entries` and `coverage.certificates` separately.
For example, inspect a PE32 file whose table contains a type-2 entry
with one embedded certificate followed by a type-1 entry.

```sh
rea inspect-pe-certificates pair.exe --json
```

The report can show complete coverage with two entries examined and
one certificate counted. For the second entry, `certificate_type_name`
is `x509` and `pkcs7` is `null`. The name comes from the type field.
The payload range and SHA-256 remain available even if the bytes do
not encode a valid X.509 certificate. Use `pkcs7.certificates` on each
type-2 entry to find the decoded certificate fields.

Each name attribute reports `rdn_index`, the zero-based position of its relative
distinguished name (RDN) in the encoded name. Attributes in the same RDN share
an index. Older retained Evidence may omit the index.

A distinguished name's `text` joins those attributes in encoded order.
Attributes in one RDN are joined with `+`
(`commonName=A+organizationName=B`). Separate RDNs are joined with `, `
(`commonName=A, organizationName=B`). The separators follow
[RFC 4514](https://www.rfc-editor.org/rfc/rfc4514) multi-valued RDN notation.
Encoded order is kept, and values are copied as decoded, without RFC 4514
escaping or RDN reversal, so a name of only single-valued RDNs still places
`, ` between attributes.

Each signer reports `unsigned_attribute_oids`: null means the signer has no
unsigned attributes, and an array lists their types. Evidence that omits the
field (written before REA 6.9.0) is refused; recreate the observation. Unsigned attribute contents, including nested signatures and timestamp
tokens, are not decoded; their presence makes coverage partial and adds a
limitation. Certificate and signer counts refer to the outer SignedData.

A missing table is observed absence of that directory. It is not proof the
image is unsigned in every catalog or overlay sense.

## Limits and failures

A file whose bytes differ from `MZ`, even a one-byte file, returns
`unsupported_target` with `details.failure_kind` `unrecognized` and
`details.format` `native-binary`. Select a reader for the observed format or
supply the intended PE file.

A file shorter than the 28-byte DOS fixed header whose bytes match `MZ` so
far, such as one containing only `M` or `MZ`, returns `unsupported_target`
with `details.failure_kind` `truncated`, `details.offset` 0,
`details.field` `header`, `details.available_bytes` and
`details.required_bytes` 28. Invalid DOS page counts and invalid PE
declarations are `malformed`. Both use `details.format` `native-binary`.
`details.partial_observation` carries the file size and SHA-256 when the
reader hashed the file before refusal.

The distinction is visible in the CLI result:

```sh
rea inspect-pe-certificates /artifacts/not-pe.bin --json
rea inspect-pe-certificates /artifacts/truncated-mz.exe --json
```

The first reports `unrecognized`; the second reports `truncated`.

Confirmed DOS-only MZ files and declared NE, LE, or LX signatures are outside
this PE32/PE32+ workflow and return `unsupported_target` with target-selection
recovery. A recognized non-PE signature does not need a PE COFF header to be
classified.

Every static PE reader uses the same
[header admission](guides/native/binary-diagnostics.md#pe-header-admission);
this reader does not need section bytes, so a section whose raw data leaves the
file is not refused here.

The reader reads at most 64 MiB by default (`max_file_bytes`, 512 MiB maximum;
see [read allowance](reference/limits-and-recovery.md#static-reader-read-allowance)), whatever the file size. At most
eight `WIN_CERTIFICATE` entries are examined by default. Malformed PE headers,
truncated certificate entries, and PKCS#7 that is not structurally signedData
fail without partial success. A security directory that ends before an entry's
next eight-byte boundary, or leaves fewer than eight header bytes including
zeros, is truncated and fails the same way. Truncated refusals report
`details.offset`, `details.field`, `details.available_bytes` and
`details.required_bytes`: a certificate table whose declared range leaves the
file is reported at the table offset with `field: "certificate table"`, a
short `WIN_CERTIFICATE` header at that entry's start with
`field: "WIN_CERTIFICATE header"` (8 bytes required), and an incomplete
eight-byte padding run at the first padding byte with
`field: "WIN_CERTIFICATE alignment padding"`. The
[PE format specification](https://learn.microsoft.com/en-us/windows/win32/debug/pe-format#the-attribute-certificate-table-image-only)
requires the sum of the rounded entry lengths to equal the directory size.

Compare the file length with the declared directory size before
requesting a longer capture. For example, a PE32 file of 528 bytes can
store one type-1 entry at offset 512 with `dwLength` 11 and five padding
bytes. The complete 16-byte table yields one examined entry.

| File bytes | Directory size | Result from `inspect-pe-certificates --json`              |
| ---------- | -------------- | --------------------------------------------------------- |
| 527        | 16             | `truncated` at offset 512, 15 of 16 table bytes available |
| 528        | 15             | `truncated` at offset 523, 4 of 5 padding bytes available |
| 528        | 10             | `malformed` because `dwLength` exceeds the table          |

Only the first case lacks bytes in the file. In the other two, the
directory ends too early for the entry or its padding. Appending bytes
to the file would leave that boundary unchanged.

The reader checks the next entry's header and rounded extent before applying
`max_entries`. Only a framed entry can exhaust the count budget.
SignedData must contain at least one `SignerInfo`, and each `SignerInfo` must
carry a non-empty signature value. A `SignerInfo` with `signedAttrs` must carry
exactly one `content-type` and one `message-digest` attribute, each with a
single value of its required type. Its `content-type` value must equal the
enclosing `eContentType`, and `signedAttrs` may be omitted only when
`eContentType` is `id-data`. Every other signed attribute must use the
`SEQUENCE { OBJECT IDENTIFIER, SET }` shape, though its value is not
interpreted. The message digest is not recomputed. Each embedded X.509
certificate must include `subjectPublicKeyInfo` and `signatureValue`.
Algorithm identifiers require an OID and at most one parameter value, as defined
in [RFC 5280](https://www.rfc-editor.org/rfc/rfc5280.html#section-4.1.1.2).
Extra fields fail before algorithm OIDs are reported; absent parameters and a
single opaque parameter remain supported without algorithm-specific validation.
Certificate issuer/subject and signer issuer names require nonempty RDN sets
and exactly two fields (type and value) in each attribute, as defined in
[RFC 5280](https://www.rfc-editor.org/rfc/rfc5280.html#section-4.1.2.4).
Malformed name structures fail before their text is reported. Decoded
certificate name text, serials, validity spellings, and subject key identifiers
share a 64 KiB budget per PKCS#7 payload, and each payload decodes at most
16,384 ASN.1 values nested at most 64 levels deep. Dual-signed Windows binaries
embed a nested signature and its RFC 3161 timestamp in unsigned attributes, and
each embedding adds eight levels. Exhausting a fixed allowance returns a nonretryable
`resource_constraint` error naming it, not an invalid-input error; this release
has no runtime override, and `max_file_bytes` and `max_entries` do not raise
it. Unsupported certificate name
encodings, including GeneralString, fail explicitly. TeletexString (T.61)
values are rendered with the ISO-8859-1 compatibility mapping used by OpenSSL;
this is not a full T.61 decoder, so the result includes a limitation whenever
that mapping is used. RFC 5280 retains TeletexString for backward compatibility
and describes its repertoire as ASCII-like Latin with additional characters.

The structural CMS reader accepts definite lengths and BER indefinite lengths
for constructed values, including the outer `ContentInfo` sequence. Primitive
values must have definite lengths. Embedded X.509 certificates and signed
attributes must also use definite length encoding, as required by their DER
profiles. This is a bounded structural subset: it does not implement every BER
string form or validate DER canonical encoding, and it does not verify
signatures.

This workflow does not verify signatures, certificate chains, timestamps, or
Authenticode digest coverage of image bytes.
