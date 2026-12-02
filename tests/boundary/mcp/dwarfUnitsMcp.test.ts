import { writeFile } from "node:fs/promises";
import { join } from "node:path";
import { expect } from "vitest";
import { contractNamed } from "../../../src/cli/contractCliDescription.js";
import { BINARY_DIAGNOSTICS_TOOL_CONTRACTS } from "../../../src/contracts/native/binaryDiagnosticsToolContracts.js";

import {
  elfDebugImage,
  namedUnit,
} from "../../../src/native/dwarf/DwarfUnits.fixture.js";
import { createTestTempDirectory } from "../../fixtures/temporaryDirectory.js";
import { fileInspectionTest } from "../../support/mcp/fileInspection.js";

const dwarfUnitsContract = contractNamed(
  BINARY_DIAGNOSTICS_TOOL_CONTRACTS,
  "inspect_dwarf_units",
);

fileInspectionTest(
  "advertises inspect_dwarf_units and reads a compile unit",
  async ({ client }) => {
    const advertised = (await client.listTools()).tools.find(
      (tool) => tool.name === "inspect_dwarf_units",
    );
    expect(advertised?.annotations).toMatchObject({
      readOnlyHint: false,
      idempotentHint: true,
    });
    const root = await createTestTempDirectory("rea-dwarf-units-mcp-");
    const path = join(root, "program");
    const unit = namedUnit({ name: "main.c" });
    await writeFile(path, elfDebugImage(unit));
    const response = await client.callTool({
      name: "inspect_dwarf_units",
      arguments: { path },
    });
    expect(response.isError, JSON.stringify(response.content)).not.toBe(true);
    const evidence = dwarfUnitsContract.outputSchema.parse(
      response.structuredContent,
    );
    expect(evidence.normalized_result.units[0]?.name.value).toBe("main.c");
    expect(evidence.normalized_result.coverage.status).toBe("complete");
    expect(evidence.parameters).toEqual({ path });
    // The ELF64 fixture places section data after its header and four section headers.
    const infoStart = 64 + 4 * 64;
    const abbrevStart = infoStart + unit.info.length;
    expect(evidence.locations).toEqual([
      { kind: "artifact-path", path },
      { kind: "file-offset-range", start: infoStart, end: abbrevStart },
      {
        kind: "file-offset-range",
        start: abbrevStart,
        end: abbrevStart + unit.abbrev.length,
      },
      { kind: "file-offset-range", start: infoStart, end: abbrevStart },
    ]);
    const parameters = {
      path,
      offset: 0,
      limit: 32,
      max_file_bytes: 67_108_864,
    };
    const explicit = await client.callTool({
      name: "inspect_dwarf_units",
      arguments: parameters,
    });
    expect(explicit.isError).not.toBe(true);
    const selected = dwarfUnitsContract.outputSchema.parse(
      explicit.structuredContent,
    );
    expect(selected.parameters).toEqual(parameters);
    expect(selected.normalized_result).toEqual(evidence.normalized_result);
    expect(selected.evidence_id).not.toBe(evidence.evidence_id);
  },
);

fileInspectionTest(
  "pages DWARF units past the former 100,000-frame limit",
  async ({ client }) => {
    const root = await createTestTempDirectory("rea-dwarf-large-page-");
    const path = join(root, "program");
    const first = namedUnit({ name: "prefix.c" });
    const last = namedUnit({ name: "after-cap.c" });
    const prefixCount = 100_000;
    const prefix = Buffer.alloc(first.info.length * prefixCount).fill(
      first.info,
    );
    await writeFile(
      path,
      elfDebugImage({
        info: Buffer.concat([prefix, last.info]),
        abbrev: first.abbrev,
      }),
    );

    const page = async (offset: number) => {
      const response = await client.callTool({
        name: dwarfUnitsContract.name,
        arguments: { path, offset, limit: 1 },
      });
      expect(response.isError, JSON.stringify(response.content)).not.toBe(true);
      return dwarfUnitsContract.outputSchema.parse(response.structuredContent)
        .normalized_result;
    };

    const before = await page(prefixCount - 1);
    expect(before).toMatchObject({
      units: [{ name: { value: "prefix.c" } }],
      total_units: prefixCount + 1,
      coverage: { status: "complete" },
      page: { next_offset: prefixCount },
    });
    const nextOffset = before.page.next_offset;
    if (nextOffset == null) throw new Error("Expected a continuation offset");

    const after = await page(nextOffset);
    expect(after).toMatchObject({
      artifact: { sha256: before.artifact.sha256 },
      units: [{ name: { value: "after-cap.c" }, offset: prefix.length }],
      total_units: prefixCount + 1,
      coverage: { status: "complete" },
      page: { offset: nextOffset, next_offset: null },
    });
  },
);
