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
- `applets`: each applet's AID and `install_method_offset`.
- `components`: name, path and uncompressed size, for up to 256 components.
  `component_count` is the full number.

`header_status` and `applet_status` say how each component was read:

| Status        | Meaning                                                  |
| ------------- | -------------------------------------------------------- |
| `read`        | Its facts are reported                                   |
| `absent`      | The file has no such component, as in a library package  |
| `ambiguous`   | Several packages or components match, so none was chosen |
| `unreadable`  | Encrypted, damaged or not a regular file                 |
| `malformed`   | Its bytes do not follow the component layout             |
| `unsupported` | It uses the extended layout, which is not read           |

These problems do not stop the ZIP inventory. Every component is still a member
that can be hashed and extracted.

Method bytecode, the constant pool, imports and APDU handling are not decoded.
