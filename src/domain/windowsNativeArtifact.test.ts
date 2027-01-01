import { createHash } from "node:crypto";
import { expect, it } from "vitest";
import {
  windowsDelayImportFixture,
  windowsNativeArtifactFixture,
} from "../../tests/fixtures/windowsNativeArtifact.js";
import {
  createWindowsNativeManifest,
  parseWindowsNativeManifest,
  validateWindowsNativeArtifact,
  validateWindowsNativeDelayImports,
} from "./windowsNativeArtifact.js";

it("produces and admits the exact manifest/byte identity", () => {
  const { bytes, manifest } = windowsNativeArtifactFixture();
  const created = createWindowsNativeManifest("1.0.0", bytes);
  expect(created).toEqual({ ok: true, value: manifest });
  const parsed = parseWindowsNativeManifest(manifest, "1.0.0");
  expect(parsed).toEqual(created);
  if (!parsed.ok) throw parsed.error;
  expect(validateWindowsNativeArtifact(parsed.value, bytes)).toEqual({
    ok: true,
    value: undefined,
  });
  expect(parseWindowsNativeManifest(manifest, "2.0.0")).toMatchObject({
    ok: false,
    error: {
      message:
        'Windows native artifact belongs to another REA version: its manifest declares packageVersion "1.0.0" and this REA package is "2.0.0"',
    },
  });
  expect(
    validateWindowsNativeArtifact(parsed.value, Buffer.alloc(128)),
  ).toMatchObject({
    ok: false,
    error: { message: expect.stringContaining("SHA-256") },
  });
});

it.each([null, [], {}, "manifest"])(
  "rejects malformed manifest %j",
  (value) => {
    expect(parseWindowsNativeManifest(value, "1.0.0")).toMatchObject({
      ok: false,
      error: { _tag: "WindowsNativeArtifactError" },
    });
  },
);

it("rejects missing and unknown manifest fields", () => {
  const { manifest } = windowsNativeArtifactFixture();
  expect(
    parseWindowsNativeManifest({ ...manifest, extra: true }, "1.0.0"),
  ).toMatchObject({ ok: false });
  for (const key of Object.keys(manifest)) {
    const incomplete: Record<string, unknown> = { ...manifest };
    delete incomplete[key];
    expect(parseWindowsNativeManifest(incomplete, "1.0.0")).toMatchObject({
      ok: false,
    });
    expect(
      parseWindowsNativeManifest({ ...manifest, [key]: null }, "1.0.0"),
    ).toMatchObject({ ok: false });
  }
});

it.each([
  "platform",
  "architecture",
  "abiVersion",
  "nodeApiVersion",
  "artifact",
  "artifactSha256",
])("rejects unsupported %s", (key) => {
  const { manifest } = windowsNativeArtifactFixture();
  expect(
    parseWindowsNativeManifest({ ...manifest, [key]: "unsupported" }, "1.0.0"),
  ).toMatchObject({ ok: false });
});

it.each([0, 63, 64, 89, 128])(
  "rejects invalid PE content in %i bytes",
  (length) => {
    expect(
      createWindowsNativeManifest("1.0.0", Buffer.alloc(length)),
    ).toMatchObject({ ok: false });
  },
);

it.each(["offset", "signature", "machine", "optional magic"])(
  "rejects invalid PE %s with a matching digest",
  (field) => {
    const { bytes } = windowsNativeArtifactFixture();
    if (field === "offset") bytes.writeUInt32LE(0xffff_ffff, 0x3c);
    if (field === "signature") bytes.write("BAD!", 64, "ascii");
    if (field === "machine") bytes.writeUInt16LE(0x14c, 68);
    if (field === "optional magic") bytes.writeUInt16LE(0x10b, 88);
    const { manifest } = windowsNativeArtifactFixture();
    manifest.artifactSha256 = createHash("sha256").update(bytes).digest("hex");
    const parsed = parseWindowsNativeManifest(manifest, "1.0.0");
    if (!parsed.ok) throw parsed.error;
    expect(validateWindowsNativeArtifact(parsed.value, bytes)).toMatchObject({
      ok: false,
      error: { message: expect.stringContaining("PE32+") },
    });
  },
);

it.each([0, 1, 65, 0xffff])(
  "rejects an unavailable declared optional header of %i bytes",
  (length) => {
    const { bytes } = windowsNativeArtifactFixture();
    bytes.writeUInt16LE(length, 84);
    expect(createWindowsNativeManifest("1.0.0", bytes)).toMatchObject({
      ok: false,
      error: { message: expect.stringContaining("PE32+") },
    });
  },
);

it.each([2, 32, 63, 64])(
  "admits PE32+ identity in a present declared header of %i bytes",
  (length) => {
    const { bytes } = windowsNativeArtifactFixture();
    bytes.writeUInt16LE(length, 84);
    expect(createWindowsNativeManifest("1.0.0", bytes)).toMatchObject({
      ok: true,
    });
  },
);

type DelayImports = ReturnType<typeof windowsDelayImportFixture>;

const separateHandleSection = ({
  bytes,
  section,
  descriptors,
}: DelayImports) => {
  const extended = Buffer.alloc(bytes.length + 8);
  bytes.copy(extended);
  extended.writeUInt16LE(3, 70);
  extended.writeUInt32LE(0x4000_0040, section + 36);
  const handles = section + 80;
  extended.write(".data", handles, "ascii");
  extended.writeUInt32LE(8, handles + 8);
  extended.writeUInt32LE(0x3000, handles + 12);
  extended.writeUInt32LE(8, handles + 16);
  extended.writeUInt32LE(bytes.length, handles + 20);
  extended.writeUInt32LE(0xc000_0040, handles + 36);
  extended.writeUInt32LE(0x3000, descriptors + 8);
  return extended;
};

it.each<[string, (file: DelayImports) => Buffer | void]>([
  ["a complete table", () => undefined],
  [
    "a module handle in the zero-filled section tail",
    ({ bytes, section, descriptors }) => {
      bytes.writeUInt32LE(200, section + 8);
      bytes.writeUInt32LE(0x10c0, descriptors + 8);
    },
  ],
  [
    "a module handle that crosses into the zero-filled tail",
    ({ bytes, section, descriptors }) => {
      bytes.writeUInt32LE(200, section + 8);
      bytes.writeUInt32LE(0x10bc, descriptors + 8);
    },
  ],
  [
    "a directory that ends without an empty descriptor",
    ({ bytes, directory }) => {
      bytes.writeUInt32LE(32, directory + 4);
    },
  ],
  ["read-only names beside a writable module handle", separateHandleSection],
])("admits delay imports with %s", (_label, change) => {
  const file = windowsDelayImportFixture();
  const bytes = change(file) ?? file.bytes;
  expect(validateWindowsNativeDelayImports(bytes)).toEqual({
    ok: true,
    value: undefined,
  });
});

const MODULE_HANDLE = "module handle outside writable PE data";
const ADDRESS_TABLE = "address table outside writable PE data";
const UNSUPPORTED = "unsupported bound/unload/timestamp delay-import fields";

it.each<[string, string, (file: DelayImports) => void]>([
  [
    "a nonzero module handle that crosses into the zero-filled tail",
    MODULE_HANDLE,
    ({ bytes, section, descriptors }) => {
      bytes.writeUInt32LE(200, section + 8);
      bytes.writeUInt32LE(0x10bc, descriptors + 8);
      bytes[descriptors + 188] = 1;
    },
  ],
  [
    "a nonzero low module handle byte",
    MODULE_HANDLE,
    ({ bytes, descriptors }) => {
      bytes.writeBigUInt64LE(1n, descriptors + 160);
    },
  ],
  [
    "a nonzero high module handle byte",
    MODULE_HANDLE,
    ({ bytes, descriptors }) => {
      bytes.writeBigUInt64LE(1n << 56n, descriptors + 160);
    },
  ],
  [
    "a module handle past its section",
    MODULE_HANDLE,
    ({ bytes, descriptors }) => {
      bytes.writeUInt32LE(0x10c0, descriptors + 8);
    },
  ],
  [
    "a module handle in a read-only section",
    MODULE_HANDLE,
    ({ bytes, section }) => {
      bytes.writeUInt32LE(0x4000_0040, section + 36);
    },
  ],
  [
    "a bound import table",
    UNSUPPORTED,
    ({ bytes, descriptors }) => {
      bytes.writeUInt32LE(1, descriptors + 20);
    },
  ],
  [
    "an unload table",
    UNSUPPORTED,
    ({ bytes, descriptors }) => {
      bytes.writeUInt32LE(1, descriptors + 24);
    },
  ],
  [
    "a timestamp",
    UNSUPPORTED,
    ({ bytes, descriptors }) => {
      bytes.writeUInt32LE(1, descriptors + 28);
    },
  ],
  [
    "a DLL name past its section",
    "unreadable or unterminated delay-import DLL name",
    ({ bytes, descriptors }) => {
      bytes.writeUInt32LE(0x10c0, descriptors + 4);
    },
  ],
  [
    "a second descriptor past the declared directory",
    "unterminated delay-import directory",
    ({ bytes, directory, descriptors }) => {
      bytes.writeUInt32LE(32, directory + 4);
      bytes.writeUInt32LE(1, descriptors + 32);
    },
  ],
  [
    "an address table past its file data",
    ADDRESS_TABLE,
    ({ bytes, delaySection }) => {
      bytes.writeUInt32LE(40, delaySection + 8);
    },
  ],
  [
    "an address table in a read-only section",
    ADDRESS_TABLE,
    ({ bytes, delaySection }) => {
      bytes.writeUInt32LE(0x4000_0040, delaySection + 36);
    },
  ],
  [
    "an address table in an unreadable section",
    ADDRESS_TABLE,
    ({ bytes, delaySection }) => {
      bytes.writeUInt32LE(0x8000_0040, delaySection + 36);
    },
  ],
  [
    "a directory in an unreadable section",
    "unreadable delay-import directory",
    ({ bytes, section }) => {
      bytes.writeUInt32LE(0x8000_0040, section + 36);
    },
  ],
  [
    "nonzero address table padding",
    ADDRESS_TABLE,
    ({ bytes }) => {
      bytes[bytes.length - 1] = 1;
    },
  ],
  [
    "an address table shorter than its name table",
    ADDRESS_TABLE,
    ({ bytes, delaySlots }) => {
      bytes.writeBigUInt64LE(0n, delaySlots + 8);
    },
  ],
  [
    "an empty import name",
    ADDRESS_TABLE,
    ({ bytes, descriptors }) => {
      bytes[descriptors + 106] = 0;
    },
  ],
  [
    "no directory",
    "no valid delay-import directory",
    ({ bytes, directory }) => {
      bytes.fill(0, directory, directory + 8);
    },
  ],
])("rejects delay imports with %s", (_label, message, change) => {
  const file = windowsDelayImportFixture();
  change(file);
  expect(validateWindowsNativeDelayImports(file.bytes)).toMatchObject({
    ok: false,
    error: { message: expect.stringContaining(message) },
  });
});
