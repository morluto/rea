import { describe, expect, it } from "vitest";

import { readArtifactEntries } from "../../tests/fixtures/artifactEntries.js";
import { scanCanonicalArtifactInventory } from "../../tests/fixtures/artifactInventory.js";
import { createTestTempFile } from "../../tests/fixtures/temporaryDirectory.js";
import { parseBinaryTarget } from "../application/BinaryTargetResolver.js";
import {
  regfHiveFixture,
  type RegfFixtureOptions,
} from "../domain/windows/regfHive.fixture.js";
import { RegfHiveArtifactReader } from "./RegfHiveArtifactReader.js";

const write = (bytes: Buffer, name = "SOFTWARE"): Promise<string> =>
  createTestTempFile("rea-regf-", name, bytes);

const read = async (bytes: Buffer, expandedBytes?: number) =>
  readArtifactEntries(
    new RegfHiveArtifactReader(await write(bytes), undefined, expandedBytes),
  );

const fixture = (options?: RegfFixtureOptions) => regfHiveFixture(options);

describe("registry hive reader", () => {
  it("lists each hive bin as the bytes it stores", async () => {
    const bytes = fixture({
      bins: [{}, { size: 8192, cells: [{ size: 8160 }] }],
    });
    const result = await read(bytes);
    expect(result.coverage).toEqual([{ status: "complete", limitations: [] }]);
    expect(result.metadata).toMatchObject({
      kind: "regf-hive",
      bin_count: 2,
      cell_count: 3,
      traversal: "walked",
      diagnostics: [],
    });
    expect(result.entries.map((entry) => entry.path)).toEqual([
      "bins/000000.hbin",
      "bins/000001.hbin",
    ]);
    expect(result.entries[1]?.formatMetadata).toMatchObject({
      kind: "regf-hive-bin",
      index: 1,
      file_offset: 8192,
      size: 8192,
      bin_offset: 4096,
    });
    expect(
      result.contents.get("bins/000001.hbin")?.equals(bytes.subarray(8192)),
    ).toBe(true);
  });

  it("reports the hive when its bins exceed the expansion allowance", async () => {
    const result = await read(
      fixture({ bins: [{ size: 1 << 20, cells: [{ size: 1048544 }] }] }),
      8192,
    );
    expect(result.metadata).toMatchObject({ kind: "regf-hive" });
    expect(result.entries).toEqual([]);
    expect(result.coverage[0]?.status).toBe("unknown");
    expect(result.coverage[0]?.limitations.join(" ")).toContain(
      "expanded_bytes",
    );
  });

  it("keeps a dirty hive's bins and reports the state as a diagnostic", async () => {
    const result = await read(fixture({ primary: 5, secondary: 4 }));
    expect(result.coverage[0]?.status).toBe("complete");
    expect(result.metadata).toMatchObject({
      sequences_match: false,
      diagnostics: [{ kind: "dirty", offset: 4 }],
    });
    expect(result.entries).toHaveLength(1);
  });

  it("keeps a hive with a checksum mismatch and reports it as a diagnostic", async () => {
    const result = await read(fixture({ checksum: 3 }));
    expect(result.metadata).toMatchObject({
      checksum: { stored: 3, matches: false },
      diagnostics: [{ kind: "checksum_mismatch", offset: 508 }],
    });
    expect(result.entries).toHaveLength(1);
  });

  it("reports a truncated hive as incomplete coverage and lists the whole bins", async () => {
    const full = fixture({ bins: [{}, {}, {}] });
    const result = await read(full.subarray(0, 4096 * 3 + 200));
    expect(result.coverage[0]?.status).toBe("unknown");
    expect(result.coverage[0]?.limitations.join(" ")).toContain("12288");
    expect(result.entries).toHaveLength(2);
  });

  it("stops at an untrustworthy bin boundary and says where", async () => {
    const result = await read(
      fixture({ bins: [{}, { signature: "xxxx" }, {}] }),
    );
    expect(result.coverage[0]?.status).toBe("unknown");
    expect(result.metadata).toMatchObject({
      traversal: "stopped",
      bin_count: 1,
      diagnostics: [{ kind: "bad_bin_signature", offset: 8192 }],
    });
  });

  it("shares one read allowance across every hive bin", async () => {
    const bytes = fixture({ bins: Array.from({ length: 8 }, () => ({})) });
    const limited = await read(bytes, 4096);
    expect(limited.coverage[0]?.status).toBe("unknown");
    expect(limited.metadata).toMatchObject({ traversal: "budget_exhausted" });
    const enough = await read(bytes, bytes.length);
    expect(enough.coverage[0]?.status).toBe("complete");
    expect(enough.entries).toHaveLength(8);
  });

  it("explains in coverage why bins past the count limit are not listed", async () => {
    const path = await write(fixture({ bins: [{}, {}] }));
    const limited = await readArtifactEntries(
      new RegfHiveArtifactReader(path, undefined, undefined, { bin_count: 1 }),
    );
    expect(limited.entries).toHaveLength(1);
    expect(limited.coverage[0]?.status).toBe("unknown");
    expect(limited.coverage[0]?.limitations.join(" ")).toContain(
      "artifact_limits.regf_hive.bin_count (1)",
    );
  });

  it("refuses a file shorter than its base block", async () => {
    await expect(read(fixture().subarray(0, 100))).rejects.toMatchObject({
      reason: "truncated",
    });
  });

  it("resolves a hive whatever its file name", async () => {
    const bytes = fixture();
    for (const name of ["SOFTWARE", "NTUSER.DAT", "hive.bin"])
      await expect(
        parseBinaryTarget(await write(bytes, name)),
      ).resolves.toMatchObject({ value: { format: "regf-hive" } });
  });
});

it("keeps the framing facts in the registered inventory", async () => {
  const path = await write(fixture({ bins: [{}, { binOffset: 9 }] }));
  const snapshot = await scanCanonicalArtifactInventory(path);
  expect(snapshot.coverage.status).toBe("unknown");
  expect(
    snapshot.occurrences.find((row) => row.logical_path === "."),
  ).toMatchObject({
    format_metadata: {
      kind: "regf-hive",
      bin_count: 1,
      diagnostics: [{ kind: "bin_offset_mismatch", offset: 8192 }],
    },
  });
});
