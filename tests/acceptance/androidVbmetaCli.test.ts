import { readFile, writeFile } from "node:fs/promises";
import { join } from "node:path";

import { expect } from "vitest";

import { parseEvidence } from "../../src/domain/evidence.js";
import { artifactExtractionResultSchema } from "../../src/domain/artifactGraph.js";
import {
  SAMPLE_PUBLIC_KEY_METADATA,
  androidVbmetaRefusals,
  sampleAndroidVbmeta,
} from "../../src/domain/firmware/androidVbmeta.fixture.js";
import { createTestTempDirectory } from "../fixtures/temporaryDirectory.js";
import { cliTest } from "../support/cli/cliFixture.js";

cliTest(
  "keeps the caller path and selected vbmeta output root through the compiled CLI",
  async ({ cli }) => {
    const root = await createTestTempDirectory("rea-android-vbmeta-cli-");
    const source = join(root, "vbmeta.img");
    const callerPath = `${root}/./vbmeta.img`;
    const bytes = sampleAndroidVbmeta();
    await writeFile(source, bytes);
    const inspected = await cli.run({
      arguments: ["inspect-artifact", callerPath, "--json"],
    });
    expect(inspected.exitCode, inspected.stdout + inspected.stderr).toBe(0);
    const evidence = parseEvidence(inspected.json);
    expect(evidence.caller_input_path).toBe(callerPath);
    const outputRoot = join(root, "extracted");
    const extracted = await cli.run({
      arguments: [
        "extract-artifact",
        callerPath,
        "--output-root",
        outputRoot,
        "--json",
      ],
    });
    expect(extracted.exitCode, extracted.stdout + extracted.stderr).toBe(0);
    const result = artifactExtractionResultSchema.parse(
      parseEvidence(extracted.json).normalized_result,
    );
    expect(result.output_root).toBe(outputRoot);
    expect(
      (await readFile(join(outputRoot, "public_key_metadata"))).equals(
        SAMPLE_PUBLIC_KEY_METADATA,
      ),
    ).toBe(true);
  },
);

for (const fixture of androidVbmetaRefusals()) {
  cliTest(
    `keeps the Android vbmeta refusal for ${fixture.name} through the compiled CLI`,
    async ({ cli }) => {
      const root = await createTestTempDirectory(
        "rea-android-vbmeta-cli-refusals-",
      );
      const path = join(root, `${fixture.name}.img`);
      await writeFile(path, fixture.bytes);
      const result = await cli.run({
        arguments: ["inspect-artifact", path, "--json"],
      });
      expect(result.exitCode, result.stdout + result.stderr).toBe(1);
      expect(result.json, fixture.name).toMatchObject({
        code: fixture.code,
        category: fixture.category,
        details: {
          operation: "inspect_artifact",
          ...(fixture.kind === "limit"
            ? { reason: "limit" }
            : { failure_kind: fixture.kind, format: "android-vbmeta" }),
        },
      });
      expect((await readFile(path)).equals(fixture.bytes)).toBe(true);
    },
  );
}
