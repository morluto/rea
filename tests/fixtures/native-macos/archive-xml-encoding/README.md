# Foundation XML archive encoding fixture

`producer.swift` creates an actual NSKeyedArchiver XML representation, then
uses Foundation string encoding to produce BOM-marked UTF-16 little- and
big-endian representations of the same XML graph. Foundation's
PropertyListSerialization reads both representations successfully; `plutil
-lint` also accepts all three files.

From the repository root on macOS:

```sh
mkdir -p build
out=$(mktemp -d build/archive-xml-encoding.XXXXXX) || exit 1
xcrun swiftc tests/fixtures/native-macos/archive-xml-encoding/producer.swift -o "$out/writer"
"$out/writer" "$out/archive.xml" "$out/little-endian.plist" "$out/big-endian.plist"
plutil -lint "$out/archive.xml" "$out/little-endian.plist" "$out/big-endian.plist"
```

Only the UTF-8 XML source capture is committed. The tests encode its same text
as UTF-16 so no compiled binaries or binary fixtures are committed. This is
format/filesystem verification; no archived classes are instantiated by REA.
