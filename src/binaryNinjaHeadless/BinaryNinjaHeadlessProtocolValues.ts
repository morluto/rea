import { z } from "zod";

import {
  functionDossierSchema,
  functionInstructionWindowSchema,
} from "../domain/native/functionDossier.js";
import type { ContainingProcedureResolution } from "../domain/native/nativeObservation.js";
import { jsonValueByteLength } from "../domain/jsonValueByteLength.js";
import { Utf8NdjsonOversizeError } from "../process/Utf8NdjsonLineBuffer.js";
import { AnalysisOutputError } from "../domain/analysisErrorCore.js";
import {
  ownedJsonObjectSchema,
  ownedJsonValueSchema,
} from "../domain/jsonValue.js";

export const bridgeAddressSchema = z.string().regex(/^0x[0-9a-f]+$/u);

export const bridgeReadyFrameSchema = z.object({
  event: z.literal("ready"),
  core_version: z.string().min(1),
  build_id: z.number(),
  product: z.string(),
  product_type: z.string().nullable(),
  license_count: z.number(),
  ui_enabled: z.boolean(),
  python_version: z.string(),
  api_dir: z.string(),
  user_plugins_disabled: z.boolean(),
  repository_plugins_disabled: z.boolean(),
  user_settings_disabled: z.boolean(),
  pid: z.int().positive(),
  max_request_bytes: z.int().positive(),
});
export type BinaryNinjaBridgeReadyFrame = z.infer<
  typeof bridgeReadyFrameSchema
>;

export const bridgeFatalFrameSchema = z.object({
  event: z.literal("fatal"),
  code: z.string(),
  message: z.string(),
  api_dir: z.string().optional(),
});

export const bridgeReplySchema = z.discriminatedUnion("ok", [
  z.object({
    id: z.number().int().nullable(),
    ok: z.literal(true),
    result: ownedJsonValueSchema,
  }),
  z.object({
    id: z.number().int().nullable(),
    ok: z.literal(false),
    error: z.object({
      code: z.string(),
      message: z.string(),
      details: ownedJsonObjectSchema.optional(),
    }),
  }),
]);

export const bridgeFrameSchema = z.union([
  bridgeReadyFrameSchema,
  bridgeFatalFrameSchema,
  bridgeReplySchema,
]);

const bridgeSymbolSchema = z.object({
  type: z.string(),
  auto: z.boolean(),
  source: z.enum(["default", "analysis", "imported", "user_defined"]),
  external: z.boolean(),
  short_name: z.string(),
  full_name: z.string(),
  raw_name: z.string(),
});

const bridgeBodySchema = z.object({
  ranges: z.array(
    z.object({ start: bridgeAddressSchema, end: bridgeAddressSchema }),
  ),
  total_bytes: z.int().min(0),
  span_bytes: z.int().min(0),
  contains_entry: z.boolean(),
});

export const bridgeFunctionIdentitySchema = z.object({
  address: bridgeAddressSchema,
  name: z.string(),
  symbol: bridgeSymbolSchema.nullable(),
  thunk: z.boolean(),
  thunk_target: bridgeAddressSchema.nullable(),
  external: z.boolean(),
  body: bridgeBodySchema,
});
export type BinaryNinjaBridgeFunctionIdentity = z.infer<
  typeof bridgeFunctionIdentitySchema
>;

export const bridgeOverviewSchema = z.object({
  path: z.string(),
  view_type: z.enum(["PE", "ELF", "Mach-O"]),
  raw_sha256: z.hash("sha256"),
  raw_length: z.int().positive(),
  architecture: z.string().nullable(),
  platform: z.string().nullable(),
  entry_point: bridgeAddressSchema,
  start: bridgeAddressSchema,
  end: bridgeAddressSchema,
  length: z.int().min(0),
  address_size: z.int().min(0),
  endianness: z.string(),
  analysis_state: z.string(),
  function_count: z.int().min(0),
  segment_count: z.int().min(0),
  has_symbols: z.boolean(),
  relocatable: z.boolean(),
  core_version: z.string(),
  load_and_analysis_ms: z.int().min(0).optional(),
});
export type BinaryNinjaBridgeOverview = z.infer<typeof bridgeOverviewSchema>;

export const bridgeHealthSchema = z.discriminatedUnion("open", [
  z.object({ open: z.literal(false), core_version: z.string() }),
  z.object({
    open: z.literal(true),
    core_version: z.string(),
    analysis_state: z.string().optional(),
    path: z.string(),
    string_count: z.int().min(0),
  }),
]);

export const bridgeStringSchema = z.object({
  address: bridgeAddressSchema,
  type: z.string(),
  encoding: z.string().nullable(),
  byte_order_source: z.enum(["bom", "view"]).optional(),
  byte_length: z.int().min(0),
  value: z.string(),
  decoding_failure: z.string().optional(),
  source_address: bridgeAddressSchema.optional(),
});
export type BinaryNinjaBridgeString = z.infer<typeof bridgeStringSchema>;

export const bridgeXrefsSchema = z.object({
  address: bridgeAddressSchema,
  code: z.array(
    z.object({
      address: bridgeAddressSchema,
      function: bridgeAddressSchema.nullable(),
    }),
  ),
  data: z.array(bridgeAddressSchema),
});

export const bridgeContainingSchema = z.object({
  address: bridgeAddressSchema,
  in_segment: z.boolean(),
  functions: z.array(bridgeFunctionIdentitySchema),
});

const referenceTargets = [
  z.object({
    kind: z.literal("symbol"),
    address: bridgeAddressSchema,
    name: z.string(),
    symbol: bridgeSymbolSchema,
  }),
  z.object({
    kind: z.literal("address"),
    address: bridgeAddressSchema,
    name: z.null(),
    symbol: z.null(),
  }),
] as const;

const bridgeCalleeTargetSchema = z.discriminatedUnion("kind", [
  z.object({
    kind: z.literal("function"),
    procedure: bridgeFunctionIdentitySchema,
  }),
  ...referenceTargets,
]);

const bridgeReferenceEdgeSchema = z.object({
  source: bridgeAddressSchema,
  target: bridgeAddressSchema,
  category: z.enum(["code", "call", "data"]),
  source_function: z.int().nonnegative().nullable(),
  target_function: z.int().nonnegative().nullable(),
});

export const bridgeFunctionResultSchema = z.object({
  procedure: bridgeFunctionIdentitySchema,
  signature: z.string().nullable(),
  pseudocode: z.array(z.string()),
  assembly: z.array(
    z.object({ address: bridgeAddressSchema, text: z.string() }),
  ),
  callers: z.array(
    z.object({
      procedure: bridgeFunctionIdentitySchema,
      sites: z.array(bridgeAddressSchema),
    }),
  ),
  callees: z.object({
    resolved: z.array(
      z.object({
        target: bridgeCalleeTargetSchema,
        sites: z.array(bridgeAddressSchema),
      }),
    ),
    unresolved_sites: z.array(bridgeAddressSchema),
  }),
  basic_blocks: z.array(
    z.object({
      start: bridgeAddressSchema,
      end: bridgeAddressSchema,
      successors: z.array(bridgeAddressSchema),
    }),
  ),
  locals: z.array(
    z.object({
      name: z.string(),
      type: z.string(),
      source_type: z.string(),
      storage: z.int(),
    }),
  ),
  comments: z.array(
    z.object({ address: bridgeAddressSchema, text: z.string() }),
  ),
  reference_functions: z.array(bridgeFunctionIdentitySchema),
  incoming_references: z.array(bridgeReferenceEdgeSchema),
  outgoing_references: z.array(bridgeReferenceEdgeSchema),
  referenced_strings: z.array(
    bridgeStringSchema.extend({ source_address: bridgeAddressSchema }),
  ),
  referenced_names: z.array(
    z.object({
      address: bridgeAddressSchema,
      value: z.string(),
      source_address: bridgeAddressSchema,
    }),
  ),
});
export type BinaryNinjaBridgeFunctionResult = z.infer<
  typeof bridgeFunctionResultSchema
>;

export const bridgeCallersSchema = z.union([
  bridgeFunctionResultSchema.pick({ procedure: true, callers: true }).strict(),
  z.strictObject({
    target: z.discriminatedUnion("kind", referenceTargets),
    callers: bridgeFunctionResultSchema.shape.callers,
  }),
]);

const CLASSIFICATION_PROVENANCE = "binaryninja-function";
const BODY_PROVENANCE = "binaryninja-function-address-ranges";
const SYMBOL_BODY_REASON =
  "An import slot or data symbol has no function body in Binary Ninja.";

const projectSymbol = (symbol: z.infer<typeof bridgeSymbolSchema> | null) =>
  symbol === null
    ? null
    : {
        primary: true,
        dynamic: false,
        external: symbol.external,
        type: symbol.type,
        source: symbol.source,
      };

export const projectProcedureIdentity = (
  identity: BinaryNinjaBridgeFunctionIdentity,
) => ({
  address: identity.address,
  name: identity.name,
  symbol: projectSymbol(identity.symbol),
  classification: {
    external: identity.external,
    thunk: identity.thunk,
    thunk_target: identity.thunk_target,
    provenance: CLASSIFICATION_PROVENANCE,
  },
  body: {
    available: true as const,
    provenance: BODY_PROVENANCE,
    ranges: identity.body.ranges.map(({ start, end }) => ({ start, end })),
    total_bytes: identity.body.total_bytes,
    span_bytes: identity.body.span_bytes,
    non_contiguous: identity.body.ranges.length > 1,
    contains_entry: identity.body.contains_entry,
  },
});

const projectCalleeTarget = (
  target: z.infer<typeof bridgeCalleeTargetSchema>,
) => {
  if (target.kind === "function")
    return projectProcedureIdentity(target.procedure);
  const { address } = target;
  return {
    address,
    name: target.name ?? address,
    symbol: projectSymbol(target.symbol),
    classification: {
      external: target.symbol?.external ?? false,
      thunk: false,
      thunk_target: null,
      provenance:
        target.kind === "symbol"
          ? "binaryninja-symbol"
          : "binaryninja-call-target",
    },
    body: { available: false as const, reason: SYMBOL_BODY_REASON },
  };
};

export const projectProcedureRow = (
  identity: BinaryNinjaBridgeFunctionIdentity,
) => {
  const symbol = projectSymbol(identity.symbol);
  return {
    address: identity.address,
    value: identity.name,
    ...(symbol === null ? {} : { symbol }),
    procedure: {
      external: identity.external,
      thunk: identity.thunk,
      thunk_target: identity.thunk_target,
    },
  };
};

export const projectAnalysisString = (item: BinaryNinjaBridgeString) => ({
  address: item.address,
  value: item.value,
  ...(item.decoding_failure === undefined
    ? {}
    : {
        decoding: {
          available: false as const,
          reason: `REA could not decode the reported ${item.type} bytes (${item.decoding_failure}). Latin-1 preserves their byte values.`,
        },
      }),
  ...(item.encoding === null
    ? {}
    : {
        string: {
          encoding: item.encoding,
          encoding_status:
            item.byte_order_source === undefined
              ? ("observed" as const)
              : ("inferred" as const),
          termination: "present_or_not_required" as const,
          byte_length: item.byte_length,
        },
      }),
});

export const formatInstruction = (instruction: {
  readonly address: string;
  readonly text: string;
}): string => `${instruction.address}: ${instruction.text}`;

export const projectContainingProcedure = (
  result: z.infer<typeof bridgeContainingSchema>,
): ContainingProcedureResolution => {
  const [first] = result.functions;
  if (first !== undefined)
    return {
      query_address: result.address,
      found: true,
      procedure: projectProcedureIdentity(first),
    };
  return {
    query_address: result.address,
    found: false,
    procedure: null,
    reason: result.in_segment ? "not_in_procedure" : "outside_segments",
  };
};

const referenceProjection = (
  result: BinaryNinjaBridgeFunctionResult,
  maximumBytes: number,
) => {
  const owners = result.reference_functions.map((identity) => ({
    procedure: projectProcedureIdentity(identity),
    bytes: jsonValueByteLength(identity, maximumBytes),
  }));
  let expandedBytes = 0;
  const resolve = (index: number | null) => {
    if (index === null) return null;
    const owner = owners[index];
    if (owner === undefined)
      throw new AnalysisOutputError(
        "analyze_function",
        "Binary Ninja returned a reference to an unknown function index.",
      );
    expandedBytes += owner.bytes;
    if (expandedBytes > maximumBytes)
      throw new Utf8NdjsonOversizeError(maximumBytes, expandedBytes);
    return owner.procedure;
  };
  return (edge: z.infer<typeof bridgeReferenceEdgeSchema>) => ({
    source_address: edge.source,
    target_address: edge.target,
    source_procedure: resolve(edge.source_function),
    target_procedure: resolve(edge.target_function),
    kind: {
      available: false as const,
      reason: `Binary Ninja reports this ${edge.category} reference's endpoints without typed reference flags.`,
    },
  });
};

export const projectInstructionWindow = (
  result: Pick<BinaryNinjaBridgeFunctionResult, "procedure" | "assembly">,
  limitations: readonly string[],
) =>
  functionInstructionWindowSchema.parse({
    procedure: projectProcedureIdentity(result.procedure),
    instructions: result.assembly.map(formatInstruction),
    limitations: [...limitations],
  });

export const projectFunctionDossier = (
  result: BinaryNinjaBridgeFunctionResult,
  limitations: readonly string[],
  maximumBytes: number,
) => {
  const projectEdge = referenceProjection(result, maximumBytes);
  const { callees } = result;
  return functionDossierSchema.parse({
    procedure: {
      ...projectProcedureIdentity(result.procedure),
      signature: result.signature,
      locals: result.locals.map((variable) => ({
        description: `${variable.type} ${variable.name}`,
        provenance: "binaryninja-function-variables",
        name: variable.name,
        ...(variable.source_type === "StackVariableSourceType"
          ? { stack_displacement: String(variable.storage) }
          : {}),
      })),
    },
    pseudocode: result.pseudocode.join("\n"),
    assembly: result.assembly.map(formatInstruction),
    comments: result.comments.map((comment) => ({
      address: comment.address,
      kind: "comment",
      text: comment.text,
    })),
    callers: result.callers.map((caller) =>
      projectProcedureIdentity(caller.procedure),
    ),
    callees: callees.resolved.map((callee) =>
      projectCalleeTarget(callee.target),
    ),
    incoming_references: result.incoming_references.map(projectEdge),
    outgoing_references: result.outgoing_references.map(projectEdge),
    unresolved_calls: callees.unresolved_sites.map((address) => ({
      address,
      reason: "Binary Ninja resolved no target for this call site.",
    })),
    referenced_strings: result.referenced_strings.map((item) => ({
      ...projectAnalysisString(item),
      source_address: item.source_address,
    })),
    referenced_names: result.referenced_names,
    basic_blocks: result.basic_blocks.map((block) => ({
      start: block.start,
      end: block.end,
      successors: [...block.successors],
    })),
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
    limitations: [...limitations],
  });
};
