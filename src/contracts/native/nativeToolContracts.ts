import { requireOutputSchema } from "../toolOutputSchemaPrimitives.js";
import { z } from "zod";
import { nativeCallObservationInputSchema } from "../../domain/native/nativeCallObservation.js";
import {
  nativeUiObservationInputSchema,
  nativeUiScenarioInputSchema,
} from "../../domain/native/nativeUiObservation.js";
import { windowsProcessSamplingInputSchema } from "../../domain/native/windowsProcessSampling.js";

import type { ToolContract } from "../toolContractTypes.js";
import { nativeOutputSchemas } from "../toolOutputSchemaGroups.js";
import { jsonValueSchema } from "../../domain/jsonValue.js";
import { localPathStringSchema } from "../../domain/localPath.js";
import type { EffectAudit } from "../toolEffects.js";
import {
  evidenceEffects,
  toolContractMetadata,
  nativeEvidenceEffects,
  toolEffects,
} from "../toolEffects.js";
import { analysisDetailSchema } from "../analysisDetail.js";
import { nativeCommandTimeoutField } from "../../domain/native/nativeDeadlines.js";

const examples: Readonly<Record<string, Readonly<Record<string, unknown>>>> = {
  inspect_macho: {},
  inspect_signature: {},
  inspect_plist: {},
  list_architectures: {},
  observe_native_ui: { pid: 123, window_id: 456 },
  capture_native_ui_scenario: {
    pid: 123,
    window_id: 456,
    steps: [{ kind: "wait", milliseconds: 100 }],
  },
  sample_windows_process: {
    pid: 123,
    duration_ms: 2000,
    interval_ms: 250,
  },
  demangle_swift: { symbols: ["$s4Test3fooyyF"] },
  observe_native_calls: {
    breakpoints: [
      {
        kind: "objc-method",
        class_name: "NSURLSession",
        selector: "dataTaskWithRequest:completionHandler:",
      },
      { kind: "function", name: "open", module: "libsystem_kernel.dylib" },
    ],
    arguments: ["--help"],
    duration_ms: 5000,
    backtrace_frames: 4,
  },
};

const native = <
  Name extends keyof typeof nativeOutputSchemas,
  Shape extends z.ZodRawShape,
  Config extends z.core.$ZodObjectConfig,
>(
  name: Name,
  audit: EffectAudit,
  description: string,
  inputSchema: z.ZodObject<Shape, Config>,
  retainedSummary?: ToolContract["retainedSummary"],
) => {
  const outputSchema = requireOutputSchema(nativeOutputSchemas, name);
  const strictInputSchema = inputSchema.strict();
  return {
    name,
    ...toolContractMetadata(name, audit),
    description,
    kind: "native-provider",
    cli: true,
    availability: "active-target",
    ...(retainedSummary === undefined ? {} : { retainedSummary }),
    inputSchema: strictInputSchema,
    outputSchema,
    examples: [
      {
        title: `Example ${name.replaceAll("_", " ")} request`,
        input: z
          .record(z.string(), jsonValueSchema)
          .parse(examples[name] ?? {}),
      },
    ],
  } satisfies ToolContract<Name, typeof strictInputSchema, typeof outputSchema>;
};

export const swiftSymbolsSchema = z.array(
  z
    .string()
    .min(1)
    .regex(/^[^\n]*$/u, "Each Swift symbol must be one line.")
    .regex(/^[^\x00]*$/u, "Swift symbols cannot contain NUL."),
);

export const NATIVE_UI_TOOL_CONTRACTS = [
  native(
    "observe_native_ui",
    toolEffects({
      mutatesSession: true,
      launchesProcess: true,
      writesFilesystem: true,
    }),
    "Observe one already-running native app window by PID/window ID, bound to the active Mach-O (macOS) or PE (Windows) target. Returns a bounded accessibility tree (macOS AX or Windows UI Automation) and selected-window screenshot; screenshot or accessibility must be enabled. Permission denial does not broaden capture or launch the target. native_ui_deadline_ms sets this call's deadline independently of output and wait-step limits. Use capture_native_ui_scenario to interact.",
    nativeUiObservationInputSchema,
  ),
  native(
    "capture_native_ui_scenario",
    toolEffects({
      writesFilesystem: true,
      mutatesTarget: true,
      mutatesSession: true,
      launchesProcess: true,
      accessesNetwork: true,
      changesUiState: true,
      mayDiscardData: true,
      executesForeignCode: true,
      idempotent: false,
    }),
    "Interact with one exact native app window on macOS (Mach-O, AX actions) or Windows (PE, UI Automation patterns) through selected-element click, scroll, text-value entry and bounded waits, with no global event injection. Returns ordered before/after captures and per-step failures; screenshot or accessibility must be enabled. Actions may change app data, network activity and persistent state; REA leaves that state in place. native_ui_deadline_ms controls the scenario deadline, independently of output allowance and wait-step caps. Use observe_native_ui for observation only.",
    nativeUiScenarioInputSchema,
  ),
] as const satisfies readonly ToolContract[];

export const NATIVE_MACOS_TOOL_CONTRACTS = [
  native(
    "observe_native_calls",
    toolEffects({
      mutatesSession: true,
      writesFilesystem: true,
      launchesProcess: true,
      accessesNetwork: true,
      changesUiState: true,
      executesForeignCode: true,
      idempotent: false,
    }),
    "Launch the active Mach-O under LLDB and record selected function/Objective-C method entries; the owned process is killed at max_events or duration_ms. Target execution uses the caller's permissions and may write files, show UI or use network. Hits auto-continue; REA evaluates no expressions and attaches to no other process. Returns addresses, thread/module/symbol, raw argument registers, selector/receiver facts, optional frames, stdout/stderr and limitations. Hardened-runtime targets need get-task-allow. Set capture_limits before launch; later changes cannot recover omitted observations.",
    nativeCallObservationInputSchema,
  ),
  native(
    "inspect_macho",
    { ...nativeEvidenceEffects, writesFilesystem: true },
    "Inspect Mach-O slices, load commands, linkage, build metadata, segments/sections and permissions without launching Hopper. Returns command provenance and explicit coverage; segment and section file offsets are slice-relative, so add selected_architecture.container_file_offset for an input-file offset. Omitted detail returns complete Evidence inline when it fits the agent result budget. Above it, a retaining MCP session that offers inspect_analysis_view returns the retained summary when it fits and can be retained; if the summary exceeds the budget or cannot be retained, the call returns resource_constraint with details.reported_limits.agent_budget.next to page the retained record. For larger CLI results, delivery includes a summary when it fits. Page a saved result with delivery.next or follow delivery.rerun when no copy was saved. Other MCP sessions return complete Evidence within the transport limit. detail complete requests full inline Evidence within that limit. detail summary retains complete Evidence for inspect_analysis_view kind macho rather than delivering large symbol lists inline. native_command_timeout_ms bounds each Xcode command, independently of output admission.",
    z.object({
      detail: analysisDetailSchema
        .unwrap()
        .optional()
        .describe(
          "Omitted detail returns complete inspection Evidence inline when it fits the agent result budget. Above it, a retaining MCP session that offers inspect_analysis_view returns the retained summary when it fits and can be retained; if the summary exceeds the budget or cannot be retained, the call returns resource_constraint with details.reported_limits.agent_budget.next to page the retained record. Other MCP sessions return complete Evidence within the transport limit. complete returns the complete inspection Evidence. summary retains that complete Evidence in this session and returns its inspect_analysis_view summary; use normalized_result.parent_evidence_id for macho pages.",
        ),
      native_command_timeout_ms: nativeCommandTimeoutField,
    }),
    { evidenceParameters: "omit-detail" },
  ),
  native(
    "inspect_signature",
    { ...nativeEvidenceEffects, writesFilesystem: true },
    "Inspect the selected Mach-O slice's signing identity, hashes, authorities, requirement, entitlements (with derived CarPlay categories, including video) and hardened-runtime state from a digest-verified snapshot. Other slices are checked for unsigned state with separate metadata coverage. Returns command provenance; native_command_timeout_ms bounds each codesign command independently of output admission.",
    z.object({
      native_command_timeout_ms: nativeCommandTimeoutField,
    }),
  ),
  native(
    "inspect_plist",
    { ...nativeEvidenceEffects, writesFilesystem: true },
    "Parse Info.plist from an open binary or bundle-resource session, or select path within that session. Use open_binary or open_bundle_resources first. Returns normalized JSON from a private temporary copy of the selected plist, with its bundle metadata and any CarPlay scene declaration. native_command_timeout_ms bounds each file/plutil command independently of input, decode and nesting limits. XML requires plutil validation and may be refused at a shallower depth.",
    z.object({
      path: localPathStringSchema
        .optional()
        .describe(
          "Optional plist selection for an already open binary or bundle-resource session; this does not open a session.",
        ),
      native_command_timeout_ms: nativeCommandTimeoutField,
    }),
  ),
  native(
    "list_architectures",
    nativeEvidenceEffects,
    "List thin/universal Mach-O slices with file offsets, sizes, alignment, coverage and native-tool provenance. native_command_timeout_ms bounds lipo, independently of output admission.",
    z.object({
      native_command_timeout_ms: nativeCommandTimeoutField,
    }),
  ),
  native(
    "demangle_swift",
    nativeEvidenceEffects,
    "Demangle an ordered list of single-line Swift symbols without Hopper. Returns demangled, unchanged or invalid for every input; invalid entries do not discard valid companions. native_command_timeout_ms bounds swift-demangle, independently of output admission.",
    z.object({
      symbols: swiftSymbolsSchema,
      native_command_timeout_ms: nativeCommandTimeoutField,
    }),
  ),
] as const satisfies readonly ToolContract[];

export const NATIVE_WINDOWS_TOOL_CONTRACTS = [
  native(
    "sample_windows_process",
    nativeEvidenceEffects,
    "Sample one already-running Windows process read-only by PID, bound to the active PE executable target (verifying live MEM_IMAGE backing-file identity and SHA-256). Measures private/working-set memory, process and per-thread CPU deltas (Toolhelp + GetThreadTimes + GetThreadDescription), handle and GDI/USER object counts, thread-pool peak-to-final settle behavior, and start/end loaded module deltas classified into system, target-directory, and third-party DLLs. Starts no target process, injects no code, and fails closed on access-denied PIDs.",
    windowsProcessSamplingInputSchema,
  ),
] as const satisfies readonly ToolContract[];

export const NATIVE_TOOL_CONTRACTS = [
  ...NATIVE_UI_TOOL_CONTRACTS,
  ...NATIVE_WINDOWS_TOOL_CONTRACTS,
  ...NATIVE_MACOS_TOOL_CONTRACTS,
] as const satisfies readonly ToolContract[];

export type NativeToolName = (typeof NATIVE_TOOL_CONTRACTS)[number]["name"];
export type NativeUiToolName =
  (typeof NATIVE_UI_TOOL_CONTRACTS)[number]["name"];
export type NativeMacOSToolName =
  (typeof NATIVE_MACOS_TOOL_CONTRACTS)[number]["name"];
