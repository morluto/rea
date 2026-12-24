import { z } from "zod";

import type { ToolContract } from "./toolContractTypes.js";
import {
  MAX_NODE_TIMER_DELAY_MS,
  timerDurationMsSchema,
} from "../domain/analysisResourceLimits.js";
import { completeOrUnknownCoverageSchema } from "../domain/coverage.js";
import { evidenceSchema } from "../domain/evidence.js";
import { evidenceResultOf } from "./toolOutputSchemaPrimitives.js";
import { toolContractMetadata, toolEffects } from "./toolEffects.js";

const sessionId = z.string().uuid();
const initialCommandObservations = z
  .array(
    z.strictObject({
      argument: z.string().min(1),
      observation: evidenceSchema,
    }),
  )
  .describe(
    "Evidence for each initial command that completed inside this admission, in order; absent when no initial_commands ran.",
  );
const commandTimeoutMs = timerDurationMsSchema
  .exactOptional()
  .describe(
    `Per-call wall-clock deadline for one session command in milliseconds (range 1..${String(MAX_NODE_TIMER_DELAY_MS)}). Omitted uses debugger.command_deadline_ms, then its launch seed, then 120000. Applies on the next call and does not change the MCP client deadline.`,
  );

const commandResult = z.strictObject({
  completion_status: completeOrUnknownCoverageSchema,
  output_truncated: z.boolean(),
  command_error: z.boolean(),
});

export const RADARE2_DEBUG_SESSION_TOOL_CONTRACTS = [
  {
    name: "start_radare2_debug_session",
    ...toolContractMetadata(
      "start_radare2_debug_session",
      toolEffects({
        mutatesTarget: true,
        mutatesSession: true,
        writesFilesystem: true,
        launchesProcess: true,
        accessesNetwork: true,
        mayDiscardData: true,
        executesForeignCode: true,
        idempotent: false,
      }),
    ),
    kind: "native-provider",
    description:
      "Start a persistent Radare2 debug session with `-N -q0 -d` on one local executable artifact (on Linux, macOS and Windows; REA executes the target under radare2's debugger with dbg.exitkills=true). On macOS the radare2 binary itself must be signed by a development identity with debugging entitlements; an ad-hoc signed build cannot attach. Optional caller-selected `initial_commands` (at most 16, single-line, unrestricted like any session command) run once inside the same admission before the session is reported ready; if one fails, the session is closed and the start fails. A successful start returns each completed initial command's Evidence in initial_commands (argument and observation, in order). REA runs no analysis automatically — running `aaa` is the caller's choice via `initial_commands` or a later command; analysis coverage is whatever commands ran. Commands and loaded plugins can execute foreign code, mutate files, access the network, and read files outside the selected artifact; identities and contents of those external inputs are not bound to Evidence. In a shared MCP server, starting this session retires any active binary-analysis session; after session effects have settled, call open_binary before further analysis. Close an active Ghidra session explicitly first. The session lives in this REA MCP process and is not tied to an inferior or TTY.",
    inputSchema: z.strictObject({
      path: z.string().min(1),
      command_timeout_ms: commandTimeoutMs,
      initial_commands: z
        .array(
          z
            .string()
            .min(1)
            .regex(/^[^\r\n\u0000]+$/u, "A single command line is required"),
        )
        .max(16)
        .optional(),
    }),
    outputSchema: z.strictObject({ session_id: sessionId }).extend({
      initial_commands: initialCommandObservations.exactOptional(),
    }),
    examples: [
      {
        title: "Start Radare2 analysis session",
        input: { path: "/tmp/program" },
      },
    ],
  },
  {
    name: "radare2_debug_command",
    ...toolContractMetadata(
      "radare2_debug_command",
      toolEffects({
        mutatesTarget: true,
        mutatesSession: true,
        writesFilesystem: true,
        launchesProcess: true,
        accessesNetwork: true,
        mayDiscardData: true,
        executesForeignCode: true,
        idempotent: false,
      }),
    ),
    kind: "native-provider",
    description:
      "Execute one caller-selected command in a persistent Radare2 session. Returns raw NUL-frame output inline with Evidence; `parsed` carries a best-effort JSON projection when the output parses, and the raw output remains authoritative when it does not. For `aflj` and `izzj` listings, `summary` additionally carries a field-reduced projection (name/addr/size for `aflj`; string/vaddr/paddr/length for `izzj`) that saves tokens; the complete fields stay in `parsed` and the raw output. If the command exceeds the output or frame limit, `output_truncated` is true and `completion_status` is `unknown`; retained partial output is returned and the owned session is stopped. Commands can access local files, shell, network, plugins, and target state; effects depend on the command and loaded plugins. In a shared MCP server, this admitted command closes any active binary-analysis session; after its effects have settled, call open_binary before further analysis. Close an active Ghidra session explicitly first.",
    inputSchema: z.strictObject({
      session_id: sessionId,
      command: z
        .string()
        .min(1)
        .regex(/^[^\r\n\u0000]+$/u, "A single command line is required"),
      command_timeout_ms: commandTimeoutMs,
    }),
    outputSchema: evidenceResultOf(commandResult),
    examples: [
      {
        title: "Analyze and list functions as JSON",
        input: {
          session_id: "00000000-4000-4000-8000-000000000001",
          command: "aaa",
        },
      },
    ],
  },
  {
    name: "radare2_debug_session_status",
    ...toolContractMetadata(
      "radare2_debug_session_status",
      toolEffects({ mutatesSession: true }),
    ),
    kind: "native-provider",
    description:
      "Return observed lifecycle state, launch provenance, and bounded recent NUL-framed output for one Radare2 session; output_invalid_utf8 reports whether invalid UTF-8 has been observed in session frame bytes; recent output may contain replacement characters. recent_stderr is the bounded tail of stderr, including diagnostics emitted after startup, and starts with an ellipsis when earlier stderr was dropped.",
    inputSchema: z.strictObject({ session_id: sessionId }),
    outputSchema: z.strictObject({
      session_id: sessionId,
      state: z.enum(["ready", "closed"]),
      caller_selected_path: z.string(),
      resolved_path: z.string(),
      recent_output: z.array(z.string()),
      recent_stderr: z.string(),
      output_invalid_utf8: z.boolean(),
      protocol_error: z.string().nullable(),
    }),
    examples: [
      {
        title: "Check Radare2 session",
        input: { session_id: "00000000-4000-4000-8000-000000000001" },
      },
    ],
  },
  {
    name: "close_radare2_debug_session",
    ...toolContractMetadata(
      "close_radare2_debug_session",
      toolEffects({
        mutatesSession: true,
        launchesProcess: true,
        executesForeignCode: true,
      }),
    ),
    kind: "native-provider",
    description:
      "Close one Radare2 session by asking it to quit and stopping the owned process; if the stop cannot be verified the session is retained for retry. In a shared MCP server, this admitted close retires any active binary-analysis session; after session effects have settled, call open_binary before further analysis. Close an active Ghidra session explicitly first.",
    inputSchema: z.strictObject({ session_id: sessionId }),
    outputSchema: z.strictObject({ closed: z.literal(true) }),
    examples: [
      {
        title: "Close Radare2 session",
        input: { session_id: "00000000-4000-4000-8000-000000000001" },
      },
    ],
  },
] as const satisfies readonly ToolContract[];
