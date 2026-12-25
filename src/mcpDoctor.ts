import {
  Client,
  ProtocolError,
  SdkError,
  SdkErrorCode,
} from "@modelcontextprotocol/client";
import { OwnedMcpClient } from "./process/OwnedMcpClient.js";
import { formatCommandHelp } from "./cli/help.js";
import { readFileSync } from "node:fs";
import { performance } from "node:perf_hooks";
import { resolve } from "node:path";
import { StringDecoder } from "node:string_decoder";

import { jsonLinesErrorRecord } from "./cli/jsonLines.js";
import {
  CLI_DOCUMENT_OUTPUT_FORMATS,
  missingCliOutputValueMessage,
  renderCliDocument,
} from "./cli/cliOutput.js";
import { parseMcpInputSchemaProfile } from "./config/mcpInputSchemaProfile.js";
import {
  measureMcpDoctorCatalog,
  type McpDoctorCatalogProfiles,
} from "./cli/mcpDoctorCatalogSize.js";
import { parseMcpOutputSchemaProfile } from "./config/mcpOutputSchemaProfile.js";
import { DEFAULT_MCP_TOOLS_LIST_PAGE_BUDGET } from "./config/mcpToolsListPageBudget.js";
import { parseMcpToolFamilies } from "./config/mcpToolFamilies.js";
import { toolFamilyScope } from "./contracts/toolFamilyIds.js";
import { parseMcpToolCatalogProfile } from "./config/mcpToolCatalogProfile.js";
import {
  DISCOVER_TOOLS,
  HOT_TOOL_NAMES,
  progressiveCatalogIdentity,
} from "./contracts/catalog/catalogDiscovery.js";
import {
  RECORDED_CATALOG_DIGEST_PROFILES,
  type CatalogIdentitySnapshot,
} from "./contracts/catalog/recordedCatalogDigests.js";
import {
  RECORDED_MCP_CATALOG_SHA256,
  type RecordedMcpCatalog,
} from "./recordedMcpCatalog.js";
import type { McpDoctorCatalogExpectation } from "./contracts/catalog/mcpDoctorCatalog.js";
import { err, ok } from "./domain/result.js";
import { analysisResourceErrorProjectionSchema } from "./domain/analysisErrorProjectionSchema.js";
import { AnalysisError } from "./domain/analysisErrorBase.js";
import { AnalysisCapabilityUnavailableError } from "./domain/analysisErrorCore.js";
import { PRODUCT_IDENTITY } from "./identity.js";
import {
  parseMcpStartupBudgets,
  type McpPhaseBudget,
} from "./config/mcpStartupBudgets.js";
import {
  MCP_STARTUP_POLICY,
  mcpDoctorDeadlineRecovery,
} from "./config/mcpStartupPolicy.js";
import {
  MCP_DOCTOR_ALIAS,
  MCP_DOCTOR_OPTIONS,
} from "./cli/mcpDoctorOptions.js";
import { MCP_TARGET_FREE_ENVIRONMENT_OVERRIDES } from "./config/mcpTargetEnvironment.js";
import { OwnedMcpStdioTransport } from "./process/OwnedMcpStdioTransport.js";
import { isRecord } from "./kernel/isRecord.js";
import { sha256Hex } from "./kernel/sha256Hex.js";
import { resolveMcpOutputSchemaProfile } from "./contracts/mcpSchemaPresentation.js";
import { errorMessage } from "./kernel/errorMessage.js";

const OUTPUT_FORMATS = CLI_DOCUMENT_OUTPUT_FORMATS;
type OutputFormat = (typeof OUTPUT_FORMATS)[number];

const MCP_DOCTOR_COMMAND = "rea mcp doctor";
const MCP_DOCTOR_DESCRIPTION = "Validate MCP adapter startup and tool listing";
const MCP_DOCTOR_SCOPE =
  "Checks this REA adapter using the current runtime; does not verify a client's registered command or launch environment.";

const HELP_FLAGS: ReadonlySet<string> = new Set(["--help", "-h"]);

const renderMcpDoctorHelp = (): string =>
  formatCommandHelp(MCP_DOCTOR_COMMAND, {
    description: MCP_DOCTOR_DESCRIPTION,
    options: MCP_DOCTOR_OPTIONS,
    alias: MCP_DOCTOR_ALIAS,
    hint: `${MCP_DOCTOR_SCOPE} This entry accepts only the options above.`,
  });

interface McpDoctorOptions {
  readonly command: string;
  readonly args: readonly string[];
  readonly cwd: string;
  readonly environment: Readonly<Record<string, string | undefined>>;
}

interface DoctorExpectation extends McpDoctorCatalogExpectation {
  readonly profiles: McpDoctorCatalogProfiles;
}

interface InventoryComparison {
  readonly expected: number;
  readonly observed: number;
  readonly missing: readonly string[];
  readonly unexpected: readonly string[];
  readonly duplicates: readonly string[];
}

interface McpDoctorCheck {
  readonly name: string;
  readonly ok: boolean;
  readonly detail: string;
}

const observedMcpServer = (client: Client) => {
  const identity = client.getServerVersion();
  return {
    name: identity?.name ?? null,
    version: identity?.version ?? null,
    protocol_version: client.getNegotiatedProtocolVersion() ?? null,
  };
};

const failedMcpDoctorReport = (
  checks: readonly McpDoctorCheck[],
  server: ReturnType<typeof observedMcpServer> | null = null,
) => ({
  healthy: false as const,
  adapter: "production-stdio" as const,
  server,
  inventory: null,
  catalog: null,
  identity: null,
  request_flow: { tool: "binary_session" as const, ok: false as const },
  checks,
});

export const runProductionMcpDoctor = async (options: McpDoctorOptions) => {
  const parsedBudgets = parseMcpStartupBudgets(options.environment);
  if (!parsedBudgets.ok)
    return {
      ...failedMcpDoctorReport(
        parsedBudgets.error.settings.map((issue) => ({
          name: issue.setting,
          ok: false,
          detail: issue.constraint,
        })),
      ),
      diagnostics: {
        stderr: "",
        stderr_bytes: 0,
        stderr_truncated: false,
      },
    };
  const expectation = await doctorExpectationForEnvironment(
    options.environment,
  );
  const budget = parsedBudgets.value.doctor;
  const budgetMs = budget.milliseconds;
  const deadline = performance.now() + budgetMs;
  const controller = new AbortController();
  const timer = setTimeout(
    () => controller.abort(new Error("Production MCP doctor deadline expired")),
    Math.max(1, Math.ceil(deadline - performance.now())),
  );
  const stderr = captureStderr();
  const transport = new DoctorStdioTransport(
    {
      command: options.command,
      arguments: [...options.args],
      ...(options.cwd === undefined ? {} : { cwd: options.cwd }),
      hostEnvironment: options.environment,
      env: MCP_TARGET_FREE_ENVIRONMENT_OVERRIDES,
      sweepTokenOwnedProcesses: true,
    },
    stderr.append,
  );
  const client = new OwnedMcpClient({ name: "rea-mcp-doctor", version: "1" });
  let result: ProductionMcpDoctorResult;
  let cleanupFailure: { readonly cause: unknown } | undefined;
  try {
    await client.connect(
      transport,
      requestOptions(deadline, controller.signal),
    );
    result = await inspectProductionMcpSession(
      client,
      deadline,
      controller.signal,
      expectation,
      budget,
    );
  } catch (cause: unknown) {
    result = failedMcpDoctorReport([
      doctorTransportCheck(cause, budget, controller.signal),
    ]);
  } finally {
    clearTimeout(timer);
    try {
      await transport.close();
    } catch (cause: unknown) {
      cleanupFailure = { cause };
    }
  }
  if (cleanupFailure !== undefined)
    result = {
      ...result,
      healthy: false,
      checks: [
        ...result.checks,
        {
          name: "cleanup",
          ok: false,
          detail: cleanupFailureDetail(cleanupFailure.cause),
        },
      ],
    };
  return { ...result, diagnostics: stderr.value() };
};

type ProductionMcpDoctorResult = Awaited<
  ReturnType<typeof inspectProductionMcpSession>
>;

class DoctorStdioTransport extends OwnedMcpStdioTransport {
  constructor(
    options: ConstructorParameters<typeof OwnedMcpStdioTransport>[0],
    onStderr: (chunk: unknown) => void,
  ) {
    super(options, {
      provider: "mcp-doctor",
      operation: "mcp_doctor",
      label: "MCP doctor",
      maxFrameBytes: 8 * 1024 * 1024,
      maxOperationBytes: 32 * 1024 * 1024,
      maxDiagnosticBytes: {
        stdout: 0,
        stderr: MCP_STARTUP_POLICY.doctorStderrBytes,
      },
      onStderr,
    });
  }
}

const MCP_DOCTOR_SESSION_SCOPE_DETAIL =
  "binary_session is outside the selected tool families; include the session family for request-flow and identity checks";

const listPromptsWhenAdvertised = (
  client: Client,
  request: ReturnType<typeof requestOptions>,
) =>
  client.getServerCapabilities()?.prompts
    ? client.listPrompts(undefined, request)
    : Promise.resolve({ prompts: [] });

const inspectProductionMcpSession = async (
  client: Client,
  deadline: number,
  signal: AbortSignal,
  expectation: DoctorExpectation,
  budget: McpPhaseBudget,
) => {
  const server = observedMcpServer(client);
  const initialization = {
    name: "initialize",
    ok:
      server.name === PRODUCT_IDENTITY.mcpServerKey &&
      server.version === PRODUCT_IDENTITY.packageVersion &&
      server.protocol_version !== null,
    detail: `${server.name ?? "unknown"}@${server.version ?? "unknown"}; protocol=${server.protocol_version ?? "unknown"}`,
  };
  const request = requestOptions(deadline, signal);
  const catalogs = await Promise.all([
    client.listTools(undefined, request),
    listPromptsWhenAdvertised(client, request),
  ]).then(ok, (cause: unknown) => err(cause));
  if (!catalogs.ok)
    return failedMcpDoctorReport(
      [initialization, doctorTransportCheck(catalogs.error, budget, signal)],
      server,
    );

  const [tools, prompts] = catalogs.value;
  const sessionTool = tools.tools.find(({ name }) => name === "binary_session");
  const toolDefinition = {
    ...(sessionTool ?? {
      name: "binary_session",
      inputSchema: { type: "object" as const },
    }),
    outputSchema: expectation.binarySessionOutputSchema,
  };
  const requestFlow = expectation.expectedToolNames.includes("binary_session")
    ? await client
        .callTool(
          { name: "binary_session", arguments: {} },
          { ...requestOptions(deadline, signal), toolDefinition },
        )
        .then(ok, (cause: unknown) =>
          err({
            kind: "request-flow" as const,
            detail: doctorTransportDetail(cause, budget, signal),
          }),
        )
    : err({
        kind: "request-flow" as const,
        detail: MCP_DOCTOR_SESSION_SCOPE_DETAIL,
      });
  const inventory = {
    tools: compareInventory(
      expectation.expectedToolNames,
      tools.tools.map(({ name }) => name),
    ),
    prompts: compareInventory(
      expectation.expectedPromptNames,
      prompts.prompts.map(({ name }) => name),
    ),
  };
  const observedIdentity = parseIdentityToolResult(
    requestFlow.ok ? requestFlow.value.structuredContent : undefined,
  );
  const { catalog } = expectation;
  const checks: McpDoctorCheck[] = [
    initialization,
    ...Object.entries(inventory).map(([name, comparison]) =>
      inventoryCheck(name, comparison),
    ),
    {
      name: "server-identity",
      ok:
        observedIdentity.packageVersion === PRODUCT_IDENTITY.packageVersion &&
        observedIdentity.catalogDigest === catalog.digests.combined_sha256,
      detail: requestFlow.ok
        ? `package=${observedIdentity.packageVersion ?? "missing"}; catalog=${observedIdentity.catalogDigest ?? "missing"}`
        : `identity not observed: ${requestFlow.error.detail}`,
    },
    {
      name: "request-flow",
      ok: requestFlow.ok && requestFlow.value.isError !== true,
      detail: requestFlow.ok
        ? "binary_session target-free request"
        : requestFlow.error.detail,
    },
  ];
  return {
    healthy: checks.every(({ ok }) => ok),
    adapter: "production-stdio" as const,
    server,
    inventory,
    catalog: measureMcpDoctorCatalog(tools, expectation.profiles),
    identity: {
      expected_package_version: PRODUCT_IDENTITY.packageVersion,
      observed_package_version: observedIdentity.packageVersion,
      expected_catalog_digest: catalog.digests.combined_sha256,
      observed_catalog_digest: observedIdentity.catalogDigest,
    },
    request_flow: {
      tool: "binary_session",
      ok: requestFlow.ok && requestFlow.value.isError !== true,
    },
    checks,
  };
};

/**
 * Dispatcher entry for `rea mcp doctor`, kept separate from Incur MCP setup.
 * @public
 */
export const runProductionMcpDoctorCli = async (
  arguments_: readonly string[],
  input: {
    readonly dispatcherPath: string;
    readonly packageRoot: string;
    readonly stdoutIsTerminal: boolean;
  },
): Promise<{ readonly output: string; readonly exitCode: number }> => {
  const started = performance.now();
  const parsed = parseOutputArguments(arguments_);
  if (!parsed.ok) {
    if (parsed.help)
      return { output: `${renderMcpDoctorHelp()}\n`, exitCode: 0 };
    const failure = parsed.fullOutput
      ? { ok: false, error: parsed.error }
      : parsed.error;
    return {
      output: renderCliDocument(
        parsed.format === "jsonl" ? jsonLinesErrorRecord(failure) : failure,
        parsed.format,
        input.stdoutIsTerminal,
      ),
      exitCode: 1,
    };
  }
  const report = await runProductionMcpDoctor({
    command: process.execPath,
    args: [resolve(input.dispatcherPath), "mcp"],
    cwd: input.packageRoot,
    environment: process.env,
  });
  const result = { ...report, scope: MCP_DOCTOR_SCOPE };
  const outputValue = parsed.fullOutput
    ? {
        ok: result.healthy,
        ...(result.healthy ? { data: result } : { error: result }),
        meta: {
          command: MCP_DOCTOR_COMMAND,
          duration: `${Math.round(performance.now() - started)}ms`,
        },
      }
    : result;
  return {
    output: renderCliDocument(
      parsed.format === "jsonl" && !result.healthy
        ? jsonLinesErrorRecord(outputValue)
        : outputValue,
      parsed.format,
      input.stdoutIsTerminal,
    ),
    exitCode: result.healthy ? 0 : 1,
  };
};

const compareInventory = (
  expectedNames: readonly string[],
  observedNames: readonly string[],
): InventoryComparison => {
  const expected = new Set(expectedNames);
  const observed = new Set(observedNames);
  return {
    expected: expectedNames.length,
    observed: observedNames.length,
    missing: [...expected].filter((name) => !observed.has(name)).sort(),
    unexpected: [...observed].filter((name) => !expected.has(name)).sort(),
    duplicates: [...observed]
      .filter(
        (name) =>
          observedNames.filter((candidate) => candidate === name).length > 1,
      )
      .sort(),
  };
};

const inventoryCheck = (
  name: string,
  comparison: InventoryComparison,
): McpDoctorCheck => ({
  name: `inventory:${name}`,
  ok:
    comparison.expected === comparison.observed &&
    comparison.missing.length === 0 &&
    comparison.unexpected.length === 0 &&
    comparison.duplicates.length === 0,
  detail: `expected=${String(comparison.expected)} observed=${String(comparison.observed)} missing=${comparison.missing.join(",") || "none"} unexpected=${comparison.unexpected.join(",") || "none"} duplicates=${comparison.duplicates.join(",") || "none"}`,
});

const parseIdentityToolResult = (
  input: unknown,
): {
  readonly packageVersion: string | null;
  readonly catalogDigest: string | null;
} => {
  if (!isRecord(input) || !isRecord(input.result))
    return { packageVersion: null, catalogDigest: null };
  const identity = input.result.server_identity;
  if (!isRecord(identity)) return { packageVersion: null, catalogDigest: null };
  const packageIdentity = identity.package;
  const catalog = identity.catalog;
  const digests = isRecord(catalog) ? catalog.digests : undefined;
  return {
    packageVersion:
      isRecord(packageIdentity) && typeof packageIdentity.version === "string"
        ? packageIdentity.version
        : null,
    catalogDigest:
      isRecord(digests) && typeof digests.combined_sha256 === "string"
        ? digests.combined_sha256
        : null,
  };
};

interface McpDoctorArgumentError {
  readonly code: "MISSING_OUTPUT_VALUE" | "VALIDATION_ERROR";
  readonly message: string;
}

type McpDoctorArguments =
  | {
      readonly ok: true;
      readonly format: OutputFormat;
      readonly fullOutput: boolean;
    }
  | { readonly ok: false; readonly help: true }
  | {
      readonly ok: false;
      readonly help: false;
      readonly format: OutputFormat;
      readonly fullOutput: boolean;
      readonly error: McpDoctorArgumentError;
    };

const parseOutputArguments = (
  arguments_: readonly string[],
): McpDoctorArguments => {
  let format: OutputFormat = "toon";
  let fullOutput = false;
  let error: McpDoctorArgumentError | undefined;
  for (let index = 0; index < arguments_.length; index += 1) {
    const argument = arguments_[index]!;
    if (argument === "--json") {
      format = "json";
      continue;
    }
    const inline = argument.startsWith("--format=")
      ? argument.slice("--format=".length)
      : undefined;
    if (argument === "--format" || inline !== undefined) {
      const candidate = inline ?? arguments_[index + 1];
      if (inline === undefined) index += 1;
      if (candidate === undefined || candidate === "")
        error ??= {
          code: "MISSING_OUTPUT_VALUE",
          message: missingCliOutputValueMessage("--format"),
        };
      else if (isOutputFormat(candidate)) format = candidate;
      else
        error ??= {
          code: "VALIDATION_ERROR",
          message: `Invalid output format: ${candidate}`,
        };
      continue;
    }
    if (argument === "--full-output") {
      fullOutput = true;
      continue;
    }
    if (HELP_FLAGS.has(argument)) return { ok: false, help: true };
    error ??= {
      code: "VALIDATION_ERROR",
      message: `Unknown mcp doctor option: ${argument}`,
    };
  }
  if (error !== undefined)
    return { ok: false, help: false, format, fullOutput, error };
  return { ok: true, format, fullOutput };
};

const isOutputFormat = (value: string | undefined): value is OutputFormat =>
  OUTPUT_FORMATS.some((candidate) => candidate === value);

const requestOptions = (deadline: number, signal: AbortSignal) => ({
  signal,
  timeout: Math.max(1, Math.ceil(deadline - performance.now())),
});

let cachedVerifiedCatalog: RecordedMcpCatalog | null | undefined;

const readVerifiedRecordedMcpCatalog = (): RecordedMcpCatalog | undefined => {
  if (cachedVerifiedCatalog !== undefined)
    return cachedVerifiedCatalog ?? undefined;
  if (RECORDED_MCP_CATALOG_SHA256 === undefined) {
    cachedVerifiedCatalog = null;
    return undefined;
  }
  try {
    const bytes = readFileSync(new URL("./mcp-catalog.json", import.meta.url));
    if (sha256Hex(bytes) !== RECORDED_MCP_CATALOG_SHA256) {
      cachedVerifiedCatalog = null;
      return undefined;
    }
    const parsed: unknown = JSON.parse(bytes.toString("utf8"));
    if (!isRecord(parsed) || parsed.version !== 1) {
      cachedVerifiedCatalog = null;
      return undefined;
    }
    cachedVerifiedCatalog = parsed as unknown as RecordedMcpCatalog;
    return cachedVerifiedCatalog;
  } catch {
    cachedVerifiedCatalog = null;
    return undefined;
  }
};

const doctorExpectationForEnvironment = async (
  environment: Readonly<Record<string, string | undefined>>,
): Promise<DoctorExpectation> => {
  const inputProfile = parseMcpInputSchemaProfile(
    environment.REA_MCP_INPUT_SCHEMA_PROFILE,
  );
  const outputProfile = parseMcpOutputSchemaProfile(
    environment.REA_MCP_OUTPUT_SCHEMA_PROFILE,
  );
  const resolvedOutputProfile = resolveMcpOutputSchemaProfile(
    outputProfile.ok ? outputProfile.value : undefined,
  );
  const families = parseMcpToolFamilies(environment.REA_MCP_TOOL_FAMILIES);
  const selection = families.ok ? toolFamilyScope(families.value) : undefined;
  const catalogProfile = parseMcpToolCatalogProfile(
    environment.REA_MCP_TOOL_CATALOG_PROFILE,
  );
  const profiles: McpDoctorCatalogProfiles = {
    tool_catalog: catalogProfile.ok ? (catalogProfile.value ?? "full") : null,
    input_schema: inputProfile.ok ? (inputProfile.value ?? "compact") : null,
    output_schema: outputProfile.ok ? resolvedOutputProfile : null,
  };
  const progressive = profiles.tool_catalog === "hot-cold";
  if (
    selection === undefined &&
    RECORDED_CATALOG_DIGEST_PROFILES !== undefined
  ) {
    const recorded = readVerifiedRecordedMcpCatalog();
    const sessionTool = recorded?.tools.find(
      ({ name }) => name === "binary_session",
    );
    if (
      recorded !== undefined &&
      sessionTool !== undefined &&
      isRecord(sessionTool.outputSchema)
    ) {
      const baseCatalog: CatalogIdentitySnapshot = {
        counts: recorded.identity.counts,
        digests: RECORDED_CATALOG_DIGEST_PROFILES[resolvedOutputProfile],
      };
      const toolNames = recorded.tools.map(({ name }) => name);
      return {
        profiles,
        catalog: progressive
          ? progressiveCatalogIdentity(baseCatalog)
          : baseCatalog,
        expectedToolNames: progressive
          ? [
              ...toolNames.filter((name) => HOT_TOOL_NAMES.has(name)),
              DISCOVER_TOOLS.name,
            ]
          : toolNames,
        expectedPromptNames: recorded.prompts.map(({ name }) => name),
        binarySessionOutputSchema: sessionTool.outputSchema,
      };
    }
  }
  const { buildLiveMcpDoctorExpectation } =
    await import("./contracts/catalog/mcpDoctorCatalog.js");
  const live = buildLiveMcpDoctorExpectation(
    selection,
    resolvedOutputProfile,
    progressive,
  );
  return { ...live, profiles };
};

const captureStderr = () => {
  const retained = Buffer.allocUnsafe(MCP_STARTUP_POLICY.doctorStderrBytes);
  let retainedBytes = 0;
  let bytes = 0;
  let truncated = false;
  return {
    append(chunk: unknown) {
      const buffer = Buffer.isBuffer(chunk)
        ? chunk
        : Buffer.from(String(chunk), "utf8");
      bytes += buffer.byteLength;
      const remaining = retained.byteLength - retainedBytes;
      const copied = Math.min(remaining, buffer.byteLength);
      if (copied > 0) {
        buffer.copy(retained, retainedBytes, 0, copied);
        retainedBytes += copied;
      }
      if (copied < buffer.byteLength) truncated = true;
    },
    value: () => ({
      stderr: truncated
        ? new StringDecoder("utf8").write(retained.subarray(0, retainedBytes))
        : retained.toString("utf8", 0, retainedBytes),
      stderr_bytes: bytes,
      stderr_truncated: truncated,
    }),
  };
};

const cleanupFailureDetail = (cause: unknown): string => {
  const detail = `MCP stdio cleanup failed: ${errorMessage(cause)}`;
  if (!(cause instanceof AnalysisError) || !cause.cleanupIncomplete)
    return detail;
  const reason = cause.diagnostics?.reason;
  return [
    typeof reason === "string" ? `${detail} (${reason})` : detail,
    ...(cause.cleanupResources.length === 0
      ? []
      : [`retained resources: ${cause.cleanupResources.join(", ")}`]),
  ].join("; ");
};

const toolListFailureDetail = (cause: unknown): string | undefined => {
  const { setting, defaultBytes } = DEFAULT_MCP_TOOLS_LIST_PAGE_BUDGET;
  if (
    cause instanceof SdkError &&
    cause.code === SdkErrorCode.ListPaginationExceeded &&
    isRecord(cause.data) &&
    cause.data.method === "tools/list" &&
    Number.isSafeInteger(cause.data.listMaxPages)
  )
    return `Doctor reached its limit of ${String(cause.data.listMaxPages)} pages for tools/list before it received the whole tool list. If you lowered ${setting}, restore the default of ${String(defaultBytes)} bytes.`;
  if (!(cause instanceof ProtocolError)) return undefined;
  const parsed = analysisResourceErrorProjectionSchema.safeParse(cause.data);
  if (!parsed.success) return undefined;
  const limit = parsed.data.details?.limit;
  return isRecord(limit) && limit.environment === setting
    ? `${cause.message} ${parsed.data.remediation.action}`
    : undefined;
};

const doctorTransportDetail = (
  cause: unknown,
  budget: McpPhaseBudget,
  signal: AbortSignal,
): string => {
  const message = errorMessage(cause);
  const timedOut =
    (signal.aborted && cause === signal.reason) ||
    (cause instanceof SdkError && cause.code === SdkErrorCode.RequestTimeout);
  if (timedOut) return `${message} ${mcpDoctorDeadlineRecovery(budget)}`;
  const toolList = toolListFailureDetail(cause);
  if (toolList !== undefined)
    return `${toolList} After changing the setting, run rea mcp doctor --json again. You can ask your agent to help.`;
  if (
    cause instanceof AnalysisCapabilityUnavailableError &&
    cause.remediationAction !== undefined
  )
    return `${message} ${cause.remediationAction}`;
  return message;
};

const doctorTransportCheck = (
  cause: unknown,
  budget: McpPhaseBudget,
  signal: AbortSignal,
): McpDoctorCheck => ({
  name: "transport",
  ok: false,
  detail: doctorTransportDetail(cause, budget, signal),
});
