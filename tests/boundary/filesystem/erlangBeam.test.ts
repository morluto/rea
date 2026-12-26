import { writeFile } from "node:fs/promises";
import { join } from "node:path";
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
});
