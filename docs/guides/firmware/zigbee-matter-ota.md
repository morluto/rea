# Zigbee and Matter OTA images

`inspect-artifact` and `extract-artifact` recognize the over-the-air update
files that smart-home devices download, independent of the file name:

- **Zigbee OTA Upgrade files** (`zigbee-ota`): the Zigbee Cluster Library OTA
  file format, little-endian file identifier `0x0BEEF11E` at byte offset 0.
  Lights, plugs, sensors and other Zigbee devices from many vendors use it.
- **Matter OTA images** (`matter-ota`): the Matter OTA Software Update file
  format, little-endian file identifier `0x1BEEF11E` at byte offset 0. Matter
  devices (including thermostats, locks and bridges) use it.

REA reads only the headers these formats define. The upgrade image or payload
inside is vendor-defined (often a chip vendor's bootloader image, sometimes
encrypted) and is stored as bytes: REA does not decode, decrypt, decompress or
execute it, and it does not verify signatures.

```sh
rea inspect-artifact ./light.zigbee --json
rea extract-artifact ./light.zigbee --json
rea inspect-artifact ./thermostat.ota --json
```

## Zigbee OTA header and sub-elements

Root `format_metadata` has kind `zigbee-ota`:

| Field                                                       | Meaning                                                                                      |
| ----------------------------------------------------------- | -------------------------------------------------------------------------------------------- |
| `header_version`, `header_length`                           | OTA header version and length in bytes                                                       |
| `field_control`, `unknown_field_control`                    | Raw field-control bits, and any bits beyond the three that add optional fields               |
| `manufacturer_code`, `image_type`, `image_type_name`        | Zigbee manufacturer code and image type; `image_type_name` names only reserved types         |
| `file_version`                                              | 32-bit file version, kept raw because vendors encode it differently                          |
| `stack_version`, `stack_version_name`                       | Zigbee stack version and its name (`zigbee-pro` and others) when known                       |
| `header_string`                                             | The 32-byte header string up to its first NUL                                                |
| `total_image_size`                                          | Declared file size, header included                                                          |
| `security_credential_version`, `..._name`                   | Optional security credential version                                                         |
| `upgrade_file_destination`                                  | Optional IEEE address of the only device the file is for, as 16 hex digits                   |
| `minimum_hardware_version`, `maximum_hardware_version`      | Optional hardware version range                                                              |
| `unparsed_header_bytes`                                     | Header bytes after the fields the field control declares                                     |
| `sub_elements`, `sub_element_count`, `omitted_sub_elements` | First 128 sub-element headers (`index`, `tag`, `tag_name`, `offset`, `length`) and the count |
| `trailing_bytes`                                            | Bytes after `total_image_size`                                                               |

Each sub-element value is one entry, named `<index>-<tag name>.bin`, for
example `0-upgrade-image.bin`, `1-ecdsa-signature-suite-1.bin` or
`2-manufacturer-specific-0xf00a.bin`. The entry excludes the 6-byte tag and
length header. Tags 0x0001 to 0x0006 (signatures, certificates, integrity code
and picture data) are located but not checked.

Reserved field-control bits, header bytes beyond the known fields, nonzero bytes
after the first NUL of the header string and bytes after `total_image_size` are
not interpreted. Any of them makes coverage `unknown` and adds a limitation.

The format bounds no sub-element count, so
`artifact_limits.zigbee_ota.sub_element_count` bounds the sub-elements walked
and listed. Without it the session setting `artifact.member_count` (default
100,000) applies. A file with more fails and names both; select a larger count
for one call, or raise the setting for repeated work.

## Matter OTA header and payload

Root `format_metadata` has kind `matter-ota`:

| Field                                                                | Meaning                                                                                         |
| -------------------------------------------------------------------- | ----------------------------------------------------------------------------------------------- |
| `total_size`, `header_size`                                          | Sizes from the 16-byte file prefix                                                              |
| `vendor_id`, `product_id`                                            | Matter vendor and product IDs                                                                   |
| `software_version`, `software_version_string`                        | Version number and its display string                                                           |
| `payload_size`                                                       | Payload length from the header                                                                  |
| `min_applicable_software_version`, `max_applicable_software_version` | Optional range of installed versions the update applies to                                      |
| `release_notes_url`                                                  | Optional URL text, with transport userinfo removed; never fetched                               |
| `release_notes_url_credentials_redacted`                             | Whether URL credentials were removed                                                            |
| `image_digest_type`, `image_digest_algorithm`                        | IANA hash algorithm ID and its name when REA knows it                                           |
| `image_digest`, `computed_digest`, `digest_status`                   | Declared digest, REA's digest of the payload, and `valid`, `invalid` or `unsupported-algorithm` |
| `unknown_header_tags`                                                | Header context tags beyond the ten the format defines                                           |
| `non_context_header_fields`                                          | Count of header fields that carry no context tag                                                |
| `trailing_bytes`                                                     | Bytes after `total_size`                                                                        |

The header is Matter TLV. REA requires an anonymous structure with the required
fields at their expected types, and refuses repeated tags, truncated elements,
UTF-8 strings that are not valid UTF-8 (including unknown and nested fields), and bytes after the structure. The
prefix, header and `payload_size` must add up to `total_size`.

REA reads the whole header before parsing it, so
`artifact_limits.matter_ota.header_bytes` (default 1 MiB) bounds the
`header_size` the prefix declares. A larger header fails with
`reason: "limit"` before it is read; select a larger value and retry.

The single entry is `payload.bin`. REA hashes the payload with the declared
algorithm (SHA-256 and its truncated forms, SHA-384, SHA-512 and SHA3). Under
the default `fail` integrity policy a mismatch fails inspection and extraction
with `artifact_integrity_mismatch`, whose details carry the algorithm and both
digests. Under `record-and-continue` it is an `integrity_contradictions` record
of the root (logical path `.`) in inventory and extraction, with `algorithm`,
`declared_digest` and `observed_digest`; `limitations` also states it and
coverage becomes `unknown`. An unknown digest type leaves the
digest unchecked, with a limitation. Unknown header tags, header fields without
a context tag and bytes after `total_size` are not interpreted; any of them
makes coverage `unknown` and adds a limitation.

## Where to go next

Neither format says what the payload contains. Look at the extracted bytes
with `inspect-artifact` or `open_binary`: many payloads are a chip vendor's
image format (for example Silicon Labs GBL or EBL, or a raw flash image), and
some are encrypted, in which case only the header facts above are available.

## Verification scope

Source tests use synthetic files. They cover recognition, every Zigbee header
field and optional field, sub-element walking and bounding, Matter TLV parsing
with nested and unknown tags, digest checks under both integrity policies,
truncated SHA-256 digests, and truncated or inconsistent files. Two
vendor-published Zigbee files (IKEA and Philips Hue) were also inspected and
extracted. No vendor-published Matter file has been checked.
