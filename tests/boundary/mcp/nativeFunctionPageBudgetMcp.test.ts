import { afterAll, expect, it } from "vitest";
import { ghidraFunctionDossier } from "../../../src/domain/ghidraValues.fixture.js";
import { functionDossierSchema } from "../../../src/domain/native/functionDossier.js";
import { createEvidence } from "../../../src/domain/evidence.js";
import { createMcpSchemaValidation } from "../../fixtures/mcpSchemaValidation.js";
import {
  connectRetainedView,
  readViewPages,
} from "../../support/mcp/retainedViewPages.js";
import { PAGED_TEXTS } from "../../support/viewPages.js";

const validation = createMcpSchemaValidation();
afterAll(() => validation.clear());

it("keeps every native function row across byte-bounded MCP pages", async () => {
  const addresses = PAGED_TEXTS.map(
    (_, index) => `0x${(0x401000 + index * 4).toString(16)}`,
  );
  const rows = {
    assembly: addresses.map(
      (address, index) => `${address}: MOV ${PAGED_TEXTS[index]!}`,
    ),
    comments: addresses.map((address, index) => ({
      address,
      kind: index % 2 === 0 ? ("comment" as const) : ("inline" as const),
      text: PAGED_TEXTS[index]!,
    })),
  };
  const dossier = {
    ...functionDossierSchema.parse(ghidraFunctionDossier()),
    ...rows,
  };
  const parent = createEvidence(
    { path: "/tmp/native.bin", format: "file", sha256: "b".repeat(64) },
    { id: "native-function-pages", name: "Native function", version: "1" },
    {
      predicateType: "rea.analysis",
      operation: "analyze_function",
      parameters: { procedure: dossier.procedure.address },
      result: dossier,
    },
  );
  const { client } = await connectRetainedView(parent, validation);
  for (const facet of ["assembly", "comments"] as const)
    expect(
      await readViewPages(
        client,
        parent,
        { kind: "native", facet },
        ({ item }): readonly unknown[] => {
          if (!Array.isArray(item)) throw new Error("Expected a page of rows");
          return item;
        },
      ),
    ).toEqual(rows[facet]);
});
