import { expect, it } from "vitest";
import {
  PAGED_TEXTS,
  readProjectedPages,
} from "../../../tests/support/viewPages.js";
import { projectView } from "../../../tests/fixtures/projectAnalysisView.js";
import { createEvidence } from "../../domain/evidence.js";
import { ghidraFunctionDossier } from "../../domain/ghidraValues.fixture.js";
import { functionDossierSchema } from "../../domain/native/functionDossier.js";
import { nativeCallGraphSchema } from "../../domain/native/nativeCallGraph.js";
import { analysisViewParentOf } from "./AnalysisViewEvidence.js";

const nativeParent = (
  operation: string,
  result: unknown,
  limitations: readonly string[] = [],
) =>
  analysisViewParentOf(
    createEvidence(
      { path: "/tmp/native.bin", format: "file", sha256: "b".repeat(64) },
      { id: "fixture", name: "Fixture", version: "1" },
      { operation, parameters: {}, result, limitations },
    ),
  );
const addresses = PAGED_TEXTS.map(
  (_, index) => `0x${(0x401000 + index * 4).toString(16)}`,
);

it("keeps every native function row across byte-bounded pages", () => {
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
  const parent = nativeParent("analyze_function", {
    ...functionDossierSchema.parse(ghidraFunctionDossier()),
    ...rows,
  });
  for (const facet of ["assembly", "comments"] as const)
    expect(
      readProjectedPages(parent, { kind: "native", facet }, "item"),
    ).toEqual(rows[facet]);
});

it("keeps every native observation and limitation across byte-bounded pages", () => {
  const rows = PAGED_TEXTS.map((text, index) => ({
    address: addresses[index]!,
    calls: [`0x${text}`],
    note: `note_${text}`,
  }));
  const limitations = {
    limitations: PAGED_TEXTS.map((text) => `evidence_${text}`),
    "result-limitations": PAGED_TEXTS.map((text) => `result_${text}`),
  };
  const parent = nativeParent(
    "get_call_graph",
    nativeCallGraphSchema.parse({
      graph: {
        "0": rows.map(({ note, ...row }) => ({
          ...row,
          status: "ok",
          relationship_coverage: { status: "complete" },
          limitations: [note],
        })),
      },
      limitations: limitations["result-limitations"],
    }),
    limitations.limitations,
  );
  expect(
    readProjectedPages(parent, { kind: "native-observation" }, (page) => {
      if (
        page.kind !== "native-observation" ||
        page.parent_operation !== "get_call_graph"
      )
        throw new Error("Expected call graph rows");
      const { messages } = page.items;
      return page.items.rows.map((row) => {
        if (row.status !== "ok") throw new Error("Expected an ok graph row");
        return {
          address: row.address,
          calls: row.calls,
          note: messages[row.limitation_ids![0]!],
        };
      });
    }),
  ).toEqual(rows);
  expect(projectView(parent, { kind: "summary" })).toMatchObject({
    summary: { observations: rows.length },
    items: { rows: [{ address: rows[0]!.address }] },
    coverage: { total: rows.length, examined: 1, next_offset: 1 },
  });
  for (const facet of ["limitations", "result-limitations"] as const)
    expect(
      readProjectedPages(
        parent,
        { kind: "native-context", facet },
        "items.rows",
      ),
    ).toEqual(
      limitations[facet].map((text, source_index) => ({ source_index, text })),
    );
});
