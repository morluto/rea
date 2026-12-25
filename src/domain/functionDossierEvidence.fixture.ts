import {
  parseFunctionEvidence,
  type FunctionSnapshot,
} from "./functionDossierEvidence.js";
import { functionDossierSchema } from "./native/functionDossier.js";

export const functionSnapshotFixture = (input: unknown): FunctionSnapshot => {
  const parsed = parseFunctionEvidence(input, {
    operation: "compare_functions",
    path: [],
  });
  if (!parsed.ok) throw parsed.error;
  return parsed.value;
};

export const functionProcedureFixture = (address: string, name: string) => ({
  address,
  name,
  symbol: {
    primary: true,
    dynamic: false,
    external: false,
    type: "function",
    source: "imported" as const,
  },
  classification: null,
  body: {
    available: false as const,
    reason:
      "Hopper's public Python API does not expose complete function body ranges",
  },
});

export const functionDossierFixture = (
  text: string,
  base: "0x1000" | "0x2000",
  assembly: readonly string[],
  successors: readonly string[] = [],
) =>
  functionDossierSchema.parse({
    procedure: {
      ...functionProcedureFixture(base, "main"),
      signature: "int main(void)",
      locals: [],
    },
    pseudocode: text,
    decompiler_completeness: {
      status: "no-warnings-reported",
      provenance: "fixture-warning-observations",
      warning_count: 0,
      warnings: [],
      diagnostic: null,
      dropped_blocks: [],
      disassembly_available: true,
    },
    assembly,
    comments: [],
    callers: [],
    callees: [],
    incoming_references: [],
    outgoing_references: [],
    referenced_strings: [],
    referenced_names: [],
    native_api: null,
    native_value_flow: null,
    facet_availability: {
      pseudocode: { available: true },
      assembly: { available: true },
      comments: { available: true },
      callers: { available: true },
      callees: { available: true },
      references: { available: true },
      strings_names: { available: true },
      cfg: { available: true },
    },
    basic_blocks: [
      {
        start: base,
        end: base === "0x1000" ? "0x1001" : "0x2001",
        successors,
      },
    ],
    limitations: [],
  });
