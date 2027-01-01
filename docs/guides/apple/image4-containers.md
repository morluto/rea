# Image4 containers

`inspect-artifact` and `extract-artifact` recognize an Image4 DER container
(`.im4p`, `.img4`, `.im4m` and the same bytes under any name) when the file
is a DER SEQUENCE whose first element is the IA5String `IM4P`, `IMG4` or
`IM4M`. A file that ends inside that magic, after one to three bytes matching
a known magic, is also claimed as `apple-img4`; inspection then reports it as
`truncated` at the magic offset. Shorter prefixes, a mismatched magic byte, or
a cut magic followed by more file bytes stay unrecognized.

REA reads the container offline. It reports the payload type and description,
whether a keybag is present, and the manifest properties it can decode. It
does not decrypt payloads, expand compressed payloads, or check signatures
or certificates.

```sh
rea inspect-artifact ./kernelcache.im4p --json
rea extract-artifact ./kernelcache.im4p --json
```

## Interpret a cut identifier

If the file ends inside the four-byte IA5String, REA can still recognize
Image4 from one to three matching identifier bytes. For example, a file
consisting of `30 27 16 04 49 4d 34` declares a four-byte string but
contains only `IM4`.

For this capture, `inspect-artifact --json` reports `truncated` with
`details.field` set to `magic` and `details.offset` set to 4. The three
available bytes and four required bytes refer to the identifier alone.
Recover the complete file before deciding whether it contains a payload
or a manifest. The prefix is shared by `IM4P` and `IM4M`.

## Payload (IM4P)

Root `format_metadata` has kind `apple-img4`. For an IM4P, `magic` is `IM4P`
and `payload` records:

| Field               | Meaning                                                                                 |
| ------------------- | --------------------------------------------------------------------------------------- |
| `type`              | Stored type, normally four characters such as `krnl` or `ibot`                          |
| `description`       | Description string, or null when absent or not decodable as its string type             |
| `offset`, `length`  | Stored payload bytes inside the file                                                    |
| `compression`       | `none`, `unknown`, an LZFSE block magic (`bvx2`, `bvx1`, `bvxn`, `bvx-`), or `complzss` |
| `uncompressed_size` | Declared size, or the `complzss` header's big-endian size at offset 12                  |
| `payload_magic`     | LZFSE block magic or `complzss` sniffed from the stored bytes, otherwise null           |
| `encrypted`         | True when the payload carries a keybag, decoded or not                                  |
| `keybag_count`      | Number of keybag entries; 0 with no keybag, null when the keybag isn't decoded          |
| `keybag_types`      | Entry types that fit in 32 bits; null when the keybag isn't decoded                     |

### Check the type before locating a missing payload

An IM4P can have `payload: null` even when the container holds an OCTET
STRING. Check the text fields before it. For example, keep the same seven
payload bytes and change only the strings after `IM4P`.

| Type         | Description  | Inventory result                                                |
| ------------ | ------------ | --------------------------------------------------------------- |
| `krnl`       | Empty string | The member is listed with `description: ""`.                    |
| `krnl`       | Omitted      | The member is listed with `description: null` and a limitation. |
| `k`          | `demo`       | The member is listed with `type: "k"` and a length limitation.  |
| Empty string | `demo`       | The root reports `payload: null`. No payload member is listed.  |

For the last case, check `limitations` for the absent type before
concluding that the original file contains no payload bytes.

### Optional payload fields

Fields are read by position. After the type, description and payload, an
optional keybag OCTET STRING comes first, then an optional compression
SEQUENCE, then optional payload properties (`PAYP`) in context tag `[0]`,
which are reported but not decoded. A value outside its slot is reported as
an unknown field and never takes another field's role. The keybag's contents
are DER for a SEQUENCE of keybags, each an INTEGER type, an IV and a key. Keybag
initialization vectors and keys are not copied into metadata, limitations or
errors. A keybag that is empty, too large to decode, constructed, or not in
that layout is a limitation, and `encrypted` is still true so the payload is never treated
as plain bytes.

The compression element is SEQUENCE { INTEGER algorithm, INTEGER
uncompressed size }. Algorithm 1 is LZFSE and sets `compression` to `bvx2`
with the declared size. Payload magics `bvx2`, `bvx1`, `bvxn` and `bvx-`
agree with that algorithm. Another algorithm is a limitation and
`compression` follows `payload_magic`. A payload magic other than those
four, such as `complzss`, disagrees with algorithm 1: that is a limitation
and the declared algorithm is kept. An encrypted payload without a compression
field, or a declared algorithm other than 1 with no recognizable magic, has
compression `unknown`: encrypted bytes carry no readable magic, so REA does
not report them as uncompressed. LZFSE and `complzss` payloads are marked
compressed and returned as stored. REA does not expand them. A `complzss`
header stores a big-endian adler32 at offset 8 and the big-endian
uncompressed size at offset 12.

## Manifest (IM4M)

An IM4M file, or the manifest embedded in an IMG4, sets `manifest`:

| Field                    | Meaning                                                                                               |
| ------------------------ | ----------------------------------------------------------------------------------------------------- |
| `version`                | Unsigned decimal string, or null when absent or not that form. A version other than 0 is a limitation |
| `properties`             | Body properties such as `CHIP`, `BORD`, `ECID`, `CPRO` and `SDOM`                                     |
| `objects`                | Per-object names, `DGST` digests as hex, and other scalar properties                                  |
| `signature_size`         | Octet length of the signature                                                                         |
| `certificate_chain_size` | Content length of the certificate-chain element                                                       |

Integer properties are decimal strings. Booleans stay booleans. An octet
string of at most 64 bytes is lowercase hex. A longer octet string is
omitted and a limitation records its length. An integer wider than 16 bytes
is omitted the same way. The signature and certificate chain are not
validated.

In an IMG4, a manifest object whose name matches the payload type has its
`DGST` compared with the digest of the whole encoded IM4P element: 20 bytes
is SHA-1 and 48 bytes is SHA-384. The element is hashed as stored, so an
encrypted or compressed payload is compared without decrypting or expanding
it. A mismatch is a limitation. A `DGST` of any other length, one that is
not an octet string, or one whose value was omitted is reported as not
compared.

## Restore info (IM4R)

An IMG4 may carry an `[1]` IM4R restore element. `restore_info.properties_present`
lists the four-character names, such as `BNCN`. `restore_info.values` is
`redacted`. The property values are not decoded.

## Entries

| Path               | Bytes                                         |
| ------------------ | --------------------------------------------- |
| `payload`          | Stored IM4P payload octet string              |
| `manifest.der`     | IM4M SEQUENCE, without the IMG4 `[0]` wrapper |
| `restore-info.der` | IM4R SEQUENCE, without the IMG4 `[1]` wrapper |

In `inspect-artifact --detail complete --json`, check the `payload` row's
`format_metadata.compression` before interpreting `compressed_size`.
For example, take a 12-byte payload with no compression field or recognizable
compression magic. Without a keybag, compression is `none` and
`compressed_size` is null. Add a keybag and `compressed_size` becomes 12
even though compression is `unknown`. The number gives the stored length.

The encrypted payload stays in the inventory with `hash_status: "unavailable"`.
REA refuses to open it. For an unencrypted compressed payload, extraction
returns the stored bytes. Every entry has `decoded: false`. Pass an
uncompressed image to the Mach-O tools or pass `manifest.der` back to
`inspect-artifact` to read it as `IM4M`.

Indefinite length, a non-minimal length, a constructed string, trailing
bytes, and an unknown tag are limitations. `trailing_bytes` counts bytes
after a container whose end was found. When the root uses indefinite length
and is not bounded within 256 KiB, that end was not found and
`trailing_bytes` is null. Inventory coverage is `unknown`
when any limitation is present and `complete` otherwise. A truncated value
fails the read with `failure_kind: "truncated"`, `format: "apple-img4"`,
`offset`, `field`, `available_bytes` and `required_bytes`: a value whose
declared length extends past its enclosing value or the file reports
`offset` at that value's start, `field: "value"`, the bytes available from the
start to the enclosing limit and the declared encoded length; a short
element header reports `field: "header"` and the minimum bytes needed to
complete the header; an indefinite value cut at its end-of-contents marker reports
`field: "value"` and includes the missing marker bytes in its required length.
Manifest and restore entries use PRIVATE-class tags whose high-tag number
is the entry's four-character code, such as `MANB`, `MANP`
or `BNCN`. A tag number whose code does not match the entry name is a
limitation. A high-tag form that encodes a number below 31, has a leading
zero octet, or needs more than five octets is malformed.

## Limits

Four representation ceilings refuse the file. This release has no runtime
override for them:

| Allowance                        | Limit | Unit       |
| -------------------------------- | ----- | ---------- |
| The Image4 DER depth allowance   | 32    | levels     |
| The Image4 DER element allowance | 4096  | elements   |
| The Image4 property allowance    | 256   | properties |
| The Image4 string allowance      | 4096  | bytes      |

Depth bounds DER recursion. The element allowance bounds TLV fan-out. A
payload octet string counts as one element and is not loaded to measure it.
The property allowance bounds retained manifest rows. The string allowance
bounds one IA5String, UTF8String or PrintableString retained as text.
Nested values wider than 256 KiB are walked by header instead of loaded
whole. A primitive value larger than 4096 bytes is never loaded, because
nothing that large is decoded, and at most 8 MiB of the file is loaded as
parsed trees for one inspection; past that, values are still walked and
checked by header. These caps are parse strategies, not refusals. A value
whose end cannot be found keeps its field's role: a keybag stays present, so
the payload stays encrypted, and the values after it are a limitation.
