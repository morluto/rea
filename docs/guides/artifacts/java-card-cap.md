# Java Card CAP files

A Java Card CAP file (`.cap`) is a ZIP that holds one converted package as a set
of components. `inspect-artifact` inventories it as a ZIP and adds the package
and applet identities to the root. Nothing is executed, and no card or
simulator is needed.

```bash
rea inspect-artifact wallet.cap --detail complete --json
```

A ZIP is treated as a CAP file when it contains `javacard/Header.cap`, at the top
level or below the package's folders. The file name does not matter, and the
root format stays `zip`. A file named `.jar` keeps its JAR facts instead.

## What is reported

The root's `format_metadata` (`kind: "java-card-cap"`) gives:

- `format_version` and raw `flags` from the Header component.
- `package`: its AID in hexadecimal, version, and name when the file records one.
- `applets`: each applet's AID and `install_method_offset` from the Applet
  component in the selected Header component's directory.
- `components`: name, path and uncompressed size, for up to 256 components
  across the ZIP. `component_count` is the number listed in the ZIP directory.

`header_status` and `applet_status` say how each component was read:

| Status                 | Meaning                                                        |
| ---------------------- | -------------------------------------------------------------- |
| `read`                 | Its facts are reported                                         |
| `absent`               | The selected package has no such component                     |
| `ambiguous`            | Several packages or components match, so none was chosen       |
| `incomplete-directory` | The ZIP directory does not establish which component to choose |
| `unreadable`           | Encrypted, damaged or not a regular file                       |
| `malformed`            | Its bytes do not follow the component layout                   |
| `unsupported`          | It uses the extended layout, which is not read                 |

When the Header declares the extended format, a readable Applet component
in the same directory also reports `unsupported`. Extended entries include
a method block index, so REA leaves `applets` empty. A missing Applet still
reports `absent`.

If the Header sets flag bits outside the four defined bits (`0x0f`), REA keeps
reporting the readable package and applet facts, preserves raw `flags`, and
marks inventory coverage `unknown` with a limitation naming the undefined bits.

The ZIP inventory still lists these components. For a Header or Applet CRC32
failure, `--integrity-policy record-and-continue` keeps intact siblings
available and records the failed component as unreadable when the directory is
complete. Applet recovery requires a Header file listed in the same directory. Its bytes are unavailable for extraction.

Method bytecode, the constant pool, imports and APDU handling are not decoded.
