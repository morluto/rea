import { describe, expect, it } from "vitest";

import { recognizeBoundedArtifactFormat } from "./artifactFormatRecognition.js";
import {
  hasRenpyArchiveHeader,
  layoutRenpyArchive,
  parseRenpyArchiveHeader,
  type RenpyIndexFile,
} from "./renpyArchive.js";
import { PYTHON_RENPY_ARCHIVES } from "./renpyArchive.fixture.js";

const headerOf = (text: string, fileSize = 1000) =>
  parseRenpyArchiveHeader(Buffer.from(text), fileSize);
const V3 = "RPA-3.0 0000000000000064 42424242\n";

describe("Ren'Py archive recognition", () => {
  it.each([
    ...PYTHON_RENPY_ARCHIVES.map(({ name, bytes }) => [name, bytes] as const),
    ["another version", Buffer.from("RPA-4.0 0000000000000064 0\n")] as const,
    ["a file cut inside its magic", Buffer.from("RPA-3")] as const,
  ])("claims %s", (_name, bytes) => {
    expect(
      recognizeBoundedArtifactFormat({
        prefix: bytes,
        fileSize: bytes.length,
        xmlPlistSignature: false,
      }),
    ).toBe("renpy-archive");
  });

  it("leaves similar text unclaimed", () => {
    for (const text of ["RPA-3.0\n plain", "RPA report", "RPA"])
      expect(hasRenpyArchiveHeader(Buffer.from(text), text.length)).toBe(false);
  });
});

describe("Ren'Py archive header", () => {
  it("reads the index offset and key", () => {
    expect(headerOf(V3)).toEqual({
      version: "3.0",
      bytes: 34,
      indexOffset: 100,
      key: 0x42424242,
    });
    expect(headerOf("RPA-2.0 0000000000000064\n")).toMatchObject({
      version: "2.0",
      key: null,
    });
  });

  it.each([
    ["another version", "RPA-4.0 0000000000000064 0\n", 1000, "unsupported"],
    ["a cut magic", "RPA-3", 5, "truncated"],
    ["a cut header", V3.slice(0, 20), 20, "truncated"],
    ["a bad offset", V3.replace("0064", "zz64"), 1000, "malformed"],
    ["an index inside the header", V3.replace("64 ", "08 "), 1000, "malformed"],
    ["an index past the end", V3, 100, "truncated"],
  ])("refuses %s", (_name, text, fileSize, kind) => {
    expect(() => headerOf(text, fileSize)).toThrow(
      expect.objectContaining({ failure: expect.objectContaining({ kind }) }),
    );
  });
});

describe("Ren'Py archive layout", () => {
  const segment = (offset: number, length: number, hasPrefix = false) => ({
    offset: BigInt(offset),
    length: BigInt(length),
    hasPrefix,
  });
  const layout = (files: readonly RenpyIndexFile[], padding = false) =>
    layoutRenpyArchive(
      150,
      { version: "2.0", bytes: 25, indexOffset: 100, key: null },
      { storedBytes: 50, files },
      () => Promise.resolve(padding),
    );

  it("accounts for the marker written before each file", async () => {
    const files = [
      { name: "a", segments: [segment(42, 0)] },
      { name: "b", segments: [segment(59, 24)] },
      { name: "empty", segments: [segment(100, 0)] },
    ];
    expect((await layout(files, true)).limitations).toEqual([]);
    expect((await layout(files)).limitations).toEqual([
      "51 byte(s) in 2 range(s) starting at offset 25 belong to no Ren'Py archive member, index or known padding.",
    ]);
  });

  it("lists members it cannot serve as one stored range", async () => {
    const { entries } = await layout([
      { name: "two", segments: [segment(25, 5), segment(30, 5)] },
      { name: "prefix", segments: [segment(35, 5, true)] },
      { name: "outside", segments: [segment(140, 11)] },
      { name: "none", segments: [] },
      { name: "good", segments: [segment(40, 60)] },
    ]);
    expect(entries.map(({ unavailable }) => unavailable)).toEqual([
      expect.stringContaining("exactly one byte range"),
      expect.stringContaining("index holds some of its bytes"),
      expect.stringContaining("outside the archive"),
      expect.stringContaining("exactly one byte range"),
      undefined,
    ]);
    expect(entries.map(({ offset, size }) => [offset, size])).toEqual([
      [null, 10],
      [null, null],
      [null, null],
      [null, 0],
      [40, 60],
    ]);
  });

  it("lays out more files than one call can take as arguments", async () => {
    const files = Array.from({ length: 150_000 }, (_, at) => ({
      name: String(at),
      segments: [segment(25 + at * 20 + 17, 3)],
    }));
    const indexOffset = 25 + files.length * 20;
    const { entries, limitations } = await layoutRenpyArchive(
      indexOffset + 50,
      { version: "2.0", bytes: 25, indexOffset, key: null },
      { storedBytes: 50, files },
      () => Promise.resolve(true),
    );
    expect(entries).toHaveLength(files.length);
    expect(limitations).toEqual([]);
  });

  it.each(["unnamed/000001.bin", "Unnamed/other.txt", "unnamed"])(
    "keeps index names clear of the stored name %s",
    async (name) => {
      const { entries } = await layout([
        { name, segments: [segment(25, 25)] },
        { name: "../evil.py", segments: [segment(50, 25)] },
      ]);
      expect(entries.map(({ path }) => path)).toEqual([
        name,
        "unnamed-2/000001.bin",
      ]);
    },
  );

  it("treats composed and decomposed spellings as one name", async () => {
    const { entries } = await layout([
      { name: "caf\u00e9.png", segments: [segment(25, 25)] },
      { name: "cafe\u0301.png", segments: [segment(50, 25)] },
      { name: "u\u0308.png", segments: [segment(75, 25)] },
    ]);
    expect(entries.map(({ path }) => path)).toEqual([
      "caf\u00e9.png",
      "unnamed/000001.bin",
      "\u00fc.png",
    ]);
    expect(entries.map(({ metadata }) => metadata.stored_name)).toEqual([
      "caf\u00e9.png",
      "cafe\u0301.png",
      "u\u0308.png",
    ]);
  });

  it("lists conflicting and deeply nested names by index", async () => {
    const { entries } = await layout([
      { name: "a", segments: [segment(25, 25)] },
      { name: "A/b.txt", segments: [segment(50, 25)] },
      { name: `${"x/".repeat(30_000)}y`, segments: [segment(75, 25)] },
    ]);
    expect(entries.map(({ path }) => path)).toEqual([
      "a",
      "unnamed/000001.bin",
      "unnamed/000002.bin",
    ]);
    expect(entries[1]?.metadata.stored_name).toBe("A/b.txt");
  });

  it("lists unsafe and repeated names by index", async () => {
    const { entries, limitations } = await layout([
      { name: "../evil.py", segments: [segment(25, 25)] },
      { name: "A.txt", segments: [segment(50, 25)] },
      { name: "a.TXT", segments: [segment(75, 25)] },
    ]);
    expect(entries.map(({ path }) => path)).toEqual([
      "unnamed/000000.bin",
      "A.txt",
      "unnamed/000002.bin",
    ]);
    expect(entries[0]?.metadata.stored_name).toBe("../evil.py");
    expect(limitations).toEqual([
      expect.stringContaining("2 Ren'Py archive member(s)"),
    ]);
  });
});
