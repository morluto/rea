import {
  fridaCapturePolicySchema,
  fridaCapturePolicyInputSchema,
} from "../domain/fridaCapturePolicy.js";
import { z } from "zod";

import {
  absoluteLocalPathStringSchema,
  localPathStringSchema,
} from "../domain/localPath.js";
import type { ToolContract } from "./toolContractTypes.js";
import { evidenceResultOf } from "./toolOutputSchemaPrimitives.js";
import { analysisDetailOutputSchemaOf } from "./analysisDetail.js";
import {
  toolContractMetadata,
  evidenceEffects,
  toolEffects,
} from "./toolEffects.js";
import {
  FRIDA_REMOTE_ADDRESS_CHARSET,
  isValidFridaRemoteAddress,
} from "../domain/fridaRemoteAddress.js";
import {
  fridaSessionObservationSchema,
  fridaSessionStatusInputSchema,
  fridaSessionStatusSchema,
} from "../domain/fridaSessionStatus.js";
import { fridaSessionStatusSummaryViewResultSchema } from "../domain/analysisView/summarySchemas/fridaSessionStatusSummarySchema.js";
import {
  fridaDeviceListSchema,
  fridaProcessListSchema,
} from "../domain/fridaDiscovery.js";

const remoteAddressMessage =
  "Expected a Frida host address, optionally followed by a port";

const remoteConnection = z.strictObject({
  address: z
    .string()
    .min(1)
    .max(2048)
    .regex(FRIDA_REMOTE_ADDRESS_CHARSET, remoteAddressMessage)
    .refine(isValidFridaRemoteAddress, { message: remoteAddressMessage }),
  token: z.string().min(1).optional(),
  certificate: z.string().min(1).optional(),
  origin: z.string().min(1).optional(),
  keepalive_interval: z
    .int()
    .positive()
    .describe("Remote keepalive interval in seconds")
    .optional(),
});

const deviceSelector = z.strictObject({
  device_id: z.string().min(1).optional(),
  remote: remoteConnection.optional(),
});

const exclusiveDeviceSelector = <Schema extends z.ZodTypeAny>(schema: Schema) =>
  schema.refine(
    (value) =>
      !(
        typeof value === "object" &&
        value !== null &&
        "device_id" in value &&
        "remote" in value &&
        value.device_id !== undefined &&
        value.remote !== undefined
      ),
    "Choose either device_id or remote, not both",
  );

const sessionId = z.string().uuid();

const scriptOutput = z.strictObject({
  capture_limits: fridaCapturePolicySchema.optional(),
  script_id: z.string().uuid(),
  source_kind: z.enum(["inline", "file"]),
  source_path: z.string().nullable(),
  source_sha256: z.string().regex(/^[a-f0-9]{64}$/u),
  messages: z.array(z.unknown()),
  messages_truncated: z.boolean(),
});

const FRIDA_DEVICE_RULE =
  "Give at most one of device_id and remote; omit both to use the local device.";
const FRIDA_MODE_RULE =
  "mode attach requires pid and rejects program and argv; mode spawn requires program and rejects pid.";
const FRIDA_SOURCE_RULE =
  "source_kind inline requires source and rejects path; source_kind file requires path and rejects source.";
const FRIDA_INSTRUMENT_RULES = `${FRIDA_DEVICE_RULE} ${FRIDA_MODE_RULE} ${FRIDA_SOURCE_RULE}`;

export const FRIDA_TOOL_CONTRACTS = [
  {
    name: "list_frida_devices",
    cli: true,
    ...toolContractMetadata(
      "list_frida_devices",
      toolEffects({ launchesProcess: true, accessesNetwork: true }),
    ),
    kind: "native-provider",
    description:
      "List Frida devices currently available to this host and the installed Frida binding version (null when unknown). system_parameters reports OS, platform, architecture and access level for this computer and for the one device_id or remote endpoint you select; other devices are not_queried because asking connects to them. A debug stub is never queried, because connecting can pause its target. Remote authentication options are used for this call only and are never returned or recorded.",
    inputSchema: exclusiveDeviceSelector(deviceSelector).describe(
      "Give at most one of device_id and remote. Either one connects to that device to read its system parameters.",
    ),
    outputSchema: fridaDeviceListSchema,
    examples: [{ title: "List Frida devices", input: {} }],
  },
  {
    name: "list_frida_processes",
    cli: true,
    ...toolContractMetadata(
      "list_frida_processes",
      toolEffects({
        launchesProcess: true,
        accessesNetwork: true,
      }),
    ),
    kind: "native-provider",
    description:
      "List processes observed on a selected Frida device or caller-supplied remote endpoint. A remote connection is closed after discovery; authentication values are never returned or recorded.",
    inputSchema: exclusiveDeviceSelector(
      deviceSelector.extend({
        limit: z
          .int()
          .positive()
          .optional()
          .describe("Maximum number of processes to return"),
        offset: z
          .int()
          .nonnegative()
          .optional()
          .describe("Zero-based starting index in PID order; defaults to 0"),
      }),
    )
      .refine(
        (value) => value.device_id !== undefined || value.remote !== undefined,
        "Select a device_id or a remote endpoint",
      )
      .describe(
        'Provide exactly one of device_id or remote. device_id selects a device (use "local" for this host); remote requires an address.',
      ),
    outputSchema: fridaProcessListSchema,
    examples: [
      {
        title: "List local Frida processes",
        input: { device_id: "local" },
      },
    ],
  },
  {
    name: "start_frida_session",
    ...toolContractMetadata(
      "start_frida_session",
      toolEffects({
        mutatesTarget: true,
        mutatesSession: true,
        launchesProcess: true,
        accessesNetwork: true,
        idempotent: false,
      }),
    ),
    kind: "native-provider",
    description:
      "Attach Frida to one selected process or spawn one selected target. Spawned targets remain paused until resume_frida_session, allowing scripts to load before execution. Closing a session detaches instrumentation; it does not kill the target.",
    inputSchema: z
      .strictObject({
        mode: z.enum(["attach", "spawn"]),
        capture_limits: fridaCapturePolicyInputSchema.optional(),
        ...deviceSelector.shape,
        pid: z.int().positive().optional(),
        program: localPathStringSchema.optional(),
        argv: z.array(z.string()).optional(),
      })
      .refine(
        (value) =>
          ((value.mode === "attach" &&
            value.pid !== undefined &&
            value.program === undefined &&
            value.argv === undefined) ||
            (value.mode === "spawn" &&
              value.program !== undefined &&
              value.pid === undefined)) &&
          !(value.device_id !== undefined && value.remote !== undefined),
        `${FRIDA_DEVICE_RULE} ${FRIDA_MODE_RULE}`,
      )
      .describe(`${FRIDA_DEVICE_RULE} ${FRIDA_MODE_RULE}`),
    outputSchema: fridaSessionObservationSchema,
    examples: [
      {
        title: "Attach to a process",
        input: { mode: "attach", device_id: "local", pid: 1234 },
      },
    ],
  },
  {
    name: "load_frida_script",
    ...toolContractMetadata(
      "load_frida_script",
      toolEffects({
        mutatesTarget: true,
        mutatesSession: true,
        launchesProcess: true,
        accessesNetwork: true,
        executesForeignCode: true,
        idempotent: false,
      }),
    ),
    kind: "native-provider",
    description:
      "Load caller-supplied JavaScript into a Frida session. Scripts can read or change target memory and behavior and can access the target process's capabilities. Messages and script errors are returned inline as Evidence; source content is not persisted.",
    inputSchema: z
      .strictObject({
        session_id: sessionId,
        source_kind: z.enum(["inline", "file"]),
        source: z.string().optional(),
        path: absoluteLocalPathStringSchema
          .describe("Absolute local JavaScript source file to load")
          .optional(),
      })
      .refine(
        (value) =>
          (value.source_kind === "inline" &&
            value.source !== undefined &&
            value.path === undefined) ||
          (value.source_kind === "file" &&
            value.path !== undefined &&
            value.source === undefined),
        FRIDA_SOURCE_RULE,
      )
      .describe(FRIDA_SOURCE_RULE),
    outputSchema: evidenceResultOf(scriptOutput),
    examples: [
      {
        title: "Load an inline Frida script",
        input: {
          session_id: "00000000-0000-4000-8000-000000000001",
          source_kind: "inline",
          source: "send(Process.id);",
        },
      },
    ],
  },
  {
    name: "resume_frida_session",
    ...toolContractMetadata(
      "resume_frida_session",
      toolEffects({
        mutatesTarget: true,
        mutatesSession: true,
        launchesProcess: true,
        accessesNetwork: true,
        executesForeignCode: true,
        idempotent: false,
      }),
    ),
    kind: "native-provider",
    description:
      "Resume the process created by a paused Frida spawn session. Attached processes are already running and cannot be resumed through this operation.",
    inputSchema: z.strictObject({ session_id: sessionId }),
    outputSchema: z.strictObject({ state: z.literal("running") }),
    examples: [
      {
        title: "Resume an instrumented process",
        input: { session_id: "00000000-0000-4000-8000-000000000001" },
      },
    ],
  },
  {
    name: "unload_frida_script",
    ...toolContractMetadata(
      "unload_frida_script",
      toolEffects({
        mutatesTarget: true,
        mutatesSession: true,
        launchesProcess: true,
        accessesNetwork: true,
        idempotent: false,
      }),
    ),
    kind: "native-provider",
    description:
      "Unload one caller-selected Frida script from a live session. This removes that script's instrumentation from the target.",
    inputSchema: z.strictObject({
      session_id: sessionId,
      script_id: z.string().uuid(),
    }),
    outputSchema: z.strictObject({ unloaded: z.literal(true) }),
    examples: [
      {
        title: "Unload a script",
        input: {
          session_id: "00000000-0000-4000-8000-000000000001",
          script_id: "00000000-0000-4000-8000-000000000002",
        },
      },
    ],
  },
  {
    name: "frida_session_status",
    ...toolContractMetadata("frida_session_status", evidenceEffects),
    kind: "native-provider",
    description:
      "Read observed Frida session state on each call. Omitted detail returns queued script messages and capture truncation within the agent result budget, else the retained summary. detail=summary retains the complete observation in this session and returns identity, state, scripts, retained message count and truncation without payloads. Export the complete parent with export_evidence_bundle; retained summaries are historical and never refresh live state.",
    inputSchema: fridaSessionStatusInputSchema,
    outputSchema: analysisDetailOutputSchemaOf(
      fridaSessionStatusSchema,
      fridaSessionStatusSummaryViewResultSchema,
    ),
    examples: [
      {
        title: "Check Frida session",
        input: { session_id: "00000000-0000-4000-8000-000000000001" },
      },
    ],
  },
  {
    name: "close_frida_session",
    ...toolContractMetadata(
      "close_frida_session",
      toolEffects({
        mutatesTarget: true,
        mutatesSession: true,
        launchesProcess: true,
        accessesNetwork: true,
        executesForeignCode: true,
        idempotent: false,
      }),
    ),
    kind: "native-provider",
    description:
      "Unload session scripts and attempt to detach REA's Frida session. Then resume a still-paused spawned process if script cleanup or session detach confirms instrumentation was released. Cleanup failures are reported. REA never kills the target; its final state is reported as unknown.",
    inputSchema: z.strictObject({ session_id: sessionId }),
    outputSchema: z.strictObject({ target_state: z.literal("unknown") }),
    examples: [
      {
        title: "Close Frida session",
        input: { session_id: "00000000-0000-4000-8000-000000000001" },
      },
    ],
  },
  {
    name: "instrument_with_frida",
    cli: true,
    ...toolContractMetadata(
      "instrument_with_frida",
      toolEffects({
        mutatesTarget: true,
        mutatesSession: true,
        launchesProcess: true,
        accessesNetwork: true,
        executesForeignCode: true,
        idempotent: false,
      }),
    ),
    kind: "native-provider",
    description:
      "Run caller-authored Frida JavaScript against a selected process for one observation window, then detach. Scripts can read/change target memory and behavior and use the process's capabilities. CLI and MCP share this ephemeral workflow; use start_frida_session/load_frida_script for a persistent session. Remote authentication is call-local and excluded from Evidence. Detachment does not establish target termination.",
    inputSchema: z
      .strictObject({
        mode: z.enum(["attach", "spawn"]),
        capture_limits: fridaCapturePolicyInputSchema.optional(),
        ...deviceSelector.shape,
        pid: z.int().positive().optional(),
        program: localPathStringSchema.optional(),
        argv: z.array(z.string()).optional(),
        source_kind: z.enum(["inline", "file"]),
        source: z.string().optional(),
        path: absoluteLocalPathStringSchema
          .describe("Absolute local JavaScript source file to load")
          .optional(),
        duration_ms: z.int().min(0).max(60_000).default(1_000),
      })
      .refine(
        (value) =>
          !(value.device_id !== undefined && value.remote !== undefined) &&
          ((value.mode === "attach" &&
            value.pid !== undefined &&
            value.program === undefined &&
            value.argv === undefined) ||
            (value.mode === "spawn" &&
              value.program !== undefined &&
              value.pid === undefined)) &&
          ((value.source_kind === "inline" &&
            value.source !== undefined &&
            value.path === undefined) ||
            (value.source_kind === "file" &&
              value.path !== undefined &&
              value.source === undefined)),
        FRIDA_INSTRUMENT_RULES,
      )
      .describe(FRIDA_INSTRUMENT_RULES),
    outputSchema: evidenceResultOf(
      fridaSessionStatusSchema.extend({
        source_kind: z.enum(["inline", "file"]),
        source_path: z.string().nullable(),
        source_sha256: z.string().regex(/^[a-f0-9]{64}$/u),
        cleanup_error: z.string().nullable(),
      }),
    ),
    examples: [
      {
        title: "Instrument a selected process briefly",
        input: {
          mode: "attach",
          device_id: "local",
          pid: 1234,
          source_kind: "inline",
          source: "send(Process.id);",
          duration_ms: 1_000,
        },
      },
    ],
  },
] as const satisfies readonly ToolContract[];
