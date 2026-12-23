import { artifactFileByteSource } from "../ArtifactFileRange.js";
import { int32LE as int32 } from "../../native/BinaryInteger.fixture.js";
import { pythonPycFixture } from "../../python/PythonPyc.fixture.js";
import { parsePythonPyc } from "../../python/PythonPycParser.js";
import { pythonPycLimitsSchema } from "../../domain/python/pythonPyc.js";
import { createHash } from "node:crypto";
import { open } from "node:fs/promises";
import { expect, it } from "vitest";

import { readPyzArchive } from "./PyzArchive.js";
import { observePyInstallerCookie, readCArchiveToc } from "./CArchiveLayout.js";
import { createTestTempFile } from "../../../tests/fixtures/temporaryDirectory.js";
import {
  cArchiveExecutable,
  PYTHON_39_MAGIC,
  pyzArchive,
} from "./CArchive.fixture.js";

it("lists modules from a supported PYZ and leaves an unknown magic opaque", async () => {
  const body = Buffer.from("module");
  const parsed = await readImage(
    pyzArchive({
      magic: PYTHON_39_MAGIC,
      modules: [{ name: "json.decoder", typeCode: 0, body }],
    }),
  );
  expect(parsed).toMatchObject({ ok: true, value: { kind: "entries" } });
  if (!parsed.ok || parsed.value.kind !== "entries")
    throw new Error("Expected PYZ entries");
  expect(parsed.value.pythonVersion).toBe("3.9");
  expect(parsed.value.entries).toMatchObject([
    { name: "json.decoder", typeCode: 0, role: "module" },
  ]);

  const opaque = await readImage(
    pyzArchive({
      magic: Buffer.alloc(4),
      modules: [{ name: "json.decoder", typeCode: 0, body }],
    }),
  );
  expect(opaque).toMatchObject({ ok: true, value: { kind: "opaque" } });
  if (!opaque.ok || opaque.value.kind !== "opaque")
    throw new Error("Expected an opaque PYZ");
  expect(Buffer.compare(opaque.value.pythonMagic, Buffer.alloc(4))).toBe(0);
  expect(opaque.value.limitation).toContain("left opaque");
  expect(opaque.value.pythonVersion).toBeUndefined();
});

it("leaves a PYZ opaque when the table uses an unsupported marshal type", async () => {
  const image = pyzArchive({
    magic: PYTHON_39_MAGIC,
    modules: [],
    toc: Buffer.from([0x4e]),
  });
  const parsed = await readImage(image);
  expect(parsed).toMatchObject({ ok: true, value: { kind: "opaque" } });
  if (!parsed.ok || parsed.value.kind !== "opaque")
    throw new Error("Expected an opaque PYZ");
  expect(parsed.value.limitation).toContain("left opaque");
  expect(parsed.value.pythonMagic).toEqual(PYTHON_39_MAGIC);
  expect(parsed.value.pythonVersion).toBe("3.9");
  expect(parsed.value.sha256).toBe(
    createHash("sha256").update(image).digest("hex"),
  );
});

it("reports an entry that extends outside the PYZ as an integrity error", async () => {
  const image = pyzArchive({
    magic: PYTHON_39_MAGIC,
    modules: [{ name: "missing", typeCode: 0, body: Buffer.from("x") }],
  });
  image.writeInt32LE(100_000, image.length - 4);
  const parsed = await readImage(image);
  expect(parsed.ok).toBe(false);
  if (parsed.ok) return;
  expect(parsed.error.reason).toBe("integrity");
});

it.each([
  ["PYZ\0", "limit", /table exceeds/iu],
  ["BAD\0", "malformed", /magic does not match/iu],
] as const)(
  "charges the table budget only after PYZ signature admission (%j)",
  async (signature, reason, message) => {
    const header = Buffer.alloc(12);
    header.write(signature);
    PYTHON_39_MAGIC.copy(header, 4);
    header.writeUInt32BE(12, 8);
    const path = await createTestTempFile(
      "rea-pyz-table-budget-",
      "image.pyz",
      header,
    );
    const handle = await open(path, "r+");
    try {
      const size = 12 + 16 * 1024 * 1024 + 1;
      await handle.truncate(size);
      expect(await readPyzArchive(handle, 0, size)).toMatchObject({
        ok: false,
        error: { reason, message: expect.stringMatching(message) },
      });
    } finally {
      await handle.close();
    }
  },
);

it.each([0x61, 0xe9])(
  "rejects a PYZ table whose back-references repeat one long row (byte %i)",
  async (byte) => {
    const name = Buffer.alloc(16 * 1024, byte);
    const refs = 1_000;
    const row = Buffer.concat([
      Buffer.from([0x28 | 0x80]),
      int32(2),
      Buffer.from([0x61]),
      int32(name.length),
      name,
      Buffer.from([0x29, 3, 0x69]),
      int32(3),
      Buffer.from([0x69]),
      int32(0),
      Buffer.from([0x69]),
      int32(0),
    ]);
    const reference = Buffer.concat([Buffer.from([0x72]), int32(0)]);
    const table = Buffer.concat([
      Buffer.from([0x5b]),
      int32(refs),
      row,
      ...Array.from({ length: refs - 1 }, () => reference),
    ]);
    const header = Buffer.alloc(12);
    header.write("PYZ\0");
    PYTHON_39_MAGIC.copy(header, 4);
    header.writeUInt32BE(12, 8);
    const image = Buffer.concat([header, table]);
    expect(image.length).toBeLessThan(32 * 1024);

    const parsed = await readImage(image);
    expect(parsed).toMatchObject({ ok: false, error: { reason: "limit" } });
    if (parsed.ok) return;
    expect(parsed.error.message).toContain("expand past");
  },
);

it.each([0x61, 0x41, 0x7a, 0x5a, 0x75])(
  "preserves namespace text from one-byte and UTF-8 marshal encodings (tag %i)",
  async (tag) => {
    const name = "é".repeat(64);
    const encoded = Buffer.from(name, tag === 0x75 ? "utf8" : "latin1");
    const table = Buffer.concat([
      Buffer.from([0x5b]),
      int32(1),
      Buffer.from([0x29, 2, tag]),
      tag === 0x7a || tag === 0x5a
        ? Buffer.from([encoded.length])
        : int32(encoded.length),
      encoded,
      Buffer.from([0x29, 3, 0x69]),
      int32(3),
      Buffer.from([0x69]),
      int32(0),
      Buffer.from([0x69]),
      int32(0),
    ]);
    const image = pyzArchive({
      magic: PYTHON_39_MAGIC,
      modules: [],
      toc: table,
    });
    expect(await readImage(image)).toMatchObject({
      ok: true,
      value: {
        kind: "entries",
        sha256: createHash("sha256").update(image).digest("hex"),
        entries: [{ name, role: "namespace", typeCode: 3, length: 0 }],
      },
    });
  },
);

const readImage = async (bytes: Buffer, declaredSize = bytes.length) => {
  const path = await createTestTempFile("rea-pyz-file-", "image.pyz", bytes);
  const handle = await open(path, "r");
  try {
    return await readPyzArchive(handle, 0, declaredSize);
  } finally {
    await handle.close();
  }
};

it.each([0, 0xffffffff])(
  "retains an unknown Python magic and full-image digest with invalid TOC offset %s",
  async (offset) => {
    const image = pyzArchive({ magic: Buffer.from([1, 2, 3, 4]), modules: [] });
    image.writeUInt32BE(offset, 8);
    expect(await readImage(image)).toMatchObject({
      ok: true,
      value: {
        kind: "opaque",
        pythonMagic: Buffer.from([1, 2, 3, 4]),
        pythonVersion: undefined,
        sha256: createHash("sha256").update(image).digest("hex"),
        limitation: expect.stringContaining("not in the supported set"),
      },
    });
  },
);

it.each([4, 8, 11])(
  "reports a PYZ header cut to %i bytes after its magic as truncated",
  async (size) => {
    const header = Buffer.alloc(size);
    header.write("PYZ\0", 0, "latin1");
    PYTHON_39_MAGIC.copy(header, 4, 0, Math.max(0, Math.min(4, size - 4)));
    expect(await readImage(header)).toMatchObject({
      ok: false,
      error: {
        reason: "truncated",
        message: `PYZ header needs 12 bytes; the archive has ${String(size)} bytes`,
      },
    });
  },
);

it.each([0, 3])(
  "keeps a %i-byte PYZ signature too short to be present malformed",
  async (size) => {
    expect(await readImage(Buffer.alloc(size))).toMatchObject({
      ok: false,
      error: {
        reason: "malformed",
        message: "PYZ archive magic does not match",
      },
    });
  },
);

it("keeps a short foreign PYZ magic malformed", async () => {
  expect(await readImage(Buffer.from("BAD\0", "latin1"))).toMatchObject({
    ok: false,
    error: { reason: "malformed", message: "PYZ archive magic does not match" },
  });
});

it.each([
  ["PYZ\0", "truncated", /table.*truncated/iu],
  ["BAD\0", "malformed", /magic does not match/iu],
] as const)(
  "reads a table only after PYZ signature admission (%j)",
  async (signature, reason, message) => {
    const header = Buffer.alloc(12);
    header.write(signature);
    PYTHON_39_MAGIC.copy(header, 4);
    header.writeUInt32BE(12, 8);
    expect(await readImage(header, 16)).toMatchObject({
      ok: false,
      error: { reason, message: expect.stringMatching(message) },
    });
  },
);

it.each([
  { magic: 3412, layout: "py38", version: "3.8", reconstructable: false },
  { magic: 3571, layout: "py311", version: "3.13", reconstructable: true },
] as const)(
  "keeps standalone identity separate from PYZ reconstruction for magic $magic",
  async ({ magic, layout, version, reconstructable }) => {
    const pyc = pythonPycFixture(layout, { magic });
    const standalone = parsePythonPyc(
      pyc,
      {
        path: "/fixtures/module.pyc",
        bytes: pyc.length,
        sha256: createHash("sha256").update(pyc).digest("hex"),
      },
      pythonPycLimitsSchema.parse({}),
    );
    expect(standalone.header.python_version).toBe(version);
    const image = pyzArchive({
      magic: pyc.subarray(0, 4),
      modules: [{ name: "module", typeCode: 0, body: pyc.subarray(16) }],
    });
    const parsed = await readImage(image);
    expect(parsed).toMatchObject({
      ok: true,
      value: {
        kind: reconstructable ? "entries" : "opaque",
        pythonMagic: pyc.subarray(0, 4),
        pythonVersion: reconstructable ? version : undefined,
        sha256: createHash("sha256").update(image).digest("hex"),
      },
    });
    if (parsed.ok && parsed.value.kind === "entries")
      expect(parsed.value.entries).toMatchObject([
        { name: "module", typeCode: 0, role: "module" },
      ]);
  },
);

it("reports read-coverage integrity instead of truncation when a CArchive shrinks before reading its TOC", async () => {
  const bytes = cArchiveExecutable({
    layout: "2.1",
    pythonVersion: 309,
    members: [
      {
        name: "main",
        typeCode: "s",
        payload: Buffer.from("pass\n"),
        compress: false,
      },
    ],
  });
  const path = await createTestTempFile(
    "rea-pyinstaller-toc-shrink-",
    "app",
    bytes,
  );
  const handle = await open(path, "r+");
  try {
    const observed = await observePyInstallerCookie(
      artifactFileByteSource(handle, bytes.length),
    );
    expect(observed).toMatchObject({ state: "located" });
    if (observed.state !== "located")
      throw new Error("Expected a located CArchive cookie");
    const { cookie } = observed;
    await handle.truncate(cookie.archiveStart + cookie.tocOffset + 4);
    await expect(
      readCArchiveToc(handle, cookie, undefined, bytes.length),
    ).rejects.toMatchObject({
      reason: "integrity",
      integrityCheck: "read-coverage",
    });
  } finally {
    await handle.close();
  }
});

it.each([
  ["header", 4],
  ["table", 12],
] as const)(
  "reports read-coverage integrity instead of truncation when a PYZ shrinks before reading its %s",
  async (_stage, shrunkBytes) => {
    const image = pyzArchive({
      magic: PYTHON_39_MAGIC,
      modules: [{ name: "app", typeCode: 0, body: Buffer.from("module body") }],
    });
    const path = await createTestTempFile(
      "rea-pyz-shrink-",
      "image.pyz",
      image,
    );
    const handle = await open(path, "r+");
    try {
      await handle.truncate(shrunkBytes);
      await expect(
        readPyzArchive(handle, 0, image.length, undefined, image.length),
      ).rejects.toMatchObject({
        reason: "integrity",
        integrityCheck: "read-coverage",
      });
    } finally {
      await handle.close();
    }
  },
);
