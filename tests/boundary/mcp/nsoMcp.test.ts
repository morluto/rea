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

it("retains NSO segments while qualifying unexplained tails through compiled MCP", async () => {
  const root = await createTestTempDirectory("rea-nso-mcp-");
  const path = join(root, "main.bin");
  const image = buildNso();
  const { call } = await connectLocalToolsMcp({
    REA_MCP_TOOL_FAMILIES: "session,artifact",
    REA_MCP_INPUT_SCHEMA_PROFILE: "compact",
  });
  for (const [tail, status] of [
    [Buffer.alloc(0), "complete"],
    [Buffer.from("tail"), "unknown"],
    [Buffer.alloc(16), "unknown"],
  ] as const) {
    await writeFile(path, Buffer.concat([image, tail]));
    await callOk(call, "open_binary", { path });
    let outputRoot: string | undefined;
    try {
      const inspection = evidenceResult(
        await call("inspect_artifact", {}),
        artifactInspectionResultSchema,
      );
      const inventory = inspection.substeps[0]!.evidence.normalized_result;
      expect(inventory.coverage.status).toBe(status);
      expect(inventory.occurrences[0]?.format_metadata).toMatchObject({
        kind: "switch-executable",
        module_id: MODULE_ID.toString("hex"),
      });
      if (tail.length > 0)
        expect(inventory.limitations.join(" ")).toContain(
          `${String(tail.length)} byte(s) starting at offset ${String(image.length)}`,
        );
      const extraction = evidenceResult(
        await call("extract_artifact", {}),
        artifactExtractionResultSchema,
      );
      outputRoot = extraction.output_root;
      expect(extraction.coverage.status).toBe(status);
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
  }
});

it("gives one retry size for successive NSO segment refusals", async () => {
  const root = await createTestTempDirectory("rea-nso-budget-");
  const path = join(root, "main.nso");
  await writeFile(
    path,
    buildNso({
      segments: [defaultText(), Buffer.alloc(64, 2), Buffer.alloc(8, 3)],
      compress: [true, true, true],
    }),
  );
  const { call } = await connectLocalToolsMcp({
    REA_MCP_TOOL_FAMILIES: "session,artifact",
    REA_MCP_INPUT_SCHEMA_PROFILE: "compact",
  });
  await callOk(call, "open_binary", { path });
  try {
    const inspect = async (expanded_bytes: number) => {
      const result = evidenceResult(
        await call("inspect_artifact", { artifact_limits: { expanded_bytes } }),
        artifactInspectionResultSchema,
      );
      return result.substeps[0]!.evidence.normalized_result;
    };
    for (const limit of [17, 130, 212]) {
      const inventory = await inspect(limit);
      expect(inventory.coverage.status).toBe("unknown");
      expect(inventory.limitations.join(" ")).toContain("213 bytes");
    }
    const complete = await inspect(213);
    expect(complete.coverage.status).toBe("complete");
    expect(
      complete.occurrences.map((entry) => entry.hash_status),
    ).not.toContain("unavailable");
  } finally {
    await callOk(call, "close_binary");
  }
});
