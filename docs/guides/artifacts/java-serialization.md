# Java serialization streams

`inspect-artifact` reads files written by `java.io.ObjectOutputStream` offline.
It walks the stream's own grammar in TypeScript. No Java runtime is started, no
class is loaded and no object is created, so a hostile stream cannot run
anything.

```bash
rea inspect-artifact session.ser --detail complete --json
```

Detection reads the header (`AC ED 00 05`), so the file name does not matter. A
stream embedded in another file, a network capture or Base64 text is not
searched for; save it as its own file first.

## What is reported

The root's `format_metadata` (`kind: "java-serialization"`) gives:

- `classes`: each class descriptor in stream order, with its handle, name,
  `serial_version_uid` (a decimal string), raw flags, declared fields, superclass
  handle and `instance_count`. A dynamic proxy has a null name and lists its
  interfaces instead.
- Counts of objects, arrays, strings, enum constants, class objects, handle
  references, custom data blocks, resets and recorded exceptions.
- `parsed_bytes`: where reading stopped.

A field's `type` is its JVM type: `I` for an `int`, or a descriptor such as
`Ljava/lang/String;` for an object. Handles start at `0x7E0000` (8257536), as in
Java's own diagnostics, and start again after a reset.

Field values and strings are not reported. Data written by a custom
`writeObject` method is counted, not decoded. Classes are listed as facts; they
are not matched against known gadget chains.

## Coverage

Coverage is `complete` when the whole file was read as stream content. It is
`unknown`, with a limitation, in these cases:

- An `Externalizable` class wrote its data without block markers (stream
  protocol 1). Only that class knows the length, so reading stops there.
- A class with a `writeObject` method declares primitive fields, and its data
  starts with a byte that could be a type code (`0x70` to `0x7E`). The method may
  have written its own data first or left the fields out, and the stream does not
  record which, so reading stops there.
- The writer recorded an exception partway through an object.
- Bytes that are not stream content follow the last value.
- There are more classes than the listing holds: 1,024 classes, 16,384 fields or
  1,048,576 characters of names.

## Limits

A stream can be up to 64 MiB, assign up to 1,048,576 handles and declare up to
1,048,576 fields and proxy interfaces. Its objects can hold up to 16,777,216
class data sections. An object has one section for each class in its superclass
chain that declares fields or custom data. A stream above any of these is
refused. This release has no runtime override for them.
