import { z } from "zod";
import { knownCoverageStatusSchema } from "../coverage.js";
import {
  nativeCallCaptureLimitsInputSchema,
  nativeCallCaptureLimitsSchema,
} from "./nativeCallCaptureLimits.js";
import { jsonRecordSchema } from "../jsonRecord.js";
import { localPathStringSchema } from "../localPath.js";

const hexSchema = z.string().regex(/^0x[0-9a-f]+$/u);
const nativeString = z
  .string()
  .regex(
    /^[^\x00]*$/u,
    "Native launch and breakpoint strings cannot contain NUL",
  );
const objcName = nativeString
  .min(1)
  .regex(/^[^\s\x5b\x5d]+$/u, "Use the bare name without spaces or brackets");

const functionBreakpoint = {
  kind: z.literal("function"),
  name: nativeString
    .min(1)
    .describe(
      "Exact LLDB runtime symbol name, such as `open`, a C++ or mangled Swift symbol, or `-[NSString length]`. On Darwin, pass an inspect_macho export or import `runtime_name` (`main`), not its symbol-table `name` (`_main`); REA preserves the selected name without translating it.",
    ),
};

const objcMethodBreakpoint = {
  kind: z.literal("objc-method"),
  selector: objcName.describe(
    "Selector such as `dataTaskWithRequest:completionHandler:`.",
  ),
};

export const nativeCallProcessOutcomeSchema = z.enum([
  "exited",
  "duration-elapsed",
  "event-limit",
  "stop-limit",
  "resource-limit",
]);

export const nativeCallBreakpointSchema = z.discriminatedUnion("kind", [
  z.strictObject({
    ...functionBreakpoint,
    module: nativeString
      .min(1)
      .optional()
      .describe(
        "Image file name that defines the symbol, such as `libsystem_kernel.dylib`; omit to match every image.",
      ),
  }),
  z.strictObject({
    ...objcMethodBreakpoint,
    class_name: objcName
      .optional()
      .describe("Implementing class; omit to match every class."),
    method_type: z.enum(["instance", "class", "any"]).default("any"),
  }),
]);

const environmentNameSchema = z
  .string()
  .min(1)
  .regex(/^[^=\x00]+$/u, "Environment names cannot contain '=' or NUL");
const environmentValueSchema = z
  .string()
  .regex(/^[^\x00]*$/u, "Environment values cannot contain NUL");
const nativeCallEnvironmentSchema = jsonRecordSchema(
  environmentValueSchema,
  environmentNameSchema,
);

export const nativeCallObservationInputSchema = z.strictObject({
  capture_limits: nativeCallCaptureLimitsInputSchema
    .optional()
    .describe(
      "Retention budgets for this observation. Omitted fields keep documented defaults. Select before launch; increasing them cannot recover an earlier observation. Limits do not extend duration_ms or max_events.",
    ),
  breakpoints: z.array(nativeCallBreakpointSchema).min(1),
  arguments: z.array(nativeString).default([]),
  environment: nativeCallEnvironmentSchema
    .default({})
    .describe("Overrides on top of the environment REA runs with."),
  working_directory: localPathStringSchema.optional(),
  duration_ms: z
    .int()
    .min(100)
    .max(600_000)
    .default(10_000)
    .describe(
      "Observation window; the process is killed if it is still running.",
    ),
  max_events: z
    .int()
    .min(1)
    .max(100_000)
    .default(1_000)
    .describe(
      "Stop observing and kill the process after this many recorded entries.",
    ),
  argument_registers: z
    .int()
    .min(0)
    .max(8)
    .default(4)
    .describe(
      "Integer argument registers to record per entry (arm64 has 8, x86_64 has 6).",
    ),
  backtrace_frames: z
    .int()
    .min(0)
    .max(64)
    .default(0)
    .describe("Caller frames to record per entry."),
});

export type NativeCallObservationInput = z.infer<
  typeof nativeCallObservationInputSchema
>;

export const nativeCodeLocationSchema = z.strictObject({
  load_address: hexSchema,
  file_address: hexSchema.nullable(),
  module: z.string().nullable(),
  module_path: z.string().nullable(),
  symbol: z.string().nullable(),
  source_location: z
    .strictObject({
      file_path: z.string().min(1).nullable(),
      line: z.number().int().positive().nullable(),
      column: z.number().int().positive().nullable(),
    })
    .nullable()
    .optional()
    .describe(
      "Compiler or debugger source attribution only; REA does not read or verify the named source-file bytes.",
    ),
});

export const nativeCallEventSchema = z.strictObject({
  sequence: z.int().nonnegative(),
  elapsed_ms: z.number().nonnegative(),
  thread_id: z.int().nonnegative(),
  breakpoint_index: z.int().nonnegative(),
  ...nativeCodeLocationSchema.shape,
  receiver_class: z.string().nullable(),
  selector: z.string().nullable(),
  registers: z.array(z.strictObject({ name: z.string(), value: hexSchema })),
  backtrace: z.array(nativeCodeLocationSchema),
});

export const nativeCapturedOutputSchema = z.strictObject({
  text: z.string(),
  bytes: z.int().nonnegative(),
  truncated: z.boolean(),
  complete: z.boolean(),
});

export const nativeCallObservationResultSchema = z.strictObject({
  capture_limits: nativeCallCaptureLimitsSchema.optional(),
  target: z.strictObject({
    path: z.string(),
    sha256: z.string().regex(/^[0-9a-f]{64}$/u),
    architecture: z.string(),
    arguments: z.array(z.string()),
    environment: nativeCallEnvironmentSchema,
    working_directory: z.string().nullable(),
    launch_identity: z.strictObject({
      loaded_image_sha256: z.null(),
      file_device: z.string().nullable(),
      file_inode: z.string().nullable(),
      selected_file_sha256: z
        .string()
        .regex(/^[0-9a-f]{64}$/u)
        .nullable(),
      module_path: z.string().nullable(),
      module_uuid: z.string().nullable(),
      stable: z.boolean(),
    }),
  }),
  debugger: z.strictObject({
    path: z.string(),
    sha256: z.string().regex(/^[0-9a-f]{64}$/u),
    version: z.string().nullable(),
  }),
  process: z.strictObject({
    pid: z.int().positive(),
    outcome: nativeCallProcessOutcomeSchema,
    exit_status: z.int().nullable(),
    exit_description: z.string().nullable(),
    terminated: z.boolean(),
    elapsed_ms: z.number().nonnegative(),
    stdout: nativeCapturedOutputSchema,
    stderr: nativeCapturedOutputSchema,
    other_stops: z.array(z.string()),
  }),
  breakpoints: z.array(
    z.strictObject({
      index: z.int().nonnegative(),
      request: z.discriminatedUnion("kind", [
        z.strictObject({
          ...functionBreakpoint,
          module: z.string().nullable(),
        }),
        z.strictObject({
          ...objcMethodBreakpoint,
          class_name: z.string().nullable(),
          method_type: z.enum(["instance", "class", "any"]),
        }),
      ]),
      location_count: z.int().nonnegative(),
      locations: z.array(nativeCodeLocationSchema),
    }),
  ),
  events: z.array(nativeCallEventSchema),
  coverage: z.strictObject({
    status: knownCoverageStatusSchema,
    event_limit_reached: z.boolean(),
    resource_limit_reached: z.boolean(),
    capture_limit: z.enum(["trace_bytes", "trace_frames"]).optional(),
    breakpoint_locations_truncated: z.boolean().optional(),
    unattributed_breakpoint_stops: z.int().positive().optional(),
    unresolved_breakpoints: z.array(z.int().nonnegative()),
  }),
  limitations: z.array(z.string()),
});

export type NativeCallObservationResult = z.infer<
  typeof nativeCallObservationResultSchema
>;
