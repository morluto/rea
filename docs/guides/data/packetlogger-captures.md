# Apple PacketLogger Bluetooth captures

`inspect_packetlogger` / `rea inspect-packetlogger` reads a saved Apple
PacketLogger (`.pklg`) Bluetooth HCI capture offline on macOS, Linux, or
Windows without Wireshark/TShark or live Bluetooth access. This covers both
macOS PacketLogger exports and `logs/Bluetooth/bluetoothd-hci-latest.pklg`
extracted from an iOS `sysdiagnose` archive.

```sh
rea inspect-packetlogger ./bluetoothd-hci-latest.pklg --json
```

`rea inspect-artifact` recognizes valid big-endian and little-endian `.pklg`
captures by their record framing and routes directly to `inspect_packetlogger`.

Bluetooth captures can contain device addresses, names, and application traffic.
Treat saved captures and Evidence accordingly.

## Supported framing and protocol layers

- **PacketLogger container:** Both big-endian (modern macOS/iOS `bluetoothd`)
  and little-endian (legacy Intel PacketLogger) 12-byte record headers plus
  standard PacketLogger packet type codes (`0x00`–`0x03`, `0x08`–`0x0b`,
  `0xf7`–`0xfe`).
- **HCI commands and events:** Command opcodes, event codes, Disconnection
  Complete (`0x05`), Encryption Change (`0x08` / v2 `0x59`), Encryption Key
  Refresh Complete (`0x30`), and LE Meta Events (`0x3e`: LE Connection Complete
  `0x01`, LE Advertising Report `0x02`, LE Connection Update Complete `0x03`,
  LE Enhanced Connection Complete `0x0a`, and LE Extended Advertising Report
  `0x0d`).
- **ACL, L2CAP, and BLE ATT:** 12-bit connection handles, PB boundary flags,
  L2CAP lengths and fixed channels (`0x0004` ATT, `0x0006` SMP, signaling),
  bounded per-connection/direction multi-fragment L2CAP reassembly, ATT
  opcodes, attribute handles, error responses, MTU exchange, and correlated
  GATT discovery tables (`0x10`→`0x11` services, `0x08` `0x2803`→`0x09`
  characteristics, `0x05` descriptors, and `0x2a00` GAP device names).

## Filter, page, and extract ATT values

Every record in the capture is counted and summarized in `connections`,
`discovered_services`, `discovered_characteristics`, `discovered_descriptors`,
`att_handle_activity`, and `advertised_devices`. Narrow the paged `records`
list with `--att-only`, `--connection-handle`, or `--attribute-handle`:

```sh
rea inspect-packetlogger ./bluetoothd-hci-latest.pklg \
  --att-only --connection-handle 64 --max-att-payload-bytes 65536 --json
```

By default, ATT attribute values stay out of the inline response and are
located by `att_value_offset` and `att_value_bytes`. Passing
`max_att_payload_bytes` (up to 1 MiB) extracts lowercase hex bytes into
`att_value_hex` for ATT records on the selected page until the byte budget is
reached (`att_value_status: "byte-budget-exceeded"`).

## Coverage and limitations

- `source_coverage.encryption` is always `"not-decrypted"`. Encrypted BLE
  link-layer, DTLS, or proprietary application payloads are never decrypted.
- `source_coverage.live_capture` is always `"not-performed"`. REA never scans
  for or connects to Bluetooth hardware.
- Multi-packet L2CAP PDUs are reassembled per connection handle and direction
  within bounded memory (1,024 concurrent streams, 4 MiB total reassembly
  buffer). Completed reassembled ATT PDUs appear on the completing continuation
  fragment with `l2cap_reassembly: "reassembled"` and `l2cap_fragment_count` (and
  omit `att_value_offset` because bytes span multiple file offsets).
  Incomplete, interrupted, or orphan ACL fragments emit a `fragmented-l2cap`
  diagnostic and remain undecoded.
- GATT UUID mappings in `att_handle_activity` come strictly from correlated
  discovery responses present in the capture; handles used without prior
  discovery in the file report `uuid: null`.
- PacketLogger files carry no checksums. `complete-within-scope` means every
  record framed cleanly with no diagnostics, not proof that bytes were
  unaltered.
- Files up to 64 MiB are read by default (`max_file_bytes`), and up to 20,000
  matching records (`max_records`) are returned per page from `offset`;
  continue with `page.next_offset`.
