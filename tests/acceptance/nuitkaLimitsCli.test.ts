import { writeFile } from "node:fs/promises";
import { join } from "node:path";

import { expect } from "vitest";

import {
  denoMachO,
  buildDenoSection,
} from "../../src/artifacts/deno/DenoStandalone.fixture.js";
import { DEFAULT_NUITKA_READER_LIMITS } from "../../src/domain/artifactReaderLimits.js";
import { artifactInspectionResultSchema } from "../../src/domain/artifactInspection.js";
import { artifactInventoryResultSchema } from "../../src/domain/artifactGraph.js";
import { parseEvidence } from "../../src/domain/evidence.js";
import { createTestTempDirectory } from "../fixtures/temporaryDirectory.js";
import { cliTest, type TestCli } from "../support/cli/cliFixture.js";

const inspect = async (
  cli: TestCli,
  path: string,
  artifactLimits?: unknown,
) => {
  const arguments_ = ["inspect-artifact", path, "--json"];
  if (artifactLimits !== undefined)
    arguments_.push("--artifact-limits", JSON.stringify(artifactLimits));
  const reply = await cli.run({ arguments: arguments_ });
  const inspection = artifactInspectionResultSchema.parse(
    parseEvidence(reply.json).normalized_result,
  );
  const source = inspection.substeps.find(
    (step) => step.operation === "inventory_artifact",
  )?.evidence;
  if (source === undefined) throw new Error("Missing inventory Evidence");
  const inventory = artifactInventoryResultSchema.parse(
    source.normalized_result,
  );
  return { reply, inspection, inventory, source };
};

cliTest(
  "accepts the nuitka limit group and reports its resolved defaults",
  async ({ cli }) => {
    const root = await createTestTempDirectory("rea-nuitka-limits-");
    const path = join(root, "app");
    await writeFile(path, denoMachO(buildDenoSection()));

    const raised = { nuitka: { member_count: 1, module_count: 2 } };
    const { reply, source, inventory } = await inspect(cli, path, raised);

    expect(reply.exitCode, reply.stdout + reply.stderr).toBe(0);
    expect(inventory.manifest.root_format).toBe("deno-standalone");
    expect(source.parameters).toMatchObject({
      integrity_policy: "fail",
      artifact_limits: raised,
    });
    expect(inventory.effective_limits?.nuitka).toEqual({
      ...DEFAULT_NUITKA_READER_LIMITS,
      ...raised.nuitka,
    });
  },
);

cliTest(
  "falls back to the global expanded_bytes when the nuitka field is omitted",
  async ({ cli }) => {
    const root = await createTestTempDirectory("rea-nuitka-limits-fallback-");
    const path = join(root, "app");
    await writeFile(path, denoMachO(buildDenoSection()));

    const { inventory } = await inspect(cli, path, { expanded_bytes: 4096 });
    expect(inventory.effective_limits?.expanded_bytes).toBe(4096);
    expect(inventory.effective_limits?.nuitka?.expanded_bytes).toBe(4096);
  },
);

cliTest("rejects unknown or illegal nuitka limit values", async ({ cli }) => {
  const root = await createTestTempDirectory("rea-nuitka-limits-invalid-");
  const path = join(root, "app");
  await writeFile(path, denoMachO(buildDenoSection()));

  for (const artifactLimits of [
    { nuitka: { payload_bytes: 1, unknown: 1 } },
    { nuitka: { member_count: 0 } },
    { nuitka: { constant_value_bytes: 1.5 } },
  ]) {
    const reply = await cli.run({
      arguments: [
        "inspect-artifact",
        path,
        "--artifact-limits",
        JSON.stringify(artifactLimits),
        "--json",
      ],
    });
    expect(reply.exitCode).toBe(1);
    expect(reply.json).toMatchObject({ code: "VALIDATION_ERROR" });
  }
});
