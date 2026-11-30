import { buffer } from "node:stream/consumers";

import { describe, expect, it } from "vitest";

import { createTestTempFile } from "../../tests/fixtures/temporaryDirectory.js";
import { parseBinaryTarget } from "../application/BinaryTargetResolver.js";
import {
  PSP_PBP_MAX_PARAM_SFO_BYTES,
  PSP_PBP_MAX_PARAM_SFO_DECODED_BYTES,
  PSP_PBP_MAX_PARAM_SFO_ENTRIES,
} from "../domain/pspPbp.js";
import {
  buildParamSfoFixture,
  buildPspPbpFixture,
  defaultParamSfoFixture,
  encryptedPrxStubFixture,
  minimalPspElfFixture,
  repeatedRangeParamSfoFixture,
} from "../domain/pspPbp.fixture.js";
import type {
  ArtifactEntry,
  ArtifactReaderTraversal,
} from "../resources/index.js";
import { PspPbpArtifactReader } from "./PspPbpArtifactReader.js";

const read = async (bytes: Buffer, expandedBytes?: number) => {
  const reader = new PspPbpArtifactReader(
    await createTestTempFile("rea-psp-pbp-boundary-", "EBOOT.PBP", bytes),
    undefined,
    expandedBytes,
  );
  const coverage: ArtifactReaderTraversal[] = [];
  const entries: ArtifactEntry[] = [];
  try {
    for await (const entry of reader.entries(undefined, {
      onCoverage: (value) => coverage.push(value),
    }))
      entries.push(entry);
    const contents = new Map<string, Buffer>();
    for (const entry of entries) {
      if (!entry.encrypted)
        contents.set(entry.path, await buffer(await reader.open(entry)));
    }
    return {
      entries,
      contents,
      coverage: coverage[0],
      metadata: reader.formatMetadata(),
    };
  } finally {
    await reader.close();
  }
};

describe("Sony PSP PBP boundaries", () => {
  it("refuses a truncated PBP header both in reader and binary target resolution", async () => {
    const truncated = buildPspPbpFixture().subarray(0, 20);
    await expect(read(truncated)).rejects.toMatchObject({
      reason: "truncated",
      parseFailure: { kind: "truncated", format: "psp-pbp", field: "header" },
    });
    expect(
      await parseBinaryTarget(
        await createTestTempFile("rea-psp-pbp-short-", "short.pbp", truncated),
      ),
    ).toMatchObject({
      ok: false,
      error: { constraint: "file_format_rejected" },
    });
  });

  it("refuses non-monotonic section offsets and offsets inside the 40-byte header as malformed", async () => {
    const beforeHeader = buildPspPbpFixture();
    beforeHeader.writeUInt32LE(16, 8);
    await expect(read(beforeHeader)).rejects.toMatchObject({
      reason: "malformed",
      parseFailure: {
        kind: "malformed",
        format: "psp-pbp",
        field: "offsets[0]",
      },
    });

    const nonMonotonic = buildPspPbpFixture();
    const first = nonMonotonic.readUInt32LE(8);
    nonMonotonic.writeUInt32LE(first + 32, 8);
    nonMonotonic.writeUInt32LE(first + 16, 12);
    await expect(read(nonMonotonic)).rejects.toMatchObject({
      reason: "malformed",
      parseFailure: {
        kind: "malformed",
        format: "psp-pbp",
        field: "offsets[1]",
      },
    });
  });

  it("refuses an oversized PARAM.SFO section above the 256 KiB fixed byte allowance", async () => {
    const hugeSfo = Buffer.alloc(PSP_PBP_MAX_PARAM_SFO_BYTES + 1);
    hugeSfo.set([0x00, 0x50, 0x53, 0x46], 0);
    const pbp = buildPspPbpFixture({ sections: { "PARAM.SFO": hugeSfo } });
    await expect(read(pbp)).rejects.toMatchObject({
      reason: "limit",
      boundary: "memory",
      fixedAllowance: {
        name: "The PSP PBP PARAM.SFO byte allowance",
        kind: "parser",
        limit: PSP_PBP_MAX_PARAM_SFO_BYTES,
        unit: "bytes",
      },
    });
  });

  it("refuses a PARAM.SFO table above the 256-entry fixed allowance", async () => {
    const entries = Array.from(
      { length: PSP_PBP_MAX_PARAM_SFO_ENTRIES + 1 },
      (_, index) => ({
        key: `K${String(index).padStart(3, "0")}`,
        format: "uint32" as const,
        value: index,
      }),
    );
    const pbp = buildPspPbpFixture({
      sections: { "PARAM.SFO": buildParamSfoFixture(entries) },
    });
    await expect(read(pbp)).rejects.toMatchObject({
      reason: "limit",
      boundary: "capacity",
      fixedAllowance: {
        name: "The PSP PBP PARAM.SFO entry allowance",
        kind: "parser",
        limit: PSP_PBP_MAX_PARAM_SFO_ENTRIES,
        unit: "entries",
      },
    });
  });

  it("refuses repeated PARAM.SFO data ranges above the 512 KiB decoded byte allowance", async () => {
    const pbp = buildPspPbpFixture({
      sections: {
        "PARAM.SFO": repeatedRangeParamSfoFixture(
          PSP_PBP_MAX_PARAM_SFO_ENTRIES,
          4096,
        ),
      },
    });
    await expect(read(pbp)).rejects.toMatchObject({
      reason: "limit",
      boundary: "memory",
      fixedAllowance: {
        name: "The PSP PBP PARAM.SFO decoded byte allowance",
        kind: "parser",
        limit: PSP_PBP_MAX_PARAM_SFO_DECODED_BYTES,
        unit: "bytes",
      },
    });
  });

  it("enforces artifact_limits.expanded_bytes over listed sections", async () => {
    const pbp = buildPspPbpFixture();
    await expect(read(pbp, 16)).rejects.toMatchObject({
      reason: "limit",
      boundary: "memory",
      readerLimit: {
        parameter: "artifact_limits.expanded_bytes",
        effective_value: 16,
      },
    });
  });

  it("leaves encrypted DATA.PSP bytes out of artifact_limits.expanded_bytes", async () => {
    const sfo = defaultParamSfoFixture();
    const prx = encryptedPrxStubFixture(4096);
    const pbp = buildPspPbpFixture({
      sections: { "PARAM.SFO": sfo, "DATA.PSP": prx },
    });
    expect(sfo.length).toBeLessThan(1024);
    const result = await read(pbp, 1024);
    expect(result.entries.map((entry) => [entry.path, entry.encrypted])).toEqual(
      [
        ["PARAM.SFO", false],
        ["DATA.PSP", true],
      ],
    );
    expect(result.contents.get("PARAM.SFO")?.equals(sfo)).toBe(true);
    await expect(read(pbp, sfo.length - 1)).rejects.toMatchObject({
      reason: "limit",
      readerLimit: {
        parameter: "artifact_limits.expanded_bytes",
        effective_value: sfo.length - 1,
      },
    });
  });

  it("reports header gaps and malformed PARAM.SFO as unknown coverage while serving valid sections", async () => {
    const elf = minimalPspElfFixture();
    const pbp = buildPspPbpFixture({
      headerGapBytes: 16,
      sections: {
        "PARAM.SFO": Buffer.from("NOT-A-PSF-HEADER-20B"),
        "DATA.PSP": elf,
      },
    });
    const result = await read(pbp);
    expect(result.metadata?.header_gap_bytes).toBe(16);
    expect(result.metadata?.param_sfo).toBeNull();
    expect(result.metadata?.data_psp_kind).toBe("elf");
    expect(result.coverage).toMatchObject({
      status: "unknown",
      limitations: [
        expect.stringContaining("16 unattributed gap bytes"),
        expect.stringContaining("PSF magic"),
      ],
    });
    expect(result.contents.get("DATA.PSP")?.equals(elf)).toBe(true);
  });

  it("handles truncated sections past EOF without discarding earlier complete sections", async () => {
    const sfo = defaultParamSfoFixture();
    const pbp = buildPspPbpFixture({
      sections: {
        "PARAM.SFO": sfo,
        "DATA.PSP": minimalPspElfFixture(),
      },
    });
    const result = await read(pbp.subarray(0, pbp.length - 8));
    expect(result.entries.map((entry) => entry.path)).toEqual(["PARAM.SFO"]);
    expect(result.contents.get("PARAM.SFO")?.equals(sfo)).toBe(true);
    expect(result.coverage?.status).toBe("unknown");
    expect(result.coverage?.limitations.join("\n")).toContain("DATA.PSP");
  });
});
