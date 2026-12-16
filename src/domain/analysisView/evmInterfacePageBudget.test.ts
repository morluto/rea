import { expect, it } from "vitest";
import { ANALYSIS_VIEW_PAGE_BYTES } from "./analysisViewErrors.js";
import { projectAnalysisView } from "./analysisView.js";
import { evidenceSubject } from "../evidence.js";
import { evmInterfaceFixture } from "../../../tests/fixtures/evm/interface.js";

it("continues large retained Solidity-interface argument inventories", () => {
  const fixture = evmInterfaceFixture();
  const expected = Array.from(
    { length: 40 },
    (_, i) => "0x" + i.toString(16).padStart(8, "0"),
  );
  const report = {
    ...fixture,
    functions: expected.map((selector) => ({
      selector,
      bytecode_offset: 1,
      dispatch: "abi",
      inferred_arguments: "uint256,".repeat(4000),
      inferred_state_mutability: null,
    })),
  };
  const source = {
    evidenceId: `ev_${"a".repeat(64)}`,
    predicateType: "rea.analysis",
    operation: "inspect_evm_interface",
    normalizedResult: report,
    limitations: [],
    subject: evidenceSubject({
      path: report.artifact.path,
      format: "file",
      sha256: report.artifact.sha256,
    }),
  };
  const read = (offset: number, parent = source) => {
    const result = projectAnalysisView(parent, {
      kind: "evm",
      facet: "functions",
      offset,
      limit: expected.length,
    });
    if (!result.ok) throw result.error;
    if (result.value.kind !== "evm" || !Array.isArray(result.value.item))
      throw new Error("Unexpected view");
    if (parent === source || offset !== 1)
      expect(
        Buffer.byteLength(JSON.stringify(result.value)),
      ).toBeLessThanOrEqual(ANALYSIS_VIEW_PAGE_BYTES);
    return { ...result.value, item: result.value.item };
  };
  const first = read(0);
  expect(first.coverage.total).toBe(expected.length);
  const next = first.coverage.next_offset;
  expect(next).toBe(first.item.length);
  if (next === null) throw new Error("Expected continuation");
  const second = read(next);
  expect(second.coverage).toMatchObject({
    total: expected.length,
    next_offset: null,
  });
  expect([...first.item, ...second.item].map((row) => row.selector)).toEqual(
    expected,
  );

  const large = {
    ...report.functions[1]!,
    inferred_arguments: "uint256,".repeat(ANALYSIS_VIEW_PAGE_BYTES / 8),
  };
  const functions = [report.functions[0]!, large, report.functions[2]!];
  const mixed = { ...source, normalizedResult: { ...report, functions } };
  for (const [offset, row] of functions.entries()) {
    const page = read(offset, mixed);
    expect(page.item).toEqual([row]);
    expect(page.coverage).toMatchObject({
      total: 3,
      next_offset: offset === 2 ? null : offset + 1,
    });
  }
});
