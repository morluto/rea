import { symlink, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { createPeResourcesService } from "../../../src/composition/binaryDiagnostics/peResources.js";
import { projectAnalysisError } from "../../../src/domain/analysisErrorProjection.js";
import { closedAfterTest } from "../../support/closedAfterTest.js";
import { peResourceFixture } from "../../../src/domain/pe/peResources.fixture.js";
import { createTestTempDirectory } from "../../fixtures/temporaryDirectory.js";

describe("PE resource stable filesystem boundary", () => {
  it.skipIf(process.platform === "win32")(
    "reports a native symlink-loop failure as invalid selected-path input",
    async () => {
      const root = await createTestTempDirectory("rea-pe-resource-path-loop-");
      const loop = join(root, "loop");
      await symlink(loop, loop, "dir");
      const path = join(loop, "image.exe");
      const result = await createPeResourcesService().inspect({ path });
      if (result.ok) throw new Error("Expected symlink-loop failure");
      expect(result.error).toMatchObject({
        _tag: "AnalysisInputError",
        operation: "inspect_pe_resources",
        issues: [
          {
            path: ["path"],
            reason: "invalid_value",
            message: expect.stringContaining("ELOOP"),
          },
        ],
        cause: { code: "ELOOP" },
      });
    },
  );

  it("returns typed resource failures", async () => {
    const root = await createTestTempDirectory("rea-pe-resource-budget-");
    const path = join(root, "image.exe");
    await writeFile(path, peResourceFixture().bytes);
    const service = createPeResourcesService();
    for (const input of [
      { path, max_file_bytes: 64 },
      { path, max_entries: 1 },
    ]) {
      const result = await service.inspect(input);
      if (result.ok) throw new Error("Expected resource budget failure");
      expect(result.error._tag).toBe("AnalysisResourceConstraintError");
    }
  });

  it("charges parent entries when reporting the next PE resource directory budget", async () => {
    const root = await createTestTempDirectory("rea-pe-resource-retry-");
    const path = join(root, "one.exe");
    const fixture = peResourceFixture(false, [
      { type: 10, name: 1, language: 1033, payload: Buffer.from("x") },
    ]);
    await writeFile(path, fixture.bytes);
    const service = closedAfterTest(createPeResourcesService());
    const early = await service.inspect({ path, max_entries: 1 });
    if (early.ok) throw new Error("Expected an unfinished directory");
    const details = projectAnalysisError(early.error).details;
    expect(details).toMatchObject({
      reported_limits: { lower_bound: 2 },
      limit: { parameter: "max_entries" },
    });
    expect(details).not.toHaveProperty("limit.required_value");
    const result = await service.inspect({ path, max_entries: 2 });
    if (result.ok) throw new Error("Expected entry budget failure");
    expect(projectAnalysisError(result.error).details).toMatchObject({
      reported_limits: { boundary: "max_entries", maximum: 2, required: 3 },
      limit: {
        parameter: "max_entries",
        effective_value: 2,
        required_value: 3,
      },
      refusal: { kind: "adjustable_budget", required_value: 3 },
    });
    const admitted = await service.inspect({ path, max_entries: 3 });
    expect(admitted.ok).toBe(true);
  });

  it("keeps language counts provisional across sibling names and types", async () => {
    const root = await createTestTempDirectory("rea-pe-resource-siblings-");
    const path = join(root, "siblings.exe");
    const { bytes } = peResourceFixture(false, [
      { type: 10, name: 1, language: 1033, payload: Buffer.from("a") },
      { type: 10, name: 2, language: 1033, payload: Buffer.from("b") },
      { type: 11, name: 1, language: 1033, payload: Buffer.from("c") },
    ]);
    await writeFile(path, bytes);
    const service = closedAfterTest(createPeResourcesService());
    for (const [budget, minimum] of [
      [4, 5],
      [5, 6],
    ] as const) {
      const early = await service.inspect({ path, max_entries: budget });
      if (early.ok) throw new Error("Expected a remaining sibling");
      const details = projectAnalysisError(early.error).details;
      expect(details).toMatchObject({
        reported_limits: { lower_bound: minimum },
        limit: { parameter: "max_entries" },
      });
      expect(details).not.toHaveProperty("limit.required_value");
    }
    const final = await service.inspect({ path, max_entries: 7 });
    if (final.ok)
      throw new Error(
        "Expected the final language directory to exceed the budget",
      );
    expect(projectAnalysisError(final.error).details).toMatchObject({
      reported_limits: { required: 8 },
      limit: { parameter: "max_entries", required_value: 8 },
    });
    expect((await service.inspect({ path, max_entries: 8 })).ok).toBe(true);
  });

  it("reports a fixed entry ceiling for a framed directory beyond max_entries", async () => {
    const root = await createTestTempDirectory("rea-pe-resource-ceiling-");
    const path = join(root, "large.exe");
    const { bytes, directoryOffsets } = peResourceFixture(
      true,
      [{ type: 10, name: 1, language: 1033, payload: Buffer.alloc(65537 * 8) }],
      1024 * 1024,
    );
    const directory = directoryOffsets[0]!;
    bytes.writeUInt16LE(2, directory + 12);
    bytes.writeUInt16LE(65535, directory + 14);
    await writeFile(path, bytes);
    const service = closedAfterTest(createPeResourcesService());
    const result = await service.inspect({ path, max_entries: 16 });
    if (result.ok) throw new Error("Expected entry ceiling failure");
    const projected = projectAnalysisError(result.error);
    expect(projected.details).not.toHaveProperty("limit");
    expect(projected.details).toMatchObject({
      reported_limits: {
        boundary: "max_entries",
        maximum: 16,
        lower_bound: 65537,
      },
      refusal: { kind: "fixed_ceiling", limit: 65536, unit: "count" },
    });
  });

  it("admits the largest measured stock Windows resource table by default", async () => {
    const resources = [
      ...Array.from({ length: 1620 }, (_unused, index) => ({
        type: 10,
        name: index + 1,
        language: 1033,
        payload: Buffer.from([index % 256]),
      })),
      ...Array.from({ length: 1617 }, (_unused, index) => ({
        type: 3,
        name: index + 1,
        language: 1033,
        payload: Buffer.from([index % 256]),
      })),
    ];
    const root = await createTestTempDirectory("rea-pe-resource-stock-scale-");
    const path = join(root, "image.exe");
    await writeFile(path, peResourceFixture(false, resources, 262144).bytes);
    const result = await createPeResourcesService().inspect({ path });
    if (!result.ok)
      throw new Error(
        `Expected the default budgets to admit the image: ${result.error.message}`,
      );
    expect(result.value.normalized_result).toMatchObject({
      coverage: {
        status: "complete",
        examined_entries: 6476,
        resources: 3237,
      },
    });
  });
});
