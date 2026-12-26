import { buffer } from "node:stream/consumers";

import { expect, it } from "vitest";

import { closedAfterTest } from "../../tests/support/closedAfterTest.js";

import { collectEntriesWithCoverage } from "../../tests/fixtures/artifactEntries.js";
import { classifyArtifactBytesAtPath } from "../../tests/fixtures/artifactClassification.js";
import { scanCanonicalArtifactInventory } from "../../tests/fixtures/artifactInventory.js";
import { createTestTempFile } from "../../tests/fixtures/temporaryDirectory.js";
import {
  buildNro,
  buildNso,
  defaultText,
  MODULE_ID,
} from "../domain/switchExecutable.fixture.js";
import { parseBinaryTarget } from "../application/BinaryTargetResolver.js";
import { recognizeArtifactFormat } from "../domain/artifactFormatRecognition.js";
import { SwitchExecutableArtifactReader } from "./SwitchExecutableArtifactReader.js";

const writeCarrier = (name: string, bytes: Buffer): Promise<string> =>
  createTestTempFile("rea-switch-", name, bytes);

it("classifies NSO and NRO executables by magic", () => {
  expect(classifyArtifactBytesAtPath("main", buildNso())).toEqual({
    kind: "container",
    format: "nso",
  });
  expect(classifyArtifactBytesAtPath("app.nro", buildNro())).toEqual({
    kind: "container",
    format: "nro",
  });
});

it("inventories NSO segments with module id, offsets and hash status", async () => {
  const path = await writeCarrier("main.nso", buildNso());
  const snapshot = await scanCanonicalArtifactInventory(path);
  expect(snapshot.manifest.root_format).toBe("nso");
  expect(snapshot.coverage.status).toBe("complete");
  const root = snapshot.occurrences.find((row) => row.logical_path === ".");
  expect(root?.format_metadata).toMatchObject({
    kind: "switch-executable",
    format: "nso",
    module_id: MODULE_ID.toString("hex"),
    mod0_offset: 0x10,
    unknown_flags: 0,
    asset_section: null,
  });
  const segments = snapshot.occurrences
    .filter((row) => row.logical_path !== ".")
    .map((row) => [row.logical_path, row.format_metadata])
    .sort();
  expect(segments).toEqual([
    [
      "data.bin",
      expect.objectContaining({
        role: "data",
        compressed: true,
        hash_status: "match",
        memory_offset: 0x2000,
      }),
    ],
    [
      "rodata.bin",
      expect.objectContaining({
        role: "rodata",
        compressed: false,
        hash_status: "match",
      }),
    ],
    [
      "text.bin",
      expect.objectContaining({
        role: "text",
        compressed: true,
        hash_status: "match",
        file_offset: 0x100,
      }),
    ],
  ]);
});

it.each([
  [true, Buffer.alloc(0), "complete"],
  [true, Buffer.from("tail"), "unknown"],
  [true, Buffer.alloc(16), "unknown"],
  [false, Buffer.alloc(0), "complete"],
  [false, Buffer.from("tail"), "unknown"],
  [false, Buffer.alloc(16), "unknown"],
] as const)(
  "reports NSO coverage with compression %s and tail %j",
  async (compressed, tail, status) => {
    const image = buildNso({ compress: [compressed, compressed, compressed] });
    const snapshot = await scanCanonicalArtifactInventory(
      await writeCarrier("extended.nso", Buffer.concat([image, tail])),
    );
    expect(snapshot.coverage.status).toBe(status);
    expect(snapshot.occurrences.map((row) => row.logical_path).sort()).toEqual([
      ".",
      "data.bin",
      "rodata.bin",
      "text.bin",
    ]);
    for (const row of snapshot.occurrences.slice(1))
      expect(row.format_metadata).toMatchObject({ hash_status: "match" });
    if (tail.length > 0)
      expect(snapshot.limitations.join(" ")).toContain(
        `${String(tail.length)} byte(s) starting at offset ${String(image.length)}`,
      );
  },
);

it.each([
  ["name", false],
  ["name", true],
  ["order", false],
  ["order", true],
  ["empty", false],
  ["empty", true],
] as const)(
  "accounts for a %s NSO layout with an unexplained tail: %s",
  async (layout, extended) => {
    let image =
      layout === "empty"
        ? buildNso({
            segments: [defaultText(), Buffer.from("rodata"), Buffer.alloc(0)],
            compress: [true, false, false],
          })
        : buildNso();
    const header = Buffer.from(image.subarray(0, 0x100));
    if (layout === "name") {
      const name = Buffer.from("module\0");
      header.writeUInt32LE(0x100, 0x1c);
      header.writeUInt32LE(name.length, 0x2c);
      for (const at of [0x10, 0x20, 0x30])
        header.writeUInt32LE(image.readUInt32LE(at) + name.length, at);
      image = Buffer.concat([header, name, image.subarray(0x100)]);
    } else if (layout === "order") {
      const parts: Buffer[] = [header];
      let offset = 0x100;
      for (const index of [2, 0, 1]) {
        const at = 0x10 + index * 0x10;
        const start = image.readUInt32LE(at);
        const size = image.readUInt32LE(0x60 + index * 4);
        header.writeUInt32LE(offset, at);
        parts.push(image.subarray(start, start + size));
        offset += size;
      }
      image = Buffer.concat(parts);
    } else {
      image.writeUInt32LE(image.length + Number(extended), 0x30);
    }
    const snapshot = await scanCanonicalArtifactInventory(
      await writeCarrier(
        "layout.nso",
        Buffer.concat([image, extended ? Buffer.of(1) : Buffer.alloc(0)]),
      ),
    );
    expect(snapshot.coverage.status).toBe(extended ? "unknown" : "complete");
    if (extended)
      expect(snapshot.limitations.join(" ")).toContain(
        `1 byte(s) starting at offset ${String(image.length)}`,
      );
  },
);

it.each([false, true])(
  "accounts for header-only NSO storage with a tail: %s",
  async (extended) => {
    const image = buildNso({
      segments: [Buffer.alloc(0), Buffer.alloc(0), Buffer.alloc(0)],
      compress: [false, false, false],
    });
    for (const at of [0x10, 0x20, 0x30]) image.writeUInt32LE(0, at);
    const snapshot = await scanCanonicalArtifactInventory(
      await writeCarrier(
        "empty.nso",
        Buffer.concat([image, extended ? Buffer.of(1) : Buffer.alloc(0)]),
      ),
    );
    expect(snapshot.coverage.status).toBe(extended ? "unknown" : "complete");
    if (extended)
      expect(snapshot.limitations.join(" ")).toContain(
        "1 byte(s) starting at offset 256",
      );
  },
);

it("accounts for stored bytes of compressed empty NSO segments", async () => {
  const image = buildNso({
    segments: [defaultText(), Buffer.alloc(0), Buffer.alloc(0)],
    compress: [true, true, true],
  });
  const snapshot = await scanCanonicalArtifactInventory(
    await writeCarrier("compressed-empty.nso", image),
  );
  expect(snapshot.coverage.status).toBe("complete");
  expect(
    snapshot.occurrences.find((row) => row.logical_path === "data.bin")
      ?.format_metadata,
  ).toMatchObject({ file_size: 1, hash_status: "match" });
});

it("serves compressed NSO segments as their decompressed bytes", async () => {
  const path = await writeCarrier("main.nso", buildNso());
  const reader = closedAfterTest(
    new SwitchExecutableArtifactReader(path, "nso"),
  );
  const contents = new Map<string, Buffer>();
  for await (const entry of reader.entries())
    contents.set(entry.path, await buffer(await reader.open(entry)));
  expect(contents.get("text.bin")?.equals(defaultText())).toBe(true);
  expect(contents.get("rodata.bin")?.toString()).toBe("read-only data segment");
  expect(contents.get("data.bin")?.toString()).toBe("writable data");
});

it("reports a hash mismatch as a limitation without dropping the segment", async () => {
  const path = await writeCarrier("bad-hash.nso", buildNso({ corruptHash: 1 }));
  const reader = closedAfterTest(
    new SwitchExecutableArtifactReader(path, "nso"),
  );
  const { entries, coverage } = await collectEntriesWithCoverage(reader);
  expect(entries.map((entry) => entry.path)).toEqual([
    "text.bin",
    "rodata.bin",
    "data.bin",
  ]);
  expect(entries[1]?.formatMetadata).toMatchObject({
    hash_status: "mismatch",
  });
  expect(entries[1]?.limitations.join(" ")).toContain("does not match");
  expect(coverage.at(-1)).toMatchObject({ status: "unknown" });
});

it("reports not-checked when the header does not ask for a hash check", async () => {
  const path = await writeCarrier(
    "nocheck.nso",
    buildNso({ hashCheck: [false, false, false], corruptHash: 0 }),
  );
  const reader = closedAfterTest(
    new SwitchExecutableArtifactReader(path, "nso"),
  );
  const statuses = [];
  for await (const entry of reader.entries())
    statuses.push(
      (entry.formatMetadata as { hash_status: string }).hash_status,
    );
  expect(statuses).toEqual(["not-checked", "not-checked", "not-checked"]);
});

it("reports unknown NRO flag bits as unknown coverage while keeping its assets", async () => {
  const bytes = buildNro({
    assets: { icon: Buffer.from("icon-bytes") },
  });
  bytes.writeUInt32LE(0x4, 0x1c);
  const path = await writeCarrier("unknown-flags.nro", bytes);
  const snapshot = await scanCanonicalArtifactInventory(path);
  expect(snapshot.coverage.status).toBe("unknown");
  expect(snapshot.limitations).toContain(
    "NRO flags set unknown bits 0x4; they are reported but not interpreted.",
  );
  const root = snapshot.occurrences.find((row) => row.logical_path === ".");
  expect(root?.format_metadata).toMatchObject({
    kind: "switch-executable",
    format: "nro",
    flags: 4,
    unknown_flags: 4,
  });
  expect(snapshot.occurrences.map((row) => row.logical_path).sort()).toEqual([
    ".",
    "assets/icon.jpg",
    "data.bin",
    "rodata.bin",
    "text.bin",
  ]);
  const reader = closedAfterTest(
    new SwitchExecutableArtifactReader(path, "nro"),
  );
  const { entries } = await collectEntriesWithCoverage(reader);
  const icon = entries.find((entry) => entry.path === "assets/icon.jpg");
  if (icon === undefined) throw new Error("The NRO icon was not listed.");
  const iconBytes = await buffer(await reader.open(icon));
  expect(iconBytes.equals(Buffer.from("icon-bytes"))).toBe(true);
});

it("inventories NRO segments and ASET icon, NACP and RomFS", async () => {
  const path = await writeCarrier(
    "app.nro",
    buildNro({
      assets: {
        icon: Buffer.from("icon-bytes"),
        nacp: Buffer.from("nacp-bytes"),
        romfs: Buffer.from("romfs-bytes"),
      },
    }),
  );
  const snapshot = await scanCanonicalArtifactInventory(path);
  expect(snapshot.manifest.root_format).toBe("nro");
  expect(snapshot.coverage.status).toBe("complete");
  const root = snapshot.occurrences.find((row) => row.logical_path === ".");
  expect(root?.format_metadata).toMatchObject({
    kind: "switch-executable",
    format: "nro",
    mod0_offset: 0x80,
    mod0_present: true,
    asset_section: { offset: 0xb2, version: 0 },
  });
  expect(snapshot.occurrences.map((row) => row.logical_path).sort()).toEqual([
    ".",
    "assets/control.nacp",
    "assets/icon.jpg",
    "assets/romfs.bin",
    "data.bin",
    "rodata.bin",
    "text.bin",
  ]);
  const reader = closedAfterTest(
    new SwitchExecutableArtifactReader(path, "nro"),
  );
  for await (const entry of reader.entries())
    if (entry.path === "assets/romfs.bin")
      expect((await buffer(await reader.open(entry))).toString()).toBe(
        "romfs-bytes",
      );
});

it.each([0n, 0x37n])(
  "omits an ASET asset starting inside its header at %s",
  async (relative) => {
    const image = buildNro({
      assets: {
        icon: Buffer.from("icon-bytes"),
        romfs: Buffer.from("romfs-bytes"),
      },
    });
    const aset = image.readUInt32LE(0x18);
    image.writeBigUInt64LE(relative, aset + 0x28);
    const snapshot = await scanCanonicalArtifactInventory(
      await writeCarrier("overlap.nro", image),
    );
    expect(snapshot.coverage.status).toBe("unknown");
    expect(snapshot.limitations.join(" ")).toContain(
      "romfs asset starts inside the ASET header",
    );
    expect(snapshot.occurrences.map((row) => row.logical_path).sort()).toEqual([
      ".",
      "assets/icon.jpg",
      "data.bin",
      "rodata.bin",
      "text.bin",
    ]);
  },
);

it("keeps NRO assets when bytes follow the last ASET range", async () => {
  const image = buildNro({ assets: { romfs: Buffer.from("romfs-bytes") } });
  const suffix = Buffer.from("extra");
  const path = await writeCarrier(
    "extended.nro",
    Buffer.concat([image, suffix]),
  );
  const snapshot = await scanCanonicalArtifactInventory(path);
  expect(snapshot.occurrences.map((row) => row.logical_path)).toContain(
    "assets/romfs.bin",
  );
  expect(snapshot.coverage.status).toBe("unknown");
  expect(snapshot.limitations).toEqual(
    expect.arrayContaining([
      expect.stringContaining(`5 byte(s) at offset ${String(image.length)}`),
    ]),
  );
});

it("opens NRO text including the startup header from offset zero", async () => {
  const image = buildNro();
  const textEnd = image.readUInt32LE(0x28);
  image.writeUInt32LE(0, 0x20);
  image.writeUInt32LE(textEnd, 0x24);
  const path = await writeCarrier("homebrew.nro", image);
  const reader = closedAfterTest(
    new SwitchExecutableArtifactReader(path, "nro"),
  );
  const { entries, coverage } = await collectEntriesWithCoverage(reader);
  expect(coverage.at(-1)).toMatchObject({ status: "complete" });
  const text = entries.find((entry) => entry.path === "text.bin");
  expect(text?.formatMetadata).toMatchObject({
    file_offset: 0,
    file_size: textEnd,
  });
  expect(await buffer(await reader.open(text!))).toEqual(
    image.subarray(0, textEnd),
  );
});

it("marks the NRO asset section absent when no ASET follows", async () => {
  const path = await writeCarrier("plain.nro", buildNro());
  const snapshot = await scanCanonicalArtifactInventory(path);
  const root = snapshot.occurrences.find((row) => row.logical_path === ".");
  expect(root?.format_metadata).toMatchObject({ asset_section: null });
  expect(snapshot.coverage.status).toBe("complete");
});

it.each([
  ["nso", "main", buildNso().subarray(0, 3), 0x100],
  ["nro", "app.nro", buildNro().subarray(0, 0x13), 0x80],
] as const)(
  "reports a %s file cut before the last magic byte as a truncated header",
  async (format, name, bytes, requiredBytes) => {
    expect(classifyArtifactBytesAtPath(name, bytes)).toEqual({
      kind: "container",
      format,
    });
    const path = await writeCarrier(name, bytes);
    expect(await parseBinaryTarget(path)).toMatchObject({
      ok: true,
      value: { kind: "archive", format },
    });
    const reader = closedAfterTest(
      new SwitchExecutableArtifactReader(path, format),
    );
    await expect(collectEntriesWithCoverage(reader)).rejects.toMatchObject({
      reason: "truncated",
      parseFailure: {
        kind: "truncated",
        format,
        detail: `${format.toUpperCase()} header is truncated: ${String(bytes.length)} of ${String(requiredBytes)} bytes`,
        offset: 0,
        field: "header",
        extent: { availableBytes: bytes.length, requiredBytes },
      },
    });
  },
);

it("keeps shorter and different magic prefixes unrecognized", () => {
  const nso = buildNso();
  const nro = buildNro();
  const otherNso = Buffer.concat([
    Buffer.from("NSO1", "latin1"),
    nso.subarray(4, 8),
  ]);
  const otherNro = Buffer.from(nro.subarray(0, 0x18));
  otherNro.write("NRO1", 0x10, "latin1");
  for (const [name, bytes] of [
    ["main", nso.subarray(0, 2)],
    ["main", otherNso],
    ["app.nro", nro.subarray(0, 0x12)],
    ["app.nro", otherNro],
  ] as const)
    expect(classifyArtifactBytesAtPath(name, bytes).format).toBe("file");
});

it.each([
  ["nso", 1],
  ["nso", 2],
  ["nso", 3],
  ["nro", 0x11],
  ["nro", 0x12],
  ["nro", 0x13],
] as const)(
  "keeps a %s magic prefix of %i bytes from a longer file unrecognized",
  (format, length) => {
    const image = format === "nso" ? buildNso() : buildNro();
    expect(
      recognizeArtifactFormat({
        prefix: image.subarray(0, length),
        fileSize: 0x100,
        espFlashLayout: false,
      })?.format,
    ).not.toBe(format);
  },
);
