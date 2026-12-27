import { describe, expect, it } from "vitest";

import { recognizeFullBuffer as recognize } from "../../tests/fixtures/artifactFormatRecognition.js";
import { psxExeMetadataSchema } from "./formatMetadata/psxExeMetadata.js";
import { parsePsxExe, PSX_EXE_HEADER_BYTES, PSX_EXE_MAGIC } from "./psxExe.js";
import { psxExe } from "./psxExe.fixture.js";

const parse = (exe: Buffer) => parsePsxExe(exe, exe.length);

describe("PS-X EXE header", () => {
  it("reports every header field with complete coverage", () => {
    const image = parse(psxExe());
    expect(image.limitations).toEqual([]);
    expect(psxExeMetadataSchema.parse(image.metadata)).toEqual({
      kind: "psx-exe",
      file_bytes: 0x1800,
      initial_pc: 0x8001_0080,
      initial_gp: 0x8003_8000,
      text: { address: 0x8001_0000, size: 0x1000 },
      data: { address: 0x8002_0000, size: 0x100 },
      bss: { address: 0x8003_0000, size: 0x200 },
      stack: { base: 0x801f_ff00, offset: 0xf0 },
      initial_sp: 0x801f_fff0,
      region_marker: "Sony Computer Entertainment Inc. for North America area",
      region: "north-america",
      declared_file_bytes: 0x1800,
      size_agrees: true,
    });
    expect(image.entries).toEqual([
      {
        path: "header.bin",
        offset: 0,
        length: 0x800,
        metadata: { kind: "psx-exe-entry", role: "header", load_address: null },
      },
      {
        path: "text.bin",
        offset: 0x800,
        length: 0x1000,
        metadata: {
          kind: "psx-exe-entry",
          role: "text",
          load_address: 0x8001_0000,
        },
      },
    ]);
  });

  it.each(["constructor", "toString", "__proto__", "hasOwnProperty"])(
    "keeps the marker %s without naming a region",
    (marker) => {
      const image = parse(psxExe({ marker }));
      expect(image.metadata).toMatchObject({
        region_marker: marker,
        region: null,
      });
      expect(() => structuredClone(image.metadata)).not.toThrow();
    },
  );

  it("keeps an unlicensed marker without naming a region, and a zero stack base unset", () => {
    const image = parse(psxExe({ marker: "homebrew", stackBase: 0 }));
    expect(image.metadata).toMatchObject({
      region_marker: "homebrew",
      region: null,
      initial_sp: null,
    });
  });

  it("clips text.bin to a truncated file and names the offset where it ends", () => {
    const image = parse(psxExe({ textSize: 0x1000, textBytes: 0x600 }));
    expect(image.metadata.size_agrees).toBe(false);
    expect(image.entries[1]?.length).toBe(0x600);
    expect(image.limitations).toEqual([
      "The header declares 4096 text bytes ending at offset 0x1800; the file ends at offset 0xe00, 2560 bytes short, so text.bin holds 1536 bytes.",
    ]);
  });

  it("names trailing bytes and an unaligned text size", () => {
    const image = parse(psxExe({ textSize: 0x900, textBytes: 0x1000 }));
    expect(image.metadata.size_agrees).toBe(false);
    expect(image.entries[1]?.length).toBe(0x900);
    expect(image.limitations).toEqual([
      "The header declares 2304 text bytes ending at offset 0x1100; the 1792 bytes from there to the end of the file are outside the text image.",
      "The text size 0x900 is not a multiple of 2048 bytes, the sector size the BIOS loader reads.",
    ]);
  });

  it("omits text.bin when the file is only a header", () => {
    const image = parse(psxExe({ textSize: 0x800, textBytes: 0 }));
    expect(image.entries.map((entry) => entry.path)).toEqual(["header.bin"]);
    expect(image.limitations.join(" ")).toContain("no text.bin is served");
  });

  it("reports nonzero reserved header bytes as a limitation", () => {
    const exe = psxExe();
    exe[0x38] = 0x12;
    exe[0x4b] = 0x34;
    expect(parse(exe).limitations).toEqual([
      "PS-X EXE header reserved bytes at 0x38..0x4B contain 2 nonzero byte(s), the first at offset 0x38; they are not interpreted.",
    ]);
  });

  it("reports nonzero bytes after the region marker terminator", () => {
    const exe = psxExe({ marker: "homebrew" });
    exe[0x55] = 0x7f;
    exe[0x7ff] = 0x01;
    const image = parse(exe);
    expect(image.metadata.region_marker).toBe("homebrew");
    expect(image.limitations).toEqual([
      "PS-X EXE header region marker has 2 nonzero byte(s) after its terminator, the first at offset 0x55; they are not interpreted.",
    ]);
  });

  it("keeps a marker that fills its field without a terminator", () => {
    const marker = "A".repeat(PSX_EXE_HEADER_BYTES - 0x4c);
    const image = parse(psxExe({ marker }));
    expect(image.metadata.region_marker).toBe(marker);
    expect(image.limitations).toEqual([]);
  });

  it("refuses a non-integer file size", () => {
    for (const fileSize of [Number.NaN, -1, 1.5])
      expect(() => parsePsxExe(psxExe(), fileSize)).toThrow(
        expect.objectContaining({
          failure: expect.objectContaining({ kind: "malformed" }),
        }),
      );
  });

  it("refuses a header cut short with the offset where the file ends", () => {
    const exe = psxExe().subarray(0, 0x100);
    expect(() => parse(exe)).toThrow(
      expect.objectContaining({
        failure: expect.objectContaining({
          kind: "truncated",
          format: "psx-exe",
          offset: 0x100,
        }),
      }),
    );
    expect(recognize(exe)).toMatchObject({
      state: "recognized",
      format: "psx-exe",
    });
  });

  it("recognizes a magic-only header so the reader reports the missing bytes", () => {
    const exe = psxExe().subarray(0, PSX_EXE_MAGIC.length);
    expect(recognize(exe)).toMatchObject({
      state: "recognized",
      format: "psx-exe",
    });
    expect(() => parse(exe)).toThrow(
      expect.objectContaining({
        failure: expect.objectContaining({
          kind: "truncated",
          format: "psx-exe",
          offset: PSX_EXE_MAGIC.length,
          extent: {
            availableBytes: PSX_EXE_MAGIC.length,
            requiredBytes: 0x800,
          },
        }),
      }),
    );
  });

  it("recognizes the magic and nothing without it", () => {
    expect(recognize(psxExe())).toMatchObject({
      state: "recognized",
      format: "psx-exe",
    });
    const other = psxExe();
    other.write("PS-X EXF", 0, "latin1");
    expect(recognize(other)).toBeUndefined();
  });
});
