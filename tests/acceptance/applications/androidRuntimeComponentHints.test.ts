import { createHash } from "node:crypto";
import { writeFile } from "node:fs/promises";
import { join } from "node:path";

import { Uint8ArrayReader, Uint8ArrayWriter, ZipWriter } from "@zip.js/zip.js";
import { expect } from "vitest";

import { parseEvidence } from "../../../src/domain/evidence.js";
import { javaClassFile } from "../../fixtures/javaClassFile.js";
import { createTestTempDirectory } from "../../fixtures/temporaryDirectory.js";
import { cliTest } from "../../support/cli/cliFixture.js";
import { callOk } from "../../support/mcp/toolResult.js";

cliTest(
  "projects misnamed Android bytecode through CLI and MCP",
  async ({ cli }) => {
    const root = await createTestTempDirectory("rea-android-runtime-hints-");
    const bytes = javaClassFile();
    const sha256 = createHash("sha256").update(bytes).digest("hex");
    const paths = ["assets/extra.bin", "assets/misnamed.dex"];
    const path = join(root, "renamed.apk");
    const writer = new ZipWriter(new Uint8ArrayWriter());
    for (const name of paths)
      await writer.add(name, new Uint8ArrayReader(bytes));
    await writeFile(path, await writer.close());
    const inspected = await cli.run({
      arguments: ["inspect-artifact", path, "--json"],
    });
    expect(inspected.exitCode, inspected.stderr).toBe(0);
    const input = { inventory_evidence: [parseEvidence(inspected.json)] };
    const projected = await cli.run({
      arguments: [
        "project-android-application-graph",
        JSON.stringify(input),
        "--json",
      ],
    });
    expect(projected.exitCode, projected.stderr).toBe(0);
    const evidence = parseEvidence(projected.json);
    expect(evidence.normalized_result).toMatchObject({
      components: {
        dex: [],
        jvm_classes: paths.map((path) => ({
          path,
          format: "jvm-class",
          sha256,
        })),
      },
      runtime_families: ["java-kotlin"],
    });
    const call = await cli.sharedMcpCall!();
    const reply = await callOk(
      call,
      "project_android_application_graph",
      input,
    );
    expect(parseEvidence(reply.structuredContent)).toEqual(evidence);
  },
);
