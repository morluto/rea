import { readFile, rm, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { expect, it } from "vitest";

import { artifactExtractionResultSchema } from "../../../src/domain/artifactGraph.js";
import { artifactInspectionResultSchema } from "../../../src/domain/artifactInspection.js";
import {
  buildNso,
  defaultText,
  MODULE_ID,
} from "../../../src/domain/switchExecutable.fixture.js";
import { connectLocalToolsMcp } from "../../fixtures/localToolsMcp.js";
import { createTestTempDirectory } from "../../fixtures/temporaryDirectory.js";
import { callOk, evidenceResult } from "../../support/mcp/toolResult.js";

it("retains NSO segments while qualifying an unexplained tail through compiled MCP", async () => {
  const root = await createTestTempDirectory("rea-nso-mcp-");
  const path = join(root, "main.bin");
  const image = buildNso();
  const { call } = await connectLocalToolsMcp({
    REA_MCP_TOOL_FAMILIES: "session,artifact",
    REA_MCP_INPUT_SCHEMA_PROFILE: "compact",
  });
  const tail = Buffer.from("tail");
  await writeFile(path, Buffer.concat([image, tail]));
  await callOk(call, "open_binary", { path });
  let outputRoot: string | undefined;
  try {
    const inspection = evidenceResult(
      await call("inspect_artifact", {}),
      artifactInspectionResultSchema,
    );
    const inventory = inspection.substeps[0]!.evidence.normalized_result;
    expect(inventory.coverage.status).toBe("unknown");
    expect(inventory.occurrences[0]?.format_metadata).toMatchObject({
      kind: "switch-executable",
      module_id: MODULE_ID.toString("hex"),
    });
    expect(inventory.limitations.join(" ")).toContain(
      `${String(tail.length)} byte(s) starting at offset ${String(image.length)}`,
    );
    const extraction = evidenceResult(
      await call("extract_artifact", {}),
      artifactExtractionResultSchema,
    );
    outputRoot = extraction.output_root;
    expect(extraction.coverage.status).toBe("unknown");
    expect(extraction.artifacts).toHaveLength(3);
    expect(
      (await readFile(join(outputRoot, "text.bin"))).equals(defaultText()),
    ).toBe(true);
    expect((await readFile(join(outputRoot, "rodata.bin"))).toString()).toBe(
      "read-only data segment",
    );
    expect((await readFile(join(outputRoot, "data.bin"))).toString()).toBe(
      "writable data",
    );
  } finally {
    await callOk(call, "close_binary");
    if (outputRoot !== undefined)
      await rm(outputRoot, { recursive: true, force: true });
  }
});
