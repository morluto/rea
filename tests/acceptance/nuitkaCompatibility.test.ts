import { writeFile } from "node:fs/promises";
import { join } from "node:path";

import { expect } from "vitest";

import {
  denoMachO,
  buildDenoSection,
} from "../../src/artifacts/deno/DenoStandalone.fixture.js";
import { minimalElfImage } from "../fixtures/nativeHeaders.js";
import { artifactInspectionResultSchema } from "../../src/domain/artifactInspection.js";
import { artifactInventoryResultSchema } from "../../src/domain/artifactGraph.js";
import { parseEvidence } from "../../src/domain/evidence.js";
import { createTestTempDirectory } from "../fixtures/temporaryDirectory.js";
import { cliTest, type TestCli } from "../support/cli/cliFixture.js";
import { connectLocalToolsMcp } from "../fixtures/localToolsMcp.js";
import { parseMcpToolError } from "../fixtures/mcpToolError.js";

const inspect = async (cli: TestCli, path: string) => {
  const reply = await cli.run({
    arguments: ["inspect-artifact", path, "--json"],
  });
  const inspection = artifactInspectionResultSchema.parse(
    parseEvidence(reply.json).normalized_result,
  );
  const inventory = artifactInventoryResultSchema.parse(
    inspection.substeps.find((step) => step.operation === "inventory_artifact")
      ?.evidence.normalized_result,
  );
  return { reply, inventory };
};

cliTest(
  "keeps legacy deno conclusions unchanged when nuitka facts are absent",
  async ({ cli }) => {
    const root = await createTestTempDirectory("rea-nuitka-compat-deno-");
    const path = join(root, "app");
    await writeFile(path, denoMachO(buildDenoSection()));

    const { reply, inventory } = await inspect(cli, path);

    expect(reply.exitCode, reply.stdout + reply.stderr).toBe(0);
    expect(inventory.manifest.root_format).toBe("deno-standalone");
    expect(
      inventory.occurrences.some(
        (occurrence) => occurrence.artifact_format === "nuitka",
      ),
    ).toBe(false);
    expect("nuitka" in inventory).toBe(false);
  },
);

cliTest(
  "accepts the per-call nuitka limit group without changing legacy conclusions",
  async ({ cli }) => {
    const root = await createTestTempDirectory("rea-nuitka-compat-limits-");
    const path = join(root, "app");
    await writeFile(path, denoMachO(buildDenoSection()));

    const reply = await cli.run({
      arguments: [
        "inspect-artifact",
        path,
        "--artifact-limits",
        JSON.stringify({ nuitka: { payload_bytes: 1_048_576 } }),
        "--json",
      ],
    });
    expect(
      reply.exitCode,
      `nuitka limits must be an accepted per-call group: ${reply.stdout}${reply.stderr}`,
    ).toBe(0);
    const inspection = artifactInspectionResultSchema.parse(
      parseEvidence(reply.json).normalized_result,
    );
    const inventory = artifactInventoryResultSchema.parse(
      inspection.substeps.find(
        (step) => step.operation === "inventory_artifact",
      )?.evidence.normalized_result,
    );
    expect(inventory.manifest.root_format).toBe("deno-standalone");
  },
);

cliTest(
  "refuses extraction of a native target without an extractable pack through the CLI",
  async ({ cli }) => {
    const root = await createTestTempDirectory("rea-nuitka-compat-extract-");
    const path = join(root, "module.so");
    await writeFile(
      path,
      Buffer.concat([
        minimalElfImage(),
        Buffer.from("\nNuitka module metadata candidate\n"),
      ]),
    );

    const { call } = await connectLocalToolsMcp();
    const opened = await call("open_binary", { path });
    expect(opened.isError, JSON.stringify(opened.structuredContent)).not.toBe(
      true,
    );
    const extracted = await call("extract_artifact", {
      output_root: join(root, "out"),
    });
    expect(extracted.isError).toBe(true);
    const message = JSON.stringify(parseMcpToolError(extracted));
    expect(message).toContain("Artifact format has no extraction reader: elf");
    expect(message).not.toContain('"output_root"');
    await call("close_binary", {});
  },
);
