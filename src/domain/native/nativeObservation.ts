import type { NativeObservationOperation } from "./nativeOperations.js";
import { invalidNativeOutput } from "./nativeProviderOutput.js";
import { z } from "zod";
import { procedureIdentitySchema } from "./procedureInfo.js";
import { AnalysisOutputError } from "../analysisErrorCore.js";
import type { JsonValue } from "../jsonValue.js";
import { err, ok, type Result } from "../result.js";
import { nativeCallGraphSchema } from "./nativeCallGraph.js";

/** Exact containing-procedure outcome; valid absence is distinct from unreadable output. */
export const containingProcedureResolutionSchema = z.discriminatedUnion(
  "found",
  [
    z.object({
      query_address: z.string(),
      found: z.literal(true),
      procedure: procedureIdentitySchema,
    }),
    z.object({
      query_address: z.string(),
      found: z.literal(false),
      procedure: z.null(),
      reason: z.enum(["outside_segments", "not_in_procedure"]),
    }),
  ],
);
export type ContainingProcedureResolution = z.infer<
  typeof containingProcedureResolutionSchema
>;

/** A trace can retain a reference when its provider cannot resolve ownership. */
export const traceContainingProcedureSchema = z.union([
  containingProcedureResolutionSchema,
  z.strictObject({
    query_address: z.string(),
    status: z.literal("unavailable"),
    provider_id: z.string(),
    reason: z.string(),
  }),
]);
export type TraceContainingProcedure = z.infer<
  typeof traceContainingProcedureSchema
>;

/** Validate provider procedure facts before a workflow interprets absence. */
export const parseContainingProcedureResolution = (
  value: JsonValue,
): Result<ContainingProcedureResolution, AnalysisOutputError> => {
  const parsed = containingProcedureResolutionSchema.safeParse(value);
  return parsed.success
    ? ok(parsed.data)
    : err(
        new AnalysisOutputError(
          "resolve_containing_procedure",
          "expected a containing-procedure resolution",
          { cause: parsed.error },
        ),
      );
};

export const nativeAddressListSchema = z.array(z.string());
export const nativeObservationSourceSchemas = {
  procedure_address: z.string(),
  procedure_callees: nativeAddressListSchema,
  procedure_callers: nativeAddressListSchema,
  xrefs: nativeAddressListSchema,
  resolve_containing_procedure: containingProcedureResolutionSchema,
  get_call_graph: nativeCallGraphSchema,
};
export type NativeObservation = {
  [Operation in NativeObservationOperation]: {
    operation: Operation;
    result: z.output<(typeof nativeObservationSourceSchemas)[Operation]>;
  };
}[NativeObservationOperation];

/** Parse the provider callee/caller address array. */
export const parseRelatedAddresses = (
  value: JsonValue,
  relation: "callees" | "callers",
  operation = relation === "callees"
    ? "procedure_callees"
    : "procedure_callers",
): Result<readonly string[], AnalysisOutputError> => {
  const parsed = z.array(z.string()).safeParse(value);
  return parsed.success
    ? ok(parsed.data)
    : invalidNativeOutput(operation, `${relation} list`, parsed.error);
};
