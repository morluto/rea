import { z } from "zod";

import { AnalysisOutputError } from "../domain/analysisErrorCore.js";
import { DEFAULT_BRIDGE_MAX_REQUEST_BYTES } from "../domain/analysisResourceLimits.js";
import { HopperProtocolError } from "./HopperErrors.js";
import type { JsonValue } from "../domain/jsonValue.js";
import {
  analysisBookmarkSchema,
  nativeInventoryRowsSchemas,
} from "../domain/native/nativeInventory.js";
import { nativeObservationSourceSchemas } from "../domain/native/nativeObservation.js";
import { nativeByteReadSchema } from "../domain/native/nativeByteRead.js";
import { nativeCallClassificationSchema } from "../domain/native/nativeCallReference.js";
import {
  functionDossierSchema,
  functionInstructionWindowSchema,
} from "../domain/native/functionDossier.js";
import {
  referenceEdgeSchema,
  unresolvedCallSchema,
} from "../domain/native/nativeReference.js";
import { outputContractDiagnostics } from "../domain/native/nativeProviderOutput.js";
import { nativeSegmentListSchema } from "../domain/native/nativeSegments.js";
import {
  procedureIdentitySchema,
  procedureInfoSchema,
} from "../domain/native/procedureInfo.js";
import { err, ok, type Result } from "../domain/result.js";
import { HOPPER_OPERATIONS } from "./HopperProviderMetadata.js";

export type HopperOperation = (typeof HOPPER_OPERATIONS)[number] | "health";

const hopperOperations: ReadonlySet<string> = new Set([
  ...HOPPER_OPERATIONS,
  "health",
]);

export const isHopperOperation = (
  operation: string,
): operation is HopperOperation => hopperOperations.has(operation);

export const hopperBridgeMethod = (
  operation: HopperOperation,
): HopperReplyMethod =>
  operation === "procedure_callers" ? "rea_caller_base" : operation;

type HopperBridgeMethod =
  | Exclude<HopperOperation, "procedure_callers">
  | "rea_caller_base"
  | "rea_caller_scan_page"
  | "rea_caller_scan_target"
  | "health"
  | "shutdown"
  | "shutdown_document";

const nullableText = z.string().nullable();

const fileOffsetObservationSchema = z.strictObject({
  address: z.string().regex(/^0x[0-9a-f]+$/u),
  provider_file_offset: z.int().nonnegative().max(Number.MAX_SAFE_INTEGER),
  provider_source_path: z.string().nullable(),
  provider_image_header_hex: z
    .string()
    .regex(/^[a-f0-9]{24}$/u)
    .nullable(),
});
const compactEdgeSchema = z.strictObject({
  source_address: z.string(),
  target_address: z.string(),
  source_procedure: z.union([
    z.literal("caller"),
    procedureIdentitySchema,
    z.null(),
  ]),
  target_procedure: z.string(),
  call: nativeCallClassificationSchema,
});
const shutdownReplySchema = z.object({
  shutdown: z.literal(true),
  analysis_stopped: z.boolean(),
  document_closed: z.boolean(),
  document_retained: z.literal(true).exactOptional(),
  cleanup_required: z.literal(true).exactOptional(),
});
const healthReplySchema = z.object({
  name: z.literal("REA Hopper bridge"),
  version: z.string(),
  run_id: z.string(),
  process_id: z.int().positive(),
  max_request_bytes: z.int().positive().exactOptional(),
});
const callerScanTargetSchema = z.strictObject({
  target: procedureIdentitySchema,
  instructions: z.array(z.string()),
  instructions_complete: z.boolean(),
});

const nonProcedureTargetSchema = z.literal("address").exactOptional();

export const hopperReplySchemas = {
  address_name: nullableText,
  comment: nullableText,
  inline_comment: nullableText,
  current_address: z.string(),
  current_document: z.string(),
  current_procedure: z.string(),
  goto_address: z.string(),
  next_address: z.string(),
  prev_address: z.string(),
  list_bookmarks: z.array(analysisBookmarkSchema),
  list_documents: z.array(z.string()),
  procedure_address: nativeObservationSourceSchemas.procedure_address,
  procedure_assembly: z.string(),
  procedure_callees: nativeObservationSourceSchemas.procedure_callees,
  procedure_pseudo_code: nullableText,
  xrefs: nativeObservationSourceSchemas.xrefs,
  set_address_name: z.boolean(),
  set_addresses_names: z.record(z.string(), z.boolean()),
  set_bookmark: z.boolean(),
  set_comment: z.boolean(),
  set_inline_comment: z.boolean(),
  unset_bookmark: z.boolean(),
  list_names: nativeInventoryRowsSchemas.names,
  list_procedures: nativeInventoryRowsSchemas.names,
  search_procedures: nativeInventoryRowsSchemas.names,
  list_strings: nativeInventoryRowsSchemas.strings,
  search_strings: nativeInventoryRowsSchemas.strings,
  list_segments: nativeSegmentListSchema,
  procedure_info: procedureInfoSchema,
  read_bytes: nativeByteReadSchema,
  read_function_instructions: functionInstructionWindowSchema,
  resolve_containing_procedure:
    nativeObservationSourceSchemas.resolve_containing_procedure,
  address_to_file_offset: fileOffsetObservationSchema,
  analyze_function: functionDossierSchema,
  procedure_references: z.strictObject({
    procedure: procedureIdentitySchema,
    direction: z.enum(["incoming", "outgoing"]),
    reference_kinds_available: z.boolean(),
    unresolved_calls: z.array(unresolvedCallSchema),
    references: z.array(referenceEdgeSchema),
    target_kind: nonProcedureTargetSchema,
  }),
  health: healthReplySchema,
  shutdown: shutdownReplySchema,
  shutdown_document: shutdownReplySchema,
  rea_caller_base: callerScanTargetSchema.extend({
    callers: z.array(z.string()),
    callers_complete: z.boolean(),
    target_kind: nonProcedureTargetSchema,
  }),
  rea_caller_scan_target: callerScanTargetSchema,
  rea_caller_scan_page: z.strictObject({
    start: z.int().nonnegative(),
    next: z.int().nonnegative(),
    total: z.int().nonnegative(),
    oversized: z.boolean(),
    items: z.array(
      z.strictObject({
        caller: procedureIdentitySchema,
        callees: z.array(z.string()),
        references: z.array(compactEdgeSchema),
      }),
    ),
  }),
} as const satisfies Record<HopperBridgeMethod, z.ZodType>;

export type HopperBridgeReplyContracts = typeof hopperReplySchemas;
export type HopperReplyMethod = keyof HopperBridgeReplyContracts;
export type HopperReply<M extends HopperReplyMethod> = z.output<
  (typeof hopperReplySchemas)[M]
>;

export const hopperReplyJson = (
  reply: HopperReply<HopperReplyMethod> | JsonValue,
): JsonValue => reply as JsonValue;

export type HopperReplyContracts = Readonly<Record<string, z.ZodType>>;

export type ValueKeepingContracts<Contracts extends HopperReplyContracts> = {
  readonly [M in keyof Contracts]: [z.input<Contracts[M]>] extends [
    z.output<Contracts[M]>,
  ]
    ? Contracts[M]
    : never;
};

hopperReplySchemas satisfies ValueKeepingContracts<HopperBridgeReplyContracts>;

export type HopperContractReply<
  Contracts extends HopperReplyContracts,
  M extends keyof Contracts,
> = z.output<Contracts[M]>;

export class HopperReplyContractError extends AnalysisOutputError {
  constructor(
    operation: string,
    readonly method: string,
    readonly reply: JsonValue,
    cause: z.ZodError,
  ) {
    super(
      operation,
      `Hopper bridge output did not match the ${method} contract`,
      {
        cause,
        diagnostics: outputContractDiagnostics(cause, reply),
      },
    );
  }
}

export const parseHopperReply = <
  Contracts extends HopperReplyContracts,
  M extends keyof Contracts & string,
>(
  contracts: Contracts & ValueKeepingContracts<Contracts>,
  method: M,
  value: JsonValue,
  operation: string,
): Result<HopperContractReply<Contracts, M>, HopperReplyContractError> => {
  const parsed = contracts[method]!.safeParse(value);
  return parsed.success
    ? ok(value as HopperContractReply<Contracts, M>)
    : err(new HopperReplyContractError(operation, method, value, parsed.error));
};

export const parseHopperShutdownReply = (
  method: "shutdown" | "shutdown_document",
  value: JsonValue,
): Result<
  "confirmed" | "cleanup_required" | "unconfirmed",
  AnalysisOutputError
> => {
  const reply = parseHopperReply(hopperReplySchemas, method, value, method);
  if (!reply.ok) return reply;
  const { analysis_stopped, document_closed, document_retained } = reply.value;
  if (reply.value.cleanup_required === true) return ok("cleanup_required");
  return ok(
    (analysis_stopped && document_closed) ||
      (!document_closed && document_retained === true)
      ? "confirmed"
      : "unconfirmed",
  );
};

export interface HopperServerInfo {
  readonly name: string;
  readonly version: string;
  readonly processId: number;
  readonly maxRequestBytes: number;
}

export const parseHopperServerInfo = (
  value: JsonValue,
  expectedRunId: string,
): Result<HopperServerInfo, HopperProtocolError> => {
  const reply = parseHopperReply(hopperReplySchemas, "health", value, "health");
  if (!reply.ok || reply.value.run_id !== expectedRunId)
    return err(
      new HopperProtocolError(
        "Hopper bridge health result is invalid",
        reply.ok ? {} : { cause: reply.error },
      ),
    );
  return ok({
    name: reply.value.name,
    version: reply.value.version,
    processId: reply.value.process_id,
    maxRequestBytes:
      reply.value.max_request_bytes ?? DEFAULT_BRIDGE_MAX_REQUEST_BYTES,
  });
};
