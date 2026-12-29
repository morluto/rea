import {
  createAnalysisExecution,
  type AnalysisOperationPort,
} from "../../ports/AnalysisProvider.js";
import { ghidraFunctionDossier } from "../../domain/ghidraValues.fixture.js";
import { functionDossierSchema } from "../../domain/native/functionDossier.js";
import { jsonValueSchema } from "../../domain/jsonValue.js";
import type { AnalysisError } from "../../domain/analysisErrorBase.js";
import { err, ok } from "../../domain/result.js";

export const EXPECTED_CLEANUP_STOPPED_TRACE =
  "Trace stopped because the provider did not confirm cleanup of resources it owns";
export const EXPECTED_UNRECORDED_VALUE_FLOW =
  "Native def-use was not recorded for this procedure.";

export const valueTraceSubject = {
  path: "/fixture",
  sha256: "a".repeat(64),
  format: "mach-o" as const,
  architecture: "arm64" as const,
};
export const valueTraceProvider = {
  id: "fixture",
  name: "Fixture",
  version: "1",
};
export const pcodeScalar = {
  kind: "constant",
  size_bytes: 4,
  location: null,
  constant_hex: "3",
};

export const pcodeOperation = (
  id: string,
  address: string,
  opcode: string,
) => ({
  id,
  address,
  sequence: 0,
  opcode,
  is_dead: true,
  block_membership: "member",
  inputs: [pcodeScalar, pcodeScalar],
  output: pcodeScalar,
});

export const nativeFlowDossier = (
  base: ReturnType<typeof functionDossierSchema.parse>,
  facts: {
    address: string;
    name: string;
    operations: ReturnType<typeof pcodeOperation>[];
    parameters: { ordinal: number; name: string; data_type: string }[];
  },
) => {
  const { address, name, operations, parameters } = facts;
  return jsonValueSchema.parse({
    ...base,
    procedure: {
      address,
      name,
      classification: null,
      body: {
        available: false,
        reason: "The provider did not report complete function body ranges.",
      },
      signature: null,
      locals: [],
    },
    native_value_flow: {
      available: true,
      provenance: "ghidra-high-pcode",
      limits: {
        max_operations: 3_000,
        max_inputs_per_operation: 64,
        max_edges: 12_000,
      },
      limits_reached: [],
      operations,
      def_use: [],
      effects: [],
      parameters,
      parameter_uses: [],
      truncated: false,
      omitted_operations_lower_bound: 0,
      known_omitted_inputs: 0,
      known_omitted_edges: 0,
      limitations: [],
    },
  });
};

interface StaticProcedure {
  readonly operations: ReturnType<typeof pcodeOperation>[];
  readonly parameters?: { ordinal: number; name: string; data_type: string }[];
  readonly def_use?: { definition: string; use: string; input_index: number }[];
  readonly parameter_uses?: {
    ordinal: number;
    use: string;
    input_index: number;
  }[];
  readonly limitations?: string[];
  readonly pcodeTruncated?: boolean;
}

interface GraphOptions {
  readonly sessionSubject?: boolean;
  readonly procedureAliases?: Readonly<Record<string, string>>;
  readonly callLimitations?: string[];
  readonly failures?: Readonly<Record<string, AnalysisError>>;
}

export const staticValueGraph = (
  procedures: Readonly<Record<string, StaticProcedure>>,
  calls: Readonly<
    Record<
      string,
      readonly { destination: string; status: "direct" | "candidate" }[]
    >
  >,
  options: GraphOptions = {},
) => {
  const subject =
    options.sessionSubject === true ? {} : { subject: valueTraceSubject };
  const base = functionDossierSchema.parse(ghidraFunctionDossier());
  const analyzed: string[] = [];
  const resolved: string[] = [];
  const port: AnalysisOperationPort = {
    execute: async (operation, parameters) => {
      if (operation === "resolve_native_call_targets") {
        const address = String(parameters.address);
        resolved.push(address);
        const targets = calls[address] ?? [];
        const ambiguous = targets.some(({ status }) => status === "candidate");
        return ok(
          createAnalysisExecution(
            {
              call_site: address,
              procedure: ambiguous ? null : (targets[0]?.destination ?? null),
              status: ambiguous
                ? "ambiguous"
                : targets.length === 0
                  ? "unresolved"
                  : "direct",
              mechanism: ambiguous ? "computed" : "direct",
              targets: targets.map(({ destination, status }) => ({
                address: options.procedureAliases?.[destination] ?? destination,
                procedure: destination,
                status,
                basis: "provider-reference",
                references: [],
              })),
              limitations: options.callLimitations ?? [],
            },
            valueTraceProvider,
            subject,
          ),
        );
      }
      if (operation !== "analyze_function")
        throw new Error(`Unexpected native trace operation: ${operation}`);
      const selector = String(parameters.procedure);
      const address = options.procedureAliases?.[selector] ?? selector;
      analyzed.push(selector);
      const failure = options.failures?.[selector];
      if (failure !== undefined) return err(failure);
      const facts = procedures[address];
      if (facts === undefined) throw new Error(`Unexpected ${address}`);
      const dossier = functionDossierSchema.parse(
        nativeFlowDossier(base, {
          address,
          name: address,
          operations: facts.operations,
          parameters: facts.parameters ?? [],
        }),
      );
      if (!dossier.native_value_flow?.available)
        throw new Error("Invalid fixture");
      dossier.native_value_flow.def_use = facts.def_use ?? [];
      dossier.native_value_flow.parameter_uses = facts.parameter_uses ?? [];
      dossier.native_value_flow.limitations = facts.limitations ?? [];
      if (facts.pcodeTruncated === true) {
        dossier.native_value_flow.truncated = true;
        dossier.native_value_flow.omitted_operations_lower_bound = 1;
      }
      return ok(createAnalysisExecution(dossier, valueTraceProvider, subject));
    },
  };
  return { port, analyzed, resolved };
};

const copies = (address: string, count: number) =>
  Array.from({ length: count }, (_, index) => ({
    ...pcodeOperation(`op-${String(index)}`, address, "COPY"),
    sequence: index,
  }));
const parameter = [{ ordinal: 0, name: "value", data_type: "/int" }];

export const valueTraceDiamond = (options: GraphOptions = {}) =>
  staticValueGraph(
    {
      "0x1000": {
        operations: [
          pcodeOperation("call-b", "0x1004", "CALL"),
          pcodeOperation("call-c", "0x1008", "CALL"),
          ...copies("0x1000", 2),
        ],
        def_use: [{ definition: "op-0", use: "op-1", input_index: 0 }],
      },
      "0x2000": {
        operations: [
          pcodeOperation("call-c", "0x2004", "CALL"),
          pcodeOperation("x", "0x2000", "COPY"),
        ],
        parameters: parameter,
      },
      "0x3000": {
        operations: copies("0x3000", 3),
        parameters: parameter,
        def_use: [
          { definition: "op-0", use: "op-1", input_index: 0 },
          { definition: "op-1", use: "op-2", input_index: 0 },
        ],
      },
    },
    {
      "0x1004": [{ destination: "0x2000", status: "direct" }],
      "0x1008": [{ destination: "0x3000", status: "direct" }],
      "0x2004": [{ destination: "0x3000", status: "direct" }],
    },
    options,
  );

export const VALUE_TRACE_DIAMOND_READS = [
  "analyze_function:0x1000",
  "resolve_native_call_targets:0x1004",
  "resolve_native_call_targets:0x1008",
  "analyze_function:0x2000",
  "resolve_native_call_targets:0x2004",
  "analyze_function:0x3000",
] as const;
export type ValueTraceDiamondRead = (typeof VALUE_TRACE_DIAMOND_READS)[number];

export const failingValueTraceReads = (
  port: AnalysisOperationPort,
  failures: Partial<Record<ValueTraceDiamondRead, AnalysisError>>,
) => {
  const reads: string[] = [];
  const failed = new Map(Object.entries(failures));
  const failing: AnalysisOperationPort = {
    execute: async (operation, parameters, options) => {
      if (
        operation !== "analyze_function" &&
        operation !== "resolve_native_call_targets"
      )
        return ok(createAnalysisExecution(null, valueTraceProvider));
      const read = `${operation}:${String(parameters.procedure ?? parameters.address)}`;
      reads.push(read);
      const failure = failed.get(read);
      return failure === undefined
        ? port.execute(operation, parameters, options)
        : err(failure);
    },
  };
  return { port: failing, reads };
};

export const valueTraceUnboundArguments = (options: GraphOptions = {}) =>
  staticValueGraph(
    {
      "0x1000": {
        operations: [
          {
            ...pcodeOperation("call", "0x1010", "CALL"),
            inputs: Array.from({ length: 4 }, () => pcodeScalar),
          },
        ],
      },
      "0x2000": {
        operations: [pcodeOperation("return", "0x2010", "RETURN")],
        parameters: [{ ordinal: 0, name: "fixed", data_type: "/int" }],
      },
    },
    { "0x1010": [{ destination: "0x2000", status: "direct" }] },
    options,
  );
