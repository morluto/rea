import assert from "node:assert/strict";
import { expect, it } from "vitest";

import { OFFICIAL_TOOL_CONTRACTS } from "../../../../src/contracts/officialToolContracts.js";
import { isAgentBudgetOperation } from "../../../../src/domain/agentBudgetOperations.js";
import type { JsonValue } from "../../../../src/domain/jsonValue.js";
import {
  parseGhidraFunctionInput,
  type GhidraFunctionOperation,
} from "../../../../src/ghidra/GhidraFunctionValues.js";
import { completeEvidenceToolInput } from "../../../../scripts/lib/complete-evidence.mjs";
import { verifyGhidraCompactReferences } from "../../../../scripts/lib/real-ghidra-compact-references.mjs";

// The encoded Windows fixtures have data, read, write, indexed and call references.
const observations = (x86: boolean) => {
  const base = x86 ? 0x400000n : 0x1_4000_0000n;
  const address = (offset: number) =>
    `0x${(base + BigInt(offset)).toString(16)}`;
  const reference = (
    source: number,
    target: number,
    kind: "data" | "read" | "write" | "call",
    primary = true,
  ) => ({
    source_address: address(source),
    target_address: address(target),
    type: kind.toUpperCase(),
    operand_index: 0,
    primary,
    source: "analysis",
    provenance: "ghidra-reference-manager",
    call: kind === "call",
    jump: false,
    indirect: false,
    computed: false,
    data: kind !== "call",
    read: kind === "read",
    write: kind === "write",
  });
  const indexed = x86 ? 0x103d : 0x1045;
  const indirect = address(x86 ? 0x1041 : 0x1049);
  const returned = address(x86 ? 0x1043 : 0x104c);
  const references = [
    reference(0x1000, 0x1010, "call"),
    reference(0x1020, 0x2000, "data"),
    reference(x86 ? 0x1025 : 0x1027, 0x2000, "read"),
    reference(x86 ? 0x102a : 0x102d, 0x2004, "write"),
    reference(indexed, 0x2010, "write"),
    reference(indexed, 0x2018, "write", false),
  ];
  const incoming = (at: string) =>
    references.filter((item) => item.target_address === at);
  const outgoing = (at: string) =>
    references.filter((item) => item.source_address === at);
  return (name: string, input: Readonly<Record<string, unknown>>) => {
    const at = String(input.address);
    if (name === "procedure_references")
      return {
        references: references
          .filter((item) =>
            input.procedure === address(0x1000) ? item.call : !item.call,
          )
          .map((kind) => ({ ...kind, kind })),
      };
    if (name === "inspect_native_instruction")
      return {
        address: at,
        status:
          at === "0x0"
            ? "outside-memory"
            : incoming(at).length > 0
              ? "not-instruction"
              : "decoded",
        references: outgoing(at),
        incoming_references: incoming(at),
        flow: { kind: at === returned ? "return" : "call" },
      };
    if (name === "xrefs")
      return [...new Set(incoming(at).map((item) => item.source_address))];
    assert.equal(name, "resolve_native_call_targets");
    return {
      status:
        at === address(0x1000)
          ? "direct"
          : at === indirect
            ? "unresolved"
            : at === "0x0"
              ? "unavailable"
              : "not-call",
      targets:
        at === address(0x1000)
          ? [{ address: address(0x1010), references: outgoing(at) }]
          : [],
    };
  };
};

it.each([
  { x86: false, boundary: "source" },
  { x86: true, boundary: "source" },
  { x86: false, boundary: "MCP contract" },
  { x86: true, boundary: "MCP contract" },
])(
  "checks compact references through $boundary (x86=$x86)",
  async ({ x86, boundary }) => {
    const observe = observations(x86);
    const completeReferences: string[] = [];
    const call = async (
      name: GhidraFunctionOperation,
      input: Readonly<Record<string, JsonValue>>,
    ) => {
      if (boundary === "source") {
        const parsed = parseGhidraFunctionInput(name, input);
        if (!parsed.ok) throw parsed.error;
        return observe(name, parsed.value);
      }
      const contract = OFFICIAL_TOOL_CONTRACTS.find(
        (item) => item.name === name,
      );
      assert.ok(contract);
      const parsed = await completeEvidenceToolInput(
        contract,
        input,
        isAgentBudgetOperation,
      );
      if (name === "procedure_references") {
        expect(parsed.detail).toBe("complete");
        expect(parsed.direction).toBe("outgoing");
        completeReferences.push(String(parsed.procedure));
      }
      return observe(name, parsed);
    };
    const report = await verifyGhidraCompactReferences(call, x86);
    expect(report.full_reference_parity).toBe(true);
    expect(report.typed_incoming_reference_parity).toBe(true);
    expect(report.direct_call_reference_parity).toBe(true);
    if (boundary === "MCP contract")
      expect(completeReferences).toEqual(
        x86 ? ["0x401020", "0x401000"] : ["0x140001020", "0x140001000"],
      );
  },
);

it("preserves an explicit detail choice while applying canonical defaults", async () => {
  const contract = OFFICIAL_TOOL_CONTRACTS.find(
    (item) => item.name === "procedure_references",
  );
  assert.ok(contract);
  await expect(
    completeEvidenceToolInput(
      contract,
      { procedure: "main", detail: "summary" },
      isAgentBudgetOperation,
    ),
  ).resolves.toMatchObject({ detail: "summary", direction: "outgoing" });
});

it("rejects malformed public inputs through the canonical contract", async () => {
  const contract = OFFICIAL_TOOL_CONTRACTS.find(
    (item) => item.name === "procedure_references",
  );
  assert.ok(contract);
  await expect(
    completeEvidenceToolInput(
      contract,
      { procedure: 42 },
      isAgentBudgetOperation,
    ),
  ).rejects.toMatchObject({
    issues: [{ code: "invalid_type", path: ["procedure"], expected: "string" }],
  });
});
