import { writeFile } from "node:fs/promises";
import { join } from "node:path";
import { gzipSync } from "node:zlib";
import { describe, expect, it } from "vitest";
import { createBeamService } from "../../../src/composition/erlang.js";
import { erlangBeamFixture } from "../../../src/erlang/Beam.fixture.js";
import { createTestTempDirectory } from "../../fixtures/temporaryDirectory.js";

describe("Erlang BEAM stable filesystem boundary", () => {
  it("returns typed resource failures", async () => {
    const root = await createTestTempDirectory("rea-beam-budget-");
    const path = join(root, "app.beam");
    await writeFile(path, erlangBeamFixture());
    const service = createBeamService();
    const tooSmall = await service.inspect({ path, max_file_bytes: 16 });
    if (tooSmall.ok) throw new Error("Expected resource budget failure");
    expect(tooSmall.error._tag).toBe("AnalysisResourceConstraintError");
  });

  it("applies max_file_bytes to the decompressed module", async () => {
    const root = await createTestTempDirectory("rea-beam-gzip-");
    const path = join(root, "app.beam");
    const module = erlangBeamFixture("m".repeat(200));
    const compressed = gzipSync(module);
    expect(compressed.length).toBeLessThan(module.length);
    await writeFile(path, compressed);
    const service = createBeamService();
    const read = await service.inspect({ path, max_file_bytes: module.length });
    expect(read).toMatchObject({
      ok: true,
      value: {
        locations: [
          { kind: "artifact-path", path },
          { kind: "file-offset-range", start: 0, end: compressed.length },
        ],
        normalized_result: {
          decompressed: { bytes: module.length },
          form: { location: { offset: 0, bytes: module.length } },
        },
      },
    });
    const refused = await service.inspect({
      path,
      max_file_bytes: module.length - 1,
    });
    expect(refused).toMatchObject({
      ok: false,
      error: {
        _tag: "AnalysisResourceConstraintError",
        limit: {
          parameter: "max_file_bytes",
          effective_value: module.length - 1,
        },
      },
    });
  });
});
