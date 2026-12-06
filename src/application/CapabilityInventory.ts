import { PCAP_CAPTURE_UNSUPPORTED_HOST_REASON } from "../domain/pcap/pcapAnalysis.js";
import { toolSetupRemediation } from "../domain/toolSetupRemediation.js";
import { WABT_RELEASE_LINE } from "../domain/wasm/wasmArtifact.js";
import { DEFAULT_CALL_RELATIONSHIP_DIRECTION } from "../contracts/enhancedInputs.js";
import {
  FIRMWARE_OPERATION_ENGINES,
  FIRMWARE_TOOL_REQUIREMENTS,
} from "../contracts/firmware/firmwareToolRequirements.js";
import { CALL_RELATIONSHIP_TRAVERSALS } from "./CallRelationshipTraversal.js";
import { BINARY_OVERVIEW_SOURCES } from "./BinaryOverviewSources.js";
import { ADDRESS_CONTEXT_FACET_OPERATIONS } from "./AnalysisContextQueries.js";
import { NATIVE_DISPATCH_METADATA_SOURCES } from "./native/NativeDispatchMetadataInspection.js";
import { NATIVE_UI_ACTION_OPERATIONS } from "./native/NativeUiActionTrace.js";
import { NATIVE_CALL_ROUTE_SOURCES } from "./native/NativeCallRoutes.js";
import { z } from "zod";
import type { BinarySessionDetail } from "../contracts/sessionStatusContract.js";
import { sqliteDatabaseCapability } from "./sqlite/SqliteDatabaseCapability.js";
import type {
  OptionalProviderLoadFailures,
  OptionalProviderLoadFailure,
} from "../ports/OptionalObservationProviders.js";
import type {
  CommandProviderLaunchFailures,
  ReverseEngineeringOperation,
} from "./reverse/ReverseEngineeringService.js";

import {
  expandProviderCapabilities,
  providerCapabilitySet,
  toolAvailabilityInventory,
  toolAvailabilitySummaryInventory,
  TOOL_ANNOTATION_NAMES,
  TOOL_EFFECT_NAMES,
  type ToolAvailabilityInventory,
  type ToolAvailabilitySummaryInventory,
  type ToolAvailability,
  type ToolAvailabilityMode,
  type ToolUnavailabilityReason,
} from "../contracts/toolOutputSchemaPrimitives.js";
import {
  annotationsFromEffects,
  type ToolEffects,
} from "../contracts/toolEffects.js";
import type { ToolKind } from "../contracts/toolContractTypes.js";
import type {
  HostRestrictedFeature,
  ToolAvailabilityDeclaration,
} from "../contracts/toolAvailability.js";
import type { JsonValue } from "../domain/jsonValue.js";
import { isMachOFormat, isPeFormat } from "../domain/binaryTargetTypes.js";
import type {
  AnalysisOperation,
  ProviderAvailability,
} from "../ports/AnalysisProvider.js";
import type { JebAnalysisAvailability } from "../ports/jeb/JebAnalysisPort.js";
import { FRIDA_TOOL_CONTRACTS } from "../contracts/fridaToolContracts.js";
import { TOOL_CONTRACTS } from "../contracts/toolContracts.js";
import { compareUnicodeCodePoints } from "../domain/unicodeCodePointOrder.js";
import { analysisCleanupRetrySchema } from "../domain/analysisErrorRecovery.js";
import type { AnalysisProviderCandidateStatus } from "./binary/AnalysisProviderRegistry.js";
import { offeredOperationAlternatives } from "./OperationAlternatives.js";
import { admitTool, type SessionLane } from "./binary/sessionAdmission.js";

const FRIDA_OPERATION_NAMES: ReadonlySet<string> = new Set(
  FRIDA_TOOL_CONTRACTS.map(({ name }) => name),
);

const statusSchema = z.object({
  open: z.boolean(),
  cleanup_retry: analysisCleanupRetrySchema.optional(),
  session_kind: z.literal("bundle_resources").optional(),
  kind: z.enum(["executable", "database", "archive", "artifact"]).optional(),
  format: z.string().optional(),
  capabilities: z
    .array(providerCapabilitySet)
    .transform(expandProviderCapabilities),
  analysis_provider_selection_state: z
    .enum(["bound", "unbound", "selection_required"])
    .nullable()
    .optional(),
  analysis_provider_candidates: z
    .array(
      z.object({
        provider: z.object({ id: z.string().min(1) }),
        eligibility: z.enum(["eligible", "ineligible", "unevaluated"]),
        capabilities: z.array(providerCapabilitySet).optional(),
      }),
    )
    .optional(),
});

/** One eligible candidate and the operations it declared as available. */
type SelectionCandidate = {
  readonly providerId: string;
  readonly operations: ReadonlySet<string>;
};

/**
 * Deep-provider selection facts that change what an unavailable deep operation
 * means. A target admitted without a binding must not be reported as a missing
 * provider installation: the providers exist and the caller only has to choose.
 */
type SelectionContext = {
  readonly required: boolean;
  readonly eligible: readonly SelectionCandidate[];
};

type ToolAvailabilityReason = "available" | ToolUnavailabilityReason;

type ProviderDescriptor = ReturnType<typeof expandProviderCapabilities>[number];
type UnavailableDescriptor = Extract<ProviderDescriptor, { available: false }>;

export type AvailabilityPolicy = {
  /** Integrations this host cannot run, whatever their configuration. */
  readonly hostUnsupported?: Readonly<
    Partial<Record<HostRestrictedFeature, boolean>>
  >;
  readonly packetCaptureEnabled?: boolean;
  readonly signalRecordingEnabled?: boolean;
  readonly wasmArtifactEnabled?: boolean;
  readonly evmInterfaceEnabled?: boolean;
  /** Fresh owner observation of the selected required EVM limiter. */
  readonly evmLimiterAvailability?: ProviderAvailability;
  readonly processCaptureEnabled: boolean;
  readonly optionalProviderLoadFailures?: OptionalProviderLoadFailures;
  readonly commandProviderFailures?: CommandProviderLaunchFailures;
  readonly binaryLayoutEnabled?: boolean;
  readonly recordedCrashEnabled?: boolean;
  readonly firmwareInspectionEnabled?: boolean;
  readonly firmwareExtractionEnabled?: boolean;
  readonly androidAnalysisAvailability?: ProviderAvailability;
  readonly adbAnalysisAvailability?: ProviderAvailability;
  readonly apktoolAnalysisAvailability?: ProviderAvailability;
  readonly jebAnalysisAvailability?: JebAnalysisAvailability;
  readonly javascriptRecoveryEnabled?: boolean;
  readonly webModuleResolutionEnabled?: boolean;
  readonly browserObservationEnabled?: boolean;
  readonly browserScenarioEnabled?: boolean;
  readonly electronObservationEnabled?: boolean;
  readonly electronAutomationEnabled?: boolean;
  readonly v8InspectorObservationEnabled?: boolean;
};

type AvailabilityFacts = {
  readonly defaultModeAvailable?: boolean;
  readonly modes?: readonly ToolAvailabilityMode[];
  /** Advertised operations the current provider offers for part of the question. */
  readonly alternatives?: readonly AnalysisOperation[];
};
type Availability = AvailabilityFacts &
  (
    | { readonly reason: "available"; readonly remediation: null }
    | {
        readonly reason: ToolUnavailabilityReason;
        readonly remediation: string | null;
      }
  );
/** Recovery when unavailable modes require different actions. */
export const MULTI_MODE_REMEDIATION =
  "No mode is currently advertised as available. Inspect each mode's missing operations and remediation.";
type AvailabilityContext = {
  readonly name: string;
  readonly kind: ToolKind;
  readonly declared: ToolAvailabilityDeclaration | undefined;
  readonly targetOpen: boolean;
  readonly lane: SessionLane;
  readonly targetKind:
    | "executable"
    | "database"
    | "archive"
    | "artifact"
    | undefined;
  readonly targetFormat: string | undefined;
  readonly descriptors: ReadonlyMap<string, ProviderDescriptor>;
  readonly policy: AvailabilityPolicy;
  readonly selection: SelectionContext;
  readonly isToolAdvertised: (name: string) => boolean;
};

type EnhancedContractName = Extract<
  (typeof TOOL_CONTRACTS)[number],
  { readonly kind: "enhanced" }
>["name"];
type RequiredCompositionSource =
  | AnalysisOperation
  | readonly AnalysisOperation[];
type CompositionSource =
  | RequiredCompositionSource
  | { readonly optional: AnalysisOperation };
// Parallel stages are flat: every member dispatches before any sibling outcome is selected.
type CompositionRequirements = readonly (
  | CompositionSource
  | { readonly parallel: readonly CompositionSource[] }
)[];
const stageSources = (
  stage: CompositionRequirements[number],
): readonly CompositionSource[] =>
  typeof stage !== "string" && "parallel" in stage ? stage.parallel : [stage];
const optionalSource = (
  source: CompositionSource,
): source is { readonly optional: AnalysisOperation } =>
  typeof source !== "string" && "optional" in source;
const sourceOperations = (
  source: CompositionSource,
): readonly AnalysisOperation[] =>
  typeof source === "string"
    ? [source]
    : optionalSource(source)
      ? [source.optional]
      : source;
type AvailabilityMode = {
  readonly name: string;
  readonly requirements: CompositionRequirements;
};
type ModeComposition = {
  readonly defaultMode?: string;
  readonly modes: readonly AvailabilityMode[];
};
type ProviderComposition = CompositionRequirements | ModeComposition;

const CALL_RELATIONSHIP_COMPOSITION: ModeComposition = {
  defaultMode: DEFAULT_CALL_RELATIONSHIP_DIRECTION,
  modes: Object.entries(CALL_RELATIONSHIP_TRAVERSALS).map(
    ([name, traversal]) => ({
      name,
      requirements: ["procedure_address", traversal.operation],
    }),
  ),
};

const NATIVE_UI_ACTION_COMPOSITION: ModeComposition = {
  modes: [
    {
      name: "authored_ui_dispatch",
      requirements: [
        NATIVE_UI_ACTION_OPERATIONS.interfaceBuilder,
        Object.values(NATIVE_DISPATCH_METADATA_SOURCES),
      ],
    },
    {
      name: "native_seed_call_trace",
      requirements: [
        Object.values(NATIVE_DISPATCH_METADATA_SOURCES),
        NATIVE_UI_ACTION_OPERATIONS.nativeSeed,
        Object.values(NATIVE_CALL_ROUTE_SOURCES),
      ],
    },
  ],
};

// Complete coverage is checked against canonical enhanced contracts, rather than
// allowing a newly registered workflow to silently look like a missing provider.
const ENHANCED_REQUIREMENTS: ReadonlyMap<string, ProviderComposition> = new Map(
  Object.entries({
    trace_native_values: ["analyze_function", "resolve_native_call_targets"],
    trace_native_ui_action: NATIVE_UI_ACTION_COMPOSITION,
    inspect_native_dispatch_metadata: [
      Object.values(NATIVE_DISPATCH_METADATA_SOURCES),
    ],
    get_objc_classes: [
      "list_names",
      { optional: "inspect_native_dispatch_metadata" },
    ],
    get_objc_protocols: ["list_names"],
    batch_decompile: [
      { optional: "procedure_address" },
      { optional: "address_name" },
      "procedure_pseudo_code",
    ],
    decompile_all: ["list_procedures", "procedure_pseudo_code"],
    get_call_graph: CALL_RELATIONSHIP_COMPOSITION,
    trace_call_path: CALL_RELATIONSHIP_COMPOSITION,
    analyze_swift_types: ["list_procedures", { optional: "list_names" }],
    // Names resolve from the name inventory, then the procedure lookup.
    find_xrefs_to_name: [
      ["list_names", "procedure_address"],
      { optional: "procedure_address" },
      "xrefs",
    ],
    binary_overview: [
      { optional: BINARY_OVERVIEW_SOURCES.aggregate },
      BINARY_OVERVIEW_SOURCES.document,
      {
        parallel: [
          { optional: "list_segments" },
          ...BINARY_OVERVIEW_SOURCES.inventories,
        ],
      },
    ],
    analyze_function: ["analyze_function"],
    inspect_native_api: ["analyze_function"],
    inspect_procedure_hardware_instructions: ["read_function_instructions"],
    trace_feature: [
      "search_strings",
      "search_procedures",
      "xrefs",
      { optional: "resolve_containing_procedure" },
    ],
  } satisfies Readonly<Record<EnhancedContractName, ProviderComposition>>),
);

/** Native contracts defined only for an active Mach-O executable. */
const MACHO_TARGET_OPERATIONS: ReadonlySet<string> = new Set([
  "inspect_signature",
  "inspect_macho",
  "list_architectures",
  "observe_native_calls",
]);
/** Native UI contracts defined for an active Mach-O (macOS) or PE (Windows) executable. */
const NATIVE_UI_TARGET_OPERATIONS: ReadonlySet<string> = new Set([
  "observe_native_ui",
  "capture_native_ui_scenario",
]);
/** Windows native runtime contracts defined only for an active PE executable. */
const WINDOWS_PE_TARGET_OPERATIONS: ReadonlySet<string> = new Set([
  "sample_windows_process",
]);

const NAVIGATION_CONTEXT_MODES = [
  {
    name: "current_selection",
    requirements: [
      "current_document",
      "current_address",
      "resolve_containing_procedure",
    ],
  },
  {
    name: "explicit_document",
    requirements: ["current_address", "resolve_containing_procedure"],
  },
] as const;

const ADDRESS_CONTEXT_EFFECT_COMPOSITION: ModeComposition = {
  modes: [
    {
      name: "explicit_document",
      requirements: [ADDRESS_CONTEXT_FACET_OPERATIONS],
    },
    {
      name: "provider_document",
      requirements: [
        ["current_document", "list_documents"],
        ADDRESS_CONTEXT_FACET_OPERATIONS,
      ],
    },
  ],
};

/**
 * Build stable per-operation availability for the caller's advertised tools.
 * Each tool's availability still derives from the complete provider facts;
 * advertisement narrows only the reported tools and the alternatives named.
 */
export const buildCapabilityInventory = (
  sessionStatus: JsonValue,
  policy: AvailabilityPolicy,
  isToolAdvertised: (name: string) => boolean = () => true,
  pendingProviderCandidates?: readonly AnalysisProviderCandidateStatus[],
): readonly ToolAvailability[] => {
  const status = statusSchema.parse(sessionStatus);
  const descriptors = new Map<string, ProviderDescriptor>(
    status.capabilities.map((descriptor) => [descriptor.operation, descriptor]),
  );
  // An unbound target whose selection is pending has no deep descriptors, so
  // every deep operation must distinguish "choose a provider" from "no provider",
  // and must advise only providers that can run the operation being asked for.
  const selection: SelectionContext = {
    required: status.analysis_provider_selection_state === "selection_required",
    eligible: (
      pendingProviderCandidates?.map(({ provider, capabilities }) => ({
        provider,
        capabilities,
      })) ??
      (status.analysis_provider_candidates ?? [])
        .filter(({ eligibility }) => eligibility === "eligible")
        .map(({ provider, capabilities }) => ({
          provider,
          capabilities: expandProviderCapabilities(capabilities ?? []),
        }))
    ).map(({ provider, capabilities }) => ({
      providerId: provider.id,
      operations: new Set(
        capabilities
          .filter(({ available }) => available)
          .map(({ operation }) => operation),
      ),
    })),
  };
  const advertised: ToolAvailability[] = [];
  for (const contract of TOOL_CONTRACTS) {
    if (!isToolAdvertised(contract.name)) continue;
    const availability = availabilityFor({
      name: contract.name,
      kind: contract.kind,
      declared: "availability" in contract ? contract.availability : undefined,
      targetOpen: status.open,
      lane: sessionLane(status),
      targetKind: status.kind,
      targetFormat: status.format,
      descriptors,
      policy,
      selection,
      isToolAdvertised,
    });
    const effects = composedEffects(
      contract.name,
      contract.sessionEffects,
      descriptors,
    );
    const annotations = annotationsFromEffects(effects);
    const facts = {
      name: contract.name,
      surface: contract.kind,
      ...(contract.name === "trace_native_values"
        ? {
            value_flow_support: (() => {
              const source = descriptors.get("analyze_function");
              return source?.native_value_flow === undefined
                ? {
                    status: "unknown" as const,
                    provider_id: source?.provider.id ?? null,
                  }
                : {
                    ...source.native_value_flow,
                    provider_id: source.provider.id,
                  };
            })(),
          }
        : {}),
      ...(availability.defaultModeAvailable === undefined
        ? {}
        : { default_mode_available: availability.defaultModeAvailable }),
      ...(availability.modes === undefined
        ? {}
        : { modes: [...availability.modes] }),
      client_requirements: emptyClientRequirements(),
      effects,
      annotations: {
        read_only: annotations.readOnlyHint,
        destructive: annotations.destructiveHint,
        idempotent: annotations.idempotentHint,
        open_world: annotations.openWorldHint,
      },
    };
    advertised.push(
      availability.reason === "available"
        ? {
            ...facts,
            available: true,
            reason: availability.reason,
            remediation: null,
          }
        : {
            ...facts,
            available: false,
            reason: availability.reason,
            remediation: availability.remediation,
            ...(availability.alternatives === undefined
              ? {}
              : { alternatives: [...availability.alternatives] }),
          },
    );
  }
  return advertised.sort((left, right) =>
    compareUnicodeCodePoints(left.name, right.name),
  );
};

type ClientRequirements = ToolAvailability["client_requirements"];

// Current workflows do not require negotiated MCP client features.
const emptyClientRequirements = (): ClientRequirements => ({
  required: [],
  optional: [],
  missing_required: [],
  missing_optional: [],
});

/**
 * Group every operation's current availability inline. Complete detail also
 * groups by the static surface, effect, and annotation flags; summary omits
 * those flags so tools that share a status collapse into one group.
 */
export function compactToolAvailability(
  availability: readonly ToolAvailability[],
  detail?: "complete",
): ToolAvailabilityInventory;
export function compactToolAvailability(
  availability: readonly ToolAvailability[],
  detail: BinarySessionDetail,
): ToolAvailabilityInventory | ToolAvailabilitySummaryInventory;
export function compactToolAvailability(
  availability: readonly ToolAvailability[],
  detail: BinarySessionDetail = "complete",
): ToolAvailabilityInventory | ToolAvailabilitySummaryInventory {
  const clientRequirements =
    availability[0]?.client_requirements ?? emptyClientRequirements();
  let clientRequirementsJson: string | undefined;
  const groups = new Map<string, { names: string[] }>();

  for (const entry of availability) {
    const sameClientRequirements =
      entry.client_requirements === clientRequirements ||
      JSON.stringify(entry.client_requirements) ===
        (clientRequirementsJson ??= JSON.stringify(clientRequirements));
    const statusFacts = {
      available: entry.available,
      reason: entry.reason,
      remediation: entry.remediation,
      ...(entry.value_flow_support === undefined
        ? {}
        : { value_flow_support: entry.value_flow_support }),
      ...(entry.default_mode_available === undefined
        ? {}
        : { default_mode_available: entry.default_mode_available }),
      ...(entry.modes === undefined ? {} : { modes: [...entry.modes] }),
      ...(entry.available || entry.alternatives === undefined
        ? {}
        : { alternatives: [...entry.alternatives] }),
      ...(sameClientRequirements
        ? {}
        : { client_requirements: entry.client_requirements }),
    };
    const groupFacts =
      detail === "summary"
        ? statusFacts
        : {
            surface: entry.surface,
            effects: TOOL_EFFECT_NAMES.filter((name) => entry.effects[name]),
            annotations: TOOL_ANNOTATION_NAMES.filter(
              (name) => entry.annotations[name],
            ),
            ...statusFacts,
          };
    const key = JSON.stringify(groupFacts);
    const existing = groups.get(key);
    if (existing) existing.names.push(entry.name);
    else groups.set(key, { ...groupFacts, names: [entry.name] });
  }

  const inventory = {
    client_requirements: clientRequirements,
    groups: [...groups.values()],
  };
  return detail === "summary"
    ? toolAvailabilitySummaryInventory.parse(inventory)
    : toolAvailabilityInventory.parse(inventory);
}

/** What the reported session holds, as session admission reads it. */
const sessionLane = (status: z.output<typeof statusSchema>): SessionLane =>
  status.session_kind === "bundle_resources"
    ? { kind: "bundle_resources" }
    : status.open
      ? { kind: "analysis", bindingId: undefined }
      : { kind: "none", cleanupRetry: status.cleanup_retry };

/** The dispatch owner's refusal for a tool that acts on the open target. */
const sessionAdmission = ({
  name,
  declared,
  lane,
}: Pick<AvailabilityContext, "name" | "declared" | "lane">) =>
  admitTool(name, declared, lane);

const availabilityFor = (context: AvailabilityContext): Availability => {
  const admission = sessionAdmission(context);
  if (admission?.stage === "lane")
    return { reason: admission.reason, remediation: admission.remediation };
  // Standalone workflows take caller-selected input; they do not load an
  // optional provider, so its load failure does not apply to them.
  if (context.declared === "standalone")
    return { reason: "available", remediation: null };
  if (context.name === "get_navigation_context") {
    const target = targetAvailability(context);
    if (target !== null) {
      return {
        ...target,
        defaultModeAvailable: false,
        modes: NAVIGATION_CONTEXT_MODES.map((mode) => ({
          name: mode.name,
          available: false,
          missing_operations: [...mode.requirements],
          remediation: target.remediation,
        })),
      };
    }
    const modes = availabilityForModes(
      NAVIGATION_CONTEXT_MODES,
      "current_selection",
      context.descriptors,
      context.selection,
    );
    return modes;
  }
  const failure = optionalProviderFailureFor(context);
  if (failure !== undefined)
    return {
      reason: "provider_unavailable",
      remediation: `Adapter ${failure.providerId} could not load: ${failure.reason}. Repair the adapter installation and restart REA; other capabilities remain available.`,
    };
  const workflowAvailability = workflowAvailabilityFor(context);
  if (workflowAvailability !== null) return workflowAvailability;
  const hostDecision = hostAvailability(context);
  if (hostDecision !== null) return hostDecision;
  const targetDecision = targetAvailability(context);
  if (targetDecision !== null) return targetDecision;
  return providerAvailability(context);
};

const optionalProviderFailureFor = ({
  name,
  kind,
  policy,
}: AvailabilityContext): OptionalProviderLoadFailure | undefined => {
  const failures = policy.optionalProviderLoadFailures;
  if (name === "capture_browser_scenario")
    return failures?.browserScenarioCapture;
  if (kind === "browser-provider") return failures?.browserObservation;
  if (name === "capture_electron_scenario")
    return failures?.electronActiveObservation;
  if (kind === "electron-provider") return failures?.electronObservation;
  if (kind === "runtime-provider")
    return failures?.javascriptRuntimeObservation;
  if (FRIDA_OPERATION_NAMES.has(name)) return failures?.fridaInstrumentation;
  return undefined;
};

const workflowAvailabilityFor = (
  context: AvailabilityContext,
): Availability | null => {
  const { name, kind, policy, declared } = context;
  if (declared === "standalone")
    return { reason: "available", remediation: null };
  if (declared !== undefined && declared !== "active-target") {
    const host = hostFeatureAvailability(policy, declared.host);
    return declared.host === "evmInterface" && host.reason === "available"
      ? evmLimiterAvailability(policy)
      : host;
  }
  if (name === "inspect_sqlite_database") {
    const capability = sqliteDatabaseCapability(process.versions.node);
    return capability.available
      ? { reason: "available", remediation: null }
      : {
          reason: "provider_unavailable",
          remediation: capability.reason,
        };
  }
  if (name === "trace_web_module_imports")
    return webModuleImportAvailability(policy);
  if (name === "inspect_wasm_artifact")
    return configuredProviderAvailability(
      policy.wasmArtifactEnabled,
      `Supply ${WABT_RELEASE_LINE} via absolute REA_WABT_BIN_DIRECTORY. No active binary target is required; tools are checked at execution.`,
    );
  if (kind === "android-provider")
    return policy.androidAnalysisAvailability?.status === "available"
      ? { reason: "available", remediation: null }
      : {
          reason:
            policy.androidAnalysisAvailability?.code === "unsupported_host"
              ? "unsupported_host"
              : policy.androidAnalysisAvailability?.code ===
                  "runtime_unavailable"
                ? "provider_unavailable"
                : "provider_missing",
          remediation:
            policy.androidAnalysisAvailability?.remediation ??
            UNCONFIGURED_JADX_REMEDIATION,
        };
  if (kind === "adb-provider")
    return ownerProbeAvailability(
      policy.adbAnalysisAvailability,
      toolSetupRemediation(
        "adb",
        "Set REA_ADB_PATH to a caller-supplied adb executable or make adb available on PATH. This checks the client version only; device and serial availability depend on the request.",
      ),
    );
  if (kind === "apktool-provider")
    return ownerProbeAvailability(
      policy.apktoolAnalysisAvailability,
      toolSetupRemediation(
        "apktool",
        "Set REA_APKTOOL_COMMAND to a caller-supplied Apktool executable or make Apktool 2.7.0 or newer available on PATH.",
      ),
    );
  if (kind === "jeb-provider") {
    const availability = policy.jebAnalysisAvailability;
    if (availability?.status === "available")
      return availability.supportedOperations.some(
        (operation) => operation === name,
      )
        ? { reason: "available", remediation: null }
        : {
            reason: "provider_unavailable",
            remediation: `The running JEB endpoint does not advertise support for ${name}. Use a JEB client build that provides this operation.`,
          };
    return ownerProbeAvailability(
      availability,
      toolSetupRemediation(
        "jeb",
        "Start a JEB client serving MCP (GUI client, or headless via its programmatic launcher) and point REA_JEB_MCP_URL at it (default http://127.0.0.1:8425/mcp). REA does not install or launch JEB.",
      ),
    );
  }
  const browser = browserProviderAvailability(name, kind, policy);
  if (browser !== null) return browser;
  if (name === "capture_process_scenario" && !policy.processCaptureEnabled)
    return {
      reason: "unsupported_host",
      remediation: "Run process capture on a supported Linux or macOS host.",
    };
  if (kind === "application") return { reason: "available", remediation: null };
  if (kind === "pcap-provider" || kind === "flutter-provider")
    return { reason: "available", remediation: null };
  const electron = electronProviderAvailability(name, kind, policy);
  if (electron !== null) return electron;
  if (kind === "runtime-provider")
    return configuredProviderAvailability(
      policy.v8InspectorObservationEnabled,
      "Start REA with its JavaScript runtime provider available.",
    );
  if (kind === "session")
    return (
      targetAvailability(context) ?? { reason: "available", remediation: null }
    );
  return null;
};

/**
 * Repair when no Android JADX provider is configured. It names no release so
 * it cannot drift from the pinned engine the Android boundary reports.
 */
export const UNCONFIGURED_JADX_REMEDIATION = toolSetupRemediation(
  "jadx",
  "Set REA_JADX_MCP_JAR to a caller-supplied jadx-headless-mcp JAR (rea doctor --provider jadx names its download URL and SHA-256) and provide a full JDK on Linux, macOS, or Windows x64 with its matching bundled native controls.",
);

const firmwareRemediation = (
  operation: "inspect_firmware_regions" | "extract_firmware",
): string => {
  const requirement =
    FIRMWARE_TOOL_REQUIREMENTS[FIRMWARE_OPERATION_ENGINES[operation]];
  return toolSetupRemediation(
    FIRMWARE_OPERATION_ENGINES[operation],
    `On Linux, provide an absolute ${requirement.commandEnvironment} (${requirement.requirement}) path, util-linux prlimit and procps ps.${operation === "inspect_firmware_regions" ? "" : " Extraction also requires the selected format’s external extractor."}`,
  );
};

const PWNTOOLS_REMEDIATION = toolSetupRemediation(
  "pwntools",
  "On Linux x64, set absolute REA_PWNTOOLS_PYTHON to caller-supplied Python with pwntools 4.15.0. No active binary target is required.",
);

/** Each host-restricted feature's configuration flag and setup remediation. */
const HOST_FEATURES: Readonly<
  Record<
    HostRestrictedFeature,
    {
      readonly enabled: (policy: AvailabilityPolicy) => boolean | undefined;
      readonly remediation: string;
    }
  >
> = {
  persistentDebugger: {
    enabled: () => true,
    remediation:
      "Run persistent debugger sessions on Linux with /proc descriptor readback.",
  },
  javascriptRecovery: {
    enabled: (policy) => policy.javascriptRecoveryEnabled,
    remediation: toolSetupRemediation(
      "wakaru",
      "On Linux x64, provide an absolute REA_WAKARU_COMMAND for Wakaru ^1.13.0 (verified with 1.14.0) and util-linux prlimit; see docs/guides/javascript/javascript-recovery.md#install-wakaru. No binary target is required.",
    ),
  },
  binaryLayout: {
    enabled: (policy) => policy.binaryLayoutEnabled,
    remediation: PWNTOOLS_REMEDIATION,
  },
  recordedCrash: {
    enabled: (policy) => policy.recordedCrashEnabled,
    remediation: PWNTOOLS_REMEDIATION,
  },
  packetCapture: {
    enabled: (policy) => policy.packetCaptureEnabled,
    remediation: toolSetupRemediation(
      "tshark",
      "On Linux, supply TShark 4.x on PATH or through absolute REA_TSHARK_COMMAND, and util-linux prlimit (REA_TSHARK_PRLIMIT_COMMAND, default /usr/bin/prlimit). No active binary target or hardware is required; the tool is checked at execution.",
    ),
  },
  signalRecording: {
    enabled: (policy) => policy.signalRecordingEnabled,
    remediation: toolSetupRemediation(
      "sigrok",
      "On Linux, supply sigrok-cli 0.7.2 via absolute REA_SIGROK_COMMAND and util-linux prlimit (REA_SIGROK_PRLIMIT_COMMAND, default /usr/bin/prlimit). No active binary target or hardware is required; the tool is checked at execution.",
    ),
  },
  evmInterface: {
    enabled: (policy) => policy.evmInterfaceEnabled,
    remediation:
      "The bundled offline EVM interface profile is currently real-verified on Linux x64. No active binary target or chain endpoint is required.",
  },
  pcapCapture: {
    enabled: () => true,
    remediation: PCAP_CAPTURE_UNSUPPORTED_HOST_REASON,
  },
  firmwareInspection: {
    enabled: (policy) => policy.firmwareInspectionEnabled,
    remediation: firmwareRemediation("inspect_firmware_regions"),
  },
  firmwareExtraction: {
    enabled: (policy) => policy.firmwareExtractionEnabled,
    remediation: firmwareRemediation("extract_firmware"),
  },
};

const hostFeatureAvailability = (
  policy: AvailabilityPolicy,
  feature: HostRestrictedFeature,
): Availability =>
  hostRestrictedAvailability(
    policy,
    feature,
    HOST_FEATURES[feature].enabled(policy),
    HOST_FEATURES[feature].remediation,
  );

/** The EVM profile also needs a fresh observation of its required limiter. */
const evmLimiterAvailability = (policy: AvailabilityPolicy): Availability => {
  const limiter = policy.evmLimiterAvailability;
  return limiter?.status === "unavailable"
    ? { reason: "provider_missing", remediation: limiter.remediation }
    : { reason: "available", remediation: null };
};

/** Literal-import resolution is a mode; source tracing alone is always available. */
const webModuleImportAvailability = (
  policy: AvailabilityPolicy,
): Availability => ({
  reason: "available",
  remediation: null,
  defaultModeAvailable: policy.webModuleResolutionEnabled === true,
  modes: [
    {
      name: "sources-without-literal-imports",
      available: true,
      missing_operations: [],
      remediation: null,
    },
    policy.webModuleResolutionEnabled === true
      ? {
          name: "native-literal-resolution",
          available: true,
          missing_operations: [],
          remediation: null,
        }
      : {
          name: "native-literal-resolution",
          available: false,
          missing_operations: ["native-module-resolver"],
          remediation: toolSetupRemediation(
            "chromium",
            "Provide an absolute REA_BROWSER_EXECUTABLE supporting import.meta.resolve; no binary target is required.",
          ),
        },
  ],
});

const configuredProviderAvailability = (
  enabled: boolean | undefined,
  remediation: string,
): Availability =>
  enabled === true
    ? { reason: "available", remediation: null }
    : { reason: "provider_missing", remediation };

/**
 * An unsupported host takes precedence over configuration: no environment
 * setting lets these integrations pass their execution host checks here.
 */
const hostRestrictedAvailability = (
  policy: AvailabilityPolicy,
  feature: HostRestrictedFeature,
  enabled: boolean | undefined,
  remediation: string,
): Availability => {
  if (policy.hostUnsupported?.[feature] === true)
    return { reason: "unsupported_host", remediation };
  return configuredProviderAvailability(enabled, remediation);
};

const ownerProbeAvailability = (
  observation: ProviderAvailability | undefined,
  missingRemediation: string,
): Availability => {
  if (observation === undefined)
    return { reason: "provider_missing", remediation: missingRemediation };
  if (observation.status === "available")
    return { reason: "available", remediation: null };
  return {
    reason:
      observation.code === "unsupported_host"
        ? "unsupported_host"
        : observation.code === "not_configured"
          ? "provider_missing"
          : "provider_unavailable",
    remediation: observation.remediation,
  };
};

const electronProviderAvailability = (
  name: string,
  kind: ToolKind,
  policy: AvailabilityPolicy,
): Availability | null => {
  if (kind !== "electron-provider") return null;
  if (name === "capture_electron_scenario")
    return configuredProviderAvailability(
      policy.electronAutomationEnabled,
      "Start REA with the Electron scenario provider available.",
    );
  return configuredProviderAvailability(
    policy.electronObservationEnabled,
    "Start REA with its Electron observation provider available.",
  );
};

const browserProviderAvailability = (
  name: string,
  kind: ToolKind,
  policy: AvailabilityPolicy,
): Availability | null => {
  if (name === "capture_browser_scenario")
    return configuredProviderAvailability(
      policy.browserScenarioEnabled,
      "Start REA with its browser scenario provider available.",
    );
  if (kind !== "browser-provider") return null;
  return configuredProviderAvailability(
    policy.browserObservationEnabled,
    "Start REA with its browser observation provider available.",
  );
};

/**
 * Opening another target cannot make an operation run on an unsupported host.
 * Composed operations are decided by their requirements, which another
 * provider may satisfy.
 */
const hostAvailability = ({
  descriptors,
  kind,
  name,
}: AvailabilityContext): Availability | null => {
  if (kind === "enhanced") return null;
  const descriptor = descriptors.get(name);
  return descriptor?.available === false &&
    descriptor.availability_code === "unsupported_host"
    ? {
        reason: "unsupported_host",
        remediation: descriptorRemediation(descriptor),
      }
    : null;
};

const targetAvailability = ({
  name,
  kind,
  targetKind,
  targetFormat,
  targetOpen,
  declared,
  lane,
  descriptors,
}: AvailabilityContext): Availability | null => {
  const admission = sessionAdmission({ name, declared, lane });
  if (admission?.stage === "target")
    return { reason: admission.reason, remediation: admission.remediation };
  const descriptor = descriptors.get(name);
  if (
    targetOpen &&
    kind !== "enhanced" &&
    descriptor?.available === false &&
    (descriptor.availability_code === "target_kind_unsupported" ||
      descriptor.availability_code === "target_format_unsupported")
  )
    return {
      reason: "target_unsupported",
      remediation: descriptorRemediation(descriptor),
    };
  if (
    targetKind !== undefined &&
    targetKind !== "executable" &&
    targetKind !== "database" &&
    (kind === "official-proxy" ||
      kind === "enhanced" ||
      name === "get_navigation_context" ||
      name === "inspect_address_context")
  )
    return {
      reason: "target_unsupported",
      remediation:
        name === "inspect_address_context"
          ? "Inventory or extract a native executable, then call open_binary on that executable. An explicit document can still be queried, but its facets may be unavailable."
          : "Inventory or extract a native executable, then call open_binary on that executable.",
    };
  if (
    targetOpen &&
    MACHO_TARGET_OPERATIONS.has(name) &&
    (targetKind !== "executable" || !isMachOFormat(targetFormat))
  )
    return {
      reason: "target_unsupported",
      remediation:
        "Call open_binary with a Mach-O executable or an app bundle whose main executable is Mach-O.",
    };
  if (
    targetOpen &&
    NATIVE_UI_TARGET_OPERATIONS.has(name) &&
    (targetKind !== "executable" ||
      (!isMachOFormat(targetFormat) && !isPeFormat(targetFormat)))
  )
    return {
      reason: "target_unsupported",
      remediation:
        "Call open_binary with a Mach-O executable (macOS) or a PE executable (Windows).",
    };
  if (
    targetOpen &&
    WINDOWS_PE_TARGET_OPERATIONS.has(name) &&
    (targetKind !== "executable" || !isPeFormat(targetFormat))
  )
    return {
      reason: "target_unsupported",
      remediation: "Call open_binary with a Windows PE executable target.",
    };
  return null;
};

const providerAvailability = ({
  descriptors,
  kind,
  name,
  selection,
  policy,
  isToolAdvertised,
}: AvailabilityContext): Availability => {
  if (kind === "enhanced")
    return composedAvailability(name, selection, descriptors);
  const launchFailure =
    policy.commandProviderFailures?.[name as ReverseEngineeringOperation];
  if (launchFailure !== undefined)
    return {
      reason: "provider_unavailable",
      remediation: launchFailure.remediation,
    };
  const descriptor = descriptors.get(name);
  if (
    descriptor === undefined &&
    (kind === "artifact-provider" ||
      kind === "managed-provider" ||
      kind === "native-provider")
  )
    return { reason: "available", remediation: null };
  if (descriptor === undefined) {
    const pending = selection.required
      ? selectionRequiredAvailability(selection, [name])
      : undefined;
    if (pending !== undefined) return pending;
    const offered = offeredOperationAlternatives(
      name,
      (alternative) =>
        descriptors.get(alternative)?.available === true &&
        isToolAdvertised(alternative),
    );
    return {
      reason: "provider_missing",
      remediation:
        "Install or configure a provider that declares this operation.",
      ...(offered === undefined ? {} : { alternatives: offered.operations }),
    };
  }
  return descriptor.available
    ? { reason: "available", remediation: null }
    : {
        reason: "provider_unavailable",
        remediation: descriptorRemediation(descriptor),
      };
};

/**
 * Prefer the readiness owner's repair instruction. A static capability fact
 * declares no separate repair, so its reason remains the only guidance.
 */
const descriptorRemediation = (descriptor: UnavailableDescriptor): string =>
  descriptor.remediation ??
  descriptor.reason ??
  "Choose another target or configured provider.";

/**
 * Report a pending deep-provider choice as its own reason.
 *
 * The providers are installed, available, and target-compatible; only the
 * binding is missing, so telling the caller to install or configure a provider
 * would send it to fix a condition that does not hold.
 *
 * Advice must also be resolvable. Callers pass the requirement groups the current
 * route cannot satisfy, and only candidates that declared a source for every one
 * of those groups are offered. A group the route already covers — including
 * through an auxiliary provider — needs nothing from the candidate. When no
 * eligible candidate can run what remains, the choice is not the blocker and
 * this returns `undefined` so the caller reports the missing capability instead
 * of sending the caller to pick a provider that cannot help.
 */
const selectionRequiredAvailability = (
  { eligible }: SelectionContext,
  requirements: readonly (string | readonly string[])[],
  aggregateAlternative?: AnalysisOperation,
): Availability | undefined => {
  const providerIds = eligible
    .filter(
      ({ operations }) =>
        (aggregateAlternative !== undefined &&
          operations.has(aggregateAlternative)) ||
        requirements.every((requirement) =>
          typeof requirement === "string"
            ? operations.has(requirement)
            : requirement.some((operation) => operations.has(operation)),
        ),
    )
    .map(({ providerId }) => providerId);
  if (providerIds.length === 0) return undefined;
  return {
    reason: "provider_selection_required",
    remediation: `Reopen the target with open_binary and provider_id set to one of: ${providerIds.join(", ")}.`,
  };
};

const composedAvailability = (
  name: string,
  selection: SelectionContext,
  descriptors: ReadonlyMap<string, ProviderDescriptor>,
): Availability => {
  const aggregateAlternative =
    name === "binary_overview" ? BINARY_OVERVIEW_SOURCES.aggregate : undefined;
  if (
    aggregateAlternative !== undefined &&
    descriptors.get(aggregateAlternative)?.available === true
  )
    return { reason: "available", remediation: null };
  const requirements = ENHANCED_REQUIREMENTS.get(name);
  if (requirements === undefined)
    return {
      reason: "provider_missing",
      remediation: "No provider composition is declared for this operation.",
    };
  const result =
    "modes" in requirements
      ? availabilityForModes(
          requirements.modes,
          requirements.defaultMode,
          descriptors,
          selection,
        )
      : composedAvailabilityFor(
          requirements,
          descriptors,
          selection,
          aggregateAlternative,
        ).availability;
  if (name !== "trace_native_values") return result;
  const source = descriptors.get("analyze_function");
  if (source?.available !== true) return result;
  if (source.native_value_flow?.status === "unavailable")
    return {
      reason:
        result.reason === "provider_unavailable" ||
        result.reason === "unsupported_host"
          ? result.reason
          : "provider_missing",
      remediation: `${source.native_value_flow.reason} Select a provider that can report native value-flow observations; cross-function tracing also needs call-target resolution.${(result.reason === "provider_unavailable" || result.reason === "unsupported_host") && result.remediation !== null ? ` ${result.remediation}` : ""}`,
    };
  if (
    result.reason === "provider_missing" &&
    descriptors.get("resolve_native_call_targets") === undefined
  )
    return {
      ...result,
      remediation:
        source.native_value_flow?.status === "supported"
          ? "A direct trace may still return local value-flow observations with call-resolution unknowns. Configure a provider with resolve_native_call_targets for call resolution and cross-function tracing."
          : "Value-flow support is undeclared. A direct trace may return partial results or an unknown. Configure a provider with resolve_native_call_targets for call resolution and cross-function tracing.",
    };
  return result;
};

/** Evaluate source groups once so discovery and missing-operation facts agree. */
const composedAvailabilityFor = (
  requirements: CompositionRequirements,
  descriptors: ReadonlyMap<string, ProviderDescriptor>,
  selection?: SelectionContext,
  aggregateAlternative?: AnalysisOperation,
): {
  readonly availability: Availability;
  readonly missingOperations: readonly AnalysisOperation[];
} => {
  const unmet = requirements
    .flatMap(stageSources)
    .filter(
      (source): source is RequiredCompositionSource => !optionalSource(source),
    )
    .map((requirement) => {
      const operations = sourceOperations(requirement);
      const observations = operations.map((operation) =>
        descriptors.get(operation),
      );
      return {
        requirement,
        operations,
        available: observations.some(
          (descriptor) => descriptor?.available === true,
        ),
        unavailable: observations.find(
          (descriptor): descriptor is UnavailableDescriptor =>
            descriptor?.available === false,
        ),
      };
    })
    .filter((group) => !group.available);
  const missingOperations = [
    ...new Set(unmet.flatMap((group) => group.operations)),
  ];
  // A pending choice is the actionable answer whenever one candidate supplies
  // everything the current route cannot. Requirements the route already
  // satisfies are not part of the ask, and an unavailable auxiliary declaration
  // does not make the host incapable when a candidate offers an alternative
  // source for that same requirement group.
  const pending =
    selection?.required === true && unmet.length > 0
      ? selectionRequiredAvailability(
          selection,
          unmet.map(({ operations }) => operations),
          aggregateAlternative,
        )
      : undefined;
  if (pending !== undefined)
    return { availability: pending, missingOperations };
  // Preserve the existing admission rule: report an undeclared prerequisite
  // before an unhealthy declaration, in requirement order within each class.
  const undeclared = unmet.find((group) => group.unavailable === undefined);
  if (undeclared !== undefined)
    return {
      missingOperations,
      availability: {
        reason: "provider_missing",
        remediation:
          typeof undeclared.requirement === "string"
            ? `Configure a provider for required operation ${undeclared.requirement}.`
            : `Configure a provider for one of: ${undeclared.operations.join(", ")}.`,
      },
    };
  const unavailable = unmet[0]?.unavailable;
  if (unavailable !== undefined)
    return {
      missingOperations,
      availability: {
        reason:
          unavailable.availability_code === "unsupported_host"
            ? "unsupported_host"
            : "provider_unavailable",
        remediation: descriptorRemediation(unavailable),
      },
    };
  return {
    availability: { reason: "available", remediation: null },
    missingOperations,
  };
};

const availabilityForModes = (
  declarations: readonly AvailabilityMode[],
  defaultMode: string | undefined,
  descriptors: ReadonlyMap<string, ProviderDescriptor>,
  selection?: SelectionContext,
): Availability => {
  const failures: Exclude<Availability, { reason: "available" }>[] = [];
  const modes: ToolAvailabilityMode[] = declarations.map((mode) => {
    const { availability, missingOperations } = composedAvailabilityFor(
      mode.requirements,
      descriptors,
      selection,
    );
    if (availability.reason === "available")
      return {
        name: mode.name,
        available: true,
        missing_operations: [],
        remediation: null,
      };
    failures.push(availability);
    return {
      name: mode.name,
      available: false,
      missing_operations: [...missingOperations],
      remediation: availability.remediation,
    };
  });
  const failure = failures.sort(
    (left, right) =>
      availabilityFailurePriority(left.reason) -
      availabilityFailurePriority(right.reason),
  )[0];
  const specificFailureRemediation =
    failure?.reason === "provider_missing" ? undefined : failure?.remediation;
  const distinctModeRemediations =
    defaultMode === undefined &&
    failures.length > 1 &&
    new Set(failures.map((mode) => mode.remediation)).size > 1;
  const facts = {
    ...(defaultMode === undefined
      ? {}
      : {
          defaultModeAvailable:
            modes.find((mode) => mode.name === defaultMode)?.available ?? false,
        }),
    modes,
  };
  if (modes.some((mode) => mode.available))
    return { ...facts, reason: "available", remediation: null };
  const missingOperations = [
    ...new Set(modes.flatMap((mode) => mode.missing_operations)),
  ];
  return {
    ...facts,
    reason: failure?.reason ?? "provider_missing",
    remediation: distinctModeRemediations
      ? MULTI_MODE_REMEDIATION
      : (specificFailureRemediation ??
        `Configure a provider for one of: ${missingOperations.join(", ")}.`),
  };
};

const availabilityFailurePriority = (
  reason: ToolAvailabilityReason,
): number => {
  switch (reason) {
    case "unsupported_host":
      return 0;
    case "provider_unavailable":
      return 1;
    case "provider_missing":
    // A pending choice is the same class as a missing provider for navigation:
    // no descriptor exists for the current route. Its own remediation is
    // preserved below, because the action the caller must take is different.
    case "provider_selection_required":
      return 2;
    default:
      return 3;
  }
};

/** Include operations the selected route can still dispatch, including runtime retries. */
const reachableRequirements = (
  requirements: CompositionRequirements,
  descriptors: ReadonlyMap<string, ProviderDescriptor>,
): readonly string[] => {
  const reached: string[] = [];
  for (const stage of requirements) {
    let blocked = false;
    for (const source of stageSources(stage)) {
      const available = sourceOperations(source).filter((operation) => {
        const descriptor = descriptors.get(operation);
        return (
          descriptor?.available === true ||
          (descriptor?.available === false &&
            descriptor.runtime_unavailable === true)
        );
      });
      reached.push(...available);
      if (available.length === 0 && !optionalSource(source)) blocked = true;
    }
    if (blocked) break;
  }
  return reached;
};

/** Use the same composition requirements as availability when exposing provider effects. */
const composedEffects = (
  name: string,
  base: ToolEffects,
  byOperation: ReadonlyMap<string, ProviderDescriptor>,
): ToolEffects => {
  const composition: ProviderComposition | undefined =
    name === "get_navigation_context"
      ? { modes: NAVIGATION_CONTEXT_MODES }
      : name === "inspect_address_context"
        ? ADDRESS_CONTEXT_EFFECT_COMPOSITION
        : ENHANCED_REQUIREMENTS.get(name);
  const reachable =
    composition === undefined
      ? []
      : "modes" in composition
        ? composition.modes.flatMap(({ requirements }) =>
            reachableRequirements(requirements, byOperation),
          )
        : reachableRequirements(composition, byOperation);
  const operations = new Set<string>([name, ...reachable]);
  const effects = { ...base };
  for (const operation of operations) {
    const descriptor = byOperation.get(operation);
    if (descriptor === undefined) continue;
    const source = descriptor.effects;
    effects.mutatesTarget ||= source.mutates_artifact;
    effects.launchesProcess ||= source.launches_process;
    effects.changesUiState ||= source.may_show_ui;
    effects.accessesNetwork ||= source.may_access_network;
    effects.writesFilesystem ||=
      source.may_write_filesystem || source.changes_permissions;
  }
  return effects;
};
