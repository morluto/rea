import { expect, it } from "vitest";

import {
  AnalysisInputError,
  AnalysisResourceConstraintError,
  AnalysisTargetFailureError,
} from "../../../src/domain/analysisErrorCore.js";
import { analysisErrorWithCleanupFailure } from "../../../src/domain/analysisErrorCleanup.js";
import { projectAnalysisError } from "../../../src/domain/analysisErrorProjection.js";
import { freezeJsonSnapshot } from "../../../src/domain/immutableJson.js";
import { ProviderCleanupError } from "../../../src/domain/providerCleanupError.js";
import {
  cliFailureOutcome,
  CliInputFailure,
  CliOutcome,
} from "../../../src/cliLogging.js";
import { sessionStatusOutcome } from "../../../src/cli/directAnalysisFailure.js";
import { createCli } from "../../../src/cli.js";
import { cliCommand, cliCommands } from "../../../src/cli/commandRegistry.js";
import { ArtifactOperationError } from "../../../src/domain/artifactOperationError.js";
import {
  MCP_TARGET_FAILURE_SPELLING,
  renderTargetFailureRecovery,
} from "../../../src/domain/targetFailure.js";
import { runWithAnalysisRefusalSpelling } from "../../../src/domain/analysisRefusalSpelling.js";
import { providerAlternativeRemediation } from "../../../src/domain/providerAlternativeRecovery.js";
import {
  cliRefusalSpelling,
  projectCliCommandOutput,
  projectCliInputFields,
} from "../../../src/cli/projectCliAnalysisResult.js";

const cli = createCli();

const commandProjectionContext = (name: string) => {
  const entry = cliCommand(cli, name);
  if (entry === undefined) throw new Error(`Expected ${name}`);
  return { operations: entry.operations, commands: cliCommands(cli) };
};

it("spells controls using the command named by the recovery", () => {
  const extract = cliRefusalSpelling(
    commandProjectionContext("extract-artifact"),
  );
  expect(extract.control("detail", "inspect_artifact")).toBe("--detail");
  expect(extract.control("evidence_output", "inspect_artifact")).toBe(
    "--evidence_output",
  );
  expect(extract.control("detail", "unregistered_operation")).toBe("detail");
  const inspect = cliRefusalSpelling(
    commandProjectionContext("inspect-artifact"),
  );
  expect(inspect.control("occurrence_ids", "extract_artifact")).toBe(
    "--occurrence-id",
  );
  expect(inspect.control("occurrence_ids", "inspect_artifact")).toBe(
    "occurrence_ids",
  );
});

const binding = {
  operation: "inspect_keyed_archive",
  fields: { path: "archive" },
  flags: {},
};

it("maps input fields once and keeps CLI source coordinates in their own envelope", () => {
  const outcome = cliFailureOutcome(
    new CliInputFailure(
      new AnalysisInputError("inspect_keyed_archive", undefined, [
        { path: ["path"], reason: "invalid_format" },
      ]),
      { path: "input.json", reason: "invalid-json" },
    ),
  );
  const seen: unknown[] = [];
  const mapped = outcome.projectFailure((failure) => {
    seen.push(failure);
    return projectCliInputFields(failure, binding);
  });
  expect(seen).toHaveLength(1);
  expect(seen[0]).not.toHaveProperty("input_path");
  const source = { input_path: "input.json", input_reason: "invalid-json" };
  const issues = [{ path: ["archive"], reason: "invalid_format" }];
  expect(mapped.value).toMatchObject({
    error: "Application workflow failed",
    ...source,
    details: { issues },
  });
  expect(mapped.value).not.toHaveProperty("details.input_path");
  expect(mapped.failurePayload).toMatchObject({
    details: { ...source, issues },
  });
  expect(mapped.projectFailure((failure) => failure)).toBe(mapped);
});

it("projects bound input fields without changing canonical facts or nested paths", () => {
  const original = freezeJsonSnapshot(
    projectAnalysisError(
      new AnalysisInputError("inspect_keyed_archive", undefined, [
        {
          path: ["path", "path", 0],
          reason: "invalid_format",
          observed: { path: "verbatim source" },
        },
        { path: ["root"], reason: "invalid_value", expected: ["main"] },
      ]),
    ),
  );
  const mapped = projectCliInputFields(original, binding);
  expect(mapped).toEqual({
    ...original,
    details: {
      ...original.details,
      issues: [
        {
          path: ["archive", "path", 0],
          reason: "invalid_format",
          observed: { path: "verbatim source" },
        },
        { path: ["root"], reason: "invalid_value", expected: ["main"] },
      ],
    },
  });
  expect(original.details?.issues).toMatchObject([
    { path: ["path", "path", 0] },
    { path: ["root"] },
  ]);
});

it("keeps cleanup history and retained output while binding the actionable primary issue", () => {
  const primary = new AnalysisInputError(
    "inspect_keyed_archive",
    {
      capturedOutput: {
        stdout: "retained source output",
        stderr: "",
        truncated: false,
      },
    },
    [{ path: ["path"], reason: "invalid_value" }],
  );
  const cleanup = new ProviderCleanupError(
    "fixture",
    ["owned-input"],
    {},
    {
      cleanup: { reason: "close denied", resources: ["owned-input"] },
    },
  );
  const original = freezeJsonSnapshot(
    projectAnalysisError(analysisErrorWithCleanupFailure(primary, cleanup)),
  );
  expect(original.code).toBe("cleanup_incomplete");
  const mapped = projectCliInputFields(original, binding);
  expect(mapped).toMatchObject({
    code: "cleanup_incomplete",
    details: {
      execution_failure: "invalid_request",
      issues: [{ path: ["archive"], reason: "invalid_value" }],
      diagnostics: {
        primary_error: { details: { issues: [{ path: ["path"] }] } },
      },
      captured_output: { stdout: "retained source output" },
    },
  });
  expect(mapped).toEqual({
    ...original,
    details: {
      ...original.details,
      issues: [{ path: ["archive"], reason: "invalid_value" }],
    },
  });
});

it("keeps a successful payload identical even when it contains a complete failure", () => {
  const value = freezeJsonSnapshot(
    projectAnalysisError(
      new AnalysisInputError("inspect_keyed_archive", undefined, [
        { path: ["path"], reason: "invalid_format" },
      ]),
    ),
  );
  const outcome = new CliOutcome(value);
  const selected = outcome.projectFailure((error) =>
    projectCliInputFields(error, binding),
  );
  const result = selected.projectFailure((error) =>
    projectCliCommandOutput(
      error,
      commandProjectionContext("inspect-keyed-archive"),
    ),
  );
  expect(result).toBe(outcome);
  expect(result.value).toBe(value);
  expect(result.failure).toBeUndefined();
});

it("leaves an unbound failure unchanged", () => {
  const targetError = projectAnalysisError(
    new AnalysisInputError("open_binary", undefined, [
      { path: ["path"], reason: "invalid_format" },
    ]),
  );
  expect(projectCliInputFields(targetError, binding)).toBe(targetError);
  const unbound = projectAnalysisError(
    new AnalysisInputError("inspect_keyed_archive", undefined, [
      { path: ["root"], reason: "invalid_value" },
    ]),
  );
  expect(projectCliInputFields(unbound, binding)).toBe(unbound);
});

it("projects secondary failures without rewriting unknown entries or untagged data", () => {
  const context = commandProjectionContext("compare");
  const comparison = projectAnalysisError(
    new AnalysisInputError("compare_bundles", {
      related: { parameters: ["record_pairs"] },
    }),
  );
  const data = { details: comparison.details ?? {} };
  const future = {
    code: "future_failure",
    details: { issues: [{ path: ["path"] }] },
  };
  const primary = projectAnalysisError(
    new AnalysisInputError("compare_bundles"),
  );
  const original = freezeJsonSnapshot({
    ...primary,
    details: {
      ...primary.details,
      secondary_failures: [null, data, future, comparison],
    },
  });
  const projected = projectCliCommandOutput(original, context);
  expect(projected.details?.secondary_failures).toEqual([
    null,
    data,
    future,
    {
      ...comparison,
      details: {
        ...comparison.details,
        related_cli_flags: { record_pairs: "--record-pairs" },
      },
    },
  ]);
  expect(projectCliCommandOutput(projected, context)).toBe(projected);
});

it("renders a generated per-call budget recovery in the command's spelling and keeps authored recovery", () => {
  const context = commandProjectionContext("inspect-pe-resources");
  const spelling = cliRefusalSpelling(context);
  const refusal = () =>
    new AnalysisResourceConstraintError(
      "inspect_pe_resources",
      "capacity",
      "Reads exceed max_file_bytes.",
      null,
      {
        retryable: false,
        limit: {
          control_kind: "parameter",
          parameter: "max_file_bytes",
          effective_value: 4096,
          unit: "bytes",
          minimum: 64,
          maximum: 8192,
          default_value: 4096,
          applies_at: "next_call",
          required_value: 5000,
        },
      },
    );
  const action = (error: AnalysisResourceConstraintError) =>
    runWithAnalysisRefusalSpelling(
      spelling,
      () => projectAnalysisError(error).remediation.action,
    );

  expect(action(refusal())).toBe(
    "inspect_pe_resources reached its max_file_bytes budget of 4096 bytes. Pass a larger --max-file-bytes on the next rea inspect-pe-resources run (at least 5000 bytes; range 64..8192 bytes), then retry.",
  );
  expect(projectAnalysisError(refusal()).remediation.action).toContain(
    "Pass a larger max_file_bytes on the next inspect_pe_resources call",
  );
  const authored =
    "Producer note. Pass a larger max_file_bytes on the next inspect_pe_resources call.";
  expect(
    action(
      new AnalysisResourceConstraintError(
        "inspect_pe_resources",
        "capacity",
        "Reads exceed max_file_bytes.",
        null,
        { retryable: false, remediationAction: authored },
      ),
    ),
  ).toBe(authored);
});

it("spells an input refusal with the CLI command and drops the MCP catalog clause", () => {
  const context = commandProjectionContext("inspect-pe-resources");
  const projected = projectAnalysisError(
    new AnalysisInputError("inspect_pe_resources", undefined, [
      { path: ["path"], reason: "invalid_value" },
    ]),
  );
  const cliProjected = projectCliCommandOutput(projected, context);
  expect(cliProjected.remediation.action).toContain("rea inspect-pe-resources");
  expect(cliProjected.remediation.action).not.toContain("inspect_pe_resources");
  expect(cliProjected.remediation.action).not.toContain("tools/list");
});

it("renders related_cli_flags and related_cli_commands from the CLI command registry across command shapes", () => {
  const entries = cliCommands(cli);
  const inspectEntry = cliCommand(cli, "inspect");
  const compareEntry = cliCommand(cli, "compare");
  const inspectArtifactEntry = cliCommand(cli, "inspect-artifact");
  if (
    inspectEntry === undefined ||
    compareEntry === undefined ||
    inspectArtifactEntry === undefined
  )
    throw new Error("Expected registered CLI commands");

  const integrityFailure = projectAnalysisError(
    new ArtifactOperationError("inspect_artifact", "integrity", {
      logicalPath: "main.js",
      unpacked: false,
      declaredSha256: "a".repeat(64),
      calculatedSha256: "b".repeat(64),
    }),
  );
  expect(integrityFailure.details).toMatchObject({
    related_parameters: ["integrity_policy"],
  });
  expect(JSON.stringify(integrityFailure)).not.toContain("--integrity-policy");
  expect(
    projectCliCommandOutput(integrityFailure, {
      operations: inspectArtifactEntry.operations,
      commands: entries,
    }),
  ).toMatchObject({
    details: {
      related_cli_flags: { integrity_policy: "--integrity-policy" },
    },
  });

  const operationRefs = projectAnalysisError(
    new AnalysisInputError("procedure_pseudo_code", {
      related: {
        operations: [
          "analyze_function",
          "procedure_pseudo_code",
          "search_procedures",
          "inspect_plist",
          "inspect_wasm_artifact",
          "inspect_native_load_image",
          "analyze_javascript_application",
          "list_procedures",
          "open_binary",
        ],
      },
    }),
  );
  expect(
    projectCliCommandOutput(operationRefs, {
      operations: inspectEntry.operations,
      commands: entries,
    }),
  ).toMatchObject({
    details: {
      related_cli_commands: {
        analyze_function: "rea function",
        procedure_pseudo_code: "rea decompile",
        search_procedures: "rea search --kind procedures",
        inspect_plist: "rea inspect-plist",
        inspect_wasm_artifact: "rea inspect-wasm-artifact",
        inspect_native_load_image: "rea inspect-native-load-image",
        analyze_javascript_application: "rea analyze-javascript-application",
      },
    },
  });

  const compareFailure = sessionStatusOutcome({
    ok: false,
    error: new AnalysisInputError("compare_bundles", {
      related: { parameters: ["record_pairs"] },
    }),
  });
  const mapped = compareFailure.projectFailure((failure) =>
    projectCliCommandOutput(failure, {
      operations: compareEntry.operations,
      commands: entries,
    }),
  );
  expect(mapped.value).toEqual({ error: mapped.failurePayload });
  expect(mapped.value).toMatchObject({
    error: {
      details: { related_cli_flags: { record_pairs: "--record-pairs" } },
    },
  });
});

it("names a flattened member flag or the JSON flag for its containing group", () => {
  const commands = cliCommands(cli);
  const project = (command: string, limit: Record<string, string>) => {
    const entry = cliCommand(cli, command);
    if (entry === undefined) throw new Error(`Missing command ${command}`);
    const failure = projectAnalysisError(
      new AnalysisResourceConstraintError(
        command,
        "capacity",
        "Over budget",
        null,
      ),
    );
    return projectCliCommandOutput(
      { ...failure, details: { ...failure.details, limit } },
      { operations: entry.operations, commands },
    ).details?.limit;
  };
  expect(
    project("inspect-web-network-capture", {
      control_kind: "parameter",
      parameter: "protobuf.schema.message_type",
    }),
  ).toEqual({
    control_kind: "parameter",
    parameter: "protobuf.schema.message_type",
    cli_flag: "--protobuf-message",
  });
  expect(
    project("inspect-binary-layout", {
      setting: "pwntools.max_input_bytes",
      parameter: "producer_limits.input_bytes",
    }),
  ).toEqual({
    setting: "pwntools.max_input_bytes",
    parameter: "producer_limits.input_bytes",
    cli_flag: "--producer-limits",
  });
  const unavailable = {
    control_kind: "parameter",
    parameter: "source_map_limits.fetch_bytes",
  };
  expect(project("trace-web-source-location", unavailable)).toEqual(
    unavailable,
  );
});

it("names a target failure's alternative operations and providers in each adapter's spelling", () => {
  const context = commandProjectionContext("inspect-artifact");
  const projected = projectAnalysisError(
    new AnalysisTargetFailureError(
      "inspect_artifact",
      "/selected/app",
      {
        kind: "unsupported",
        format: "directory",
        detail: "No container format claims the directory",
        undecodedContent: false,
      },
      {
        related: {
          operations: ["inspect_desktop_application"],
          providers: ["ghidra"],
        },
      },
    ),
  );
  const facts = {
    operation: "inspect_artifact",
    kind: "unsupported" as const,
    format: "directory",
    alternatives: {
      operations: ["inspect_desktop_application"],
      providers: ["ghidra"],
    },
  };
  expect(projected).toMatchObject({
    remediation: {
      action: renderTargetFailureRecovery(facts, MCP_TARGET_FAILURE_SPELLING),
    },
    details: {
      related_operations: ["inspect_desktop_application"],
      related_providers: ["ghidra"],
    },
  });
  expect(projected.remediation.action).toContain("inspect_artifact");
  expect(projected.remediation.action).toContain("inspect_desktop_application");
  expect(projected.remediation.action).toContain(
    'open_binary with provider_id "ghidra"',
  );
  const cliProjected = projectCliCommandOutput(projected, context);
  expect(cliProjected).toMatchObject({
    remediation: {
      action: renderTargetFailureRecovery(facts, {
        operation: (op) =>
          op === "inspect_artifact"
            ? "rea inspect-artifact"
            : "rea inspect-desktop-application",
        provider: (providerId) => `--provider ${providerId}`,
      }),
    },
  });
  expect(cliProjected.remediation.action).toContain("rea inspect-artifact");
  expect(cliProjected.remediation.action).toContain(
    "rea inspect-desktop-application",
  );
  expect(cliProjected.remediation.action).toContain("--provider ghidra");
});

it("rewrites target recovery when cleanup drops the retry hint", () => {
  const context = commandProjectionContext("inspect-artifact");
  const projected = projectAnalysisError(
    new AnalysisTargetFailureError(
      "inspect_artifact",
      "/selected/app",
      {
        kind: "malformed",
        format: "zip",
        detail: "ZIP archive is malformed: bad crc",
      },
      { cleanup: { reason: "close failed", resources: ["/selected/app"] } },
    ),
  );
  expect(projected).toMatchObject({
    code: "cleanup_incomplete",
    details: { failure_kind: "malformed", format: "zip" },
  });
  expect(projected.retry_class).not.toBe("same_call");
  expect(projected.remediation.action).toContain("inspect_artifact");
  const cliProjected = projectCliCommandOutput(projected, context);
  expect(cliProjected.remediation.action).toContain("rea inspect-artifact");
  expect(cliProjected.remediation.action).not.toContain("inspect_artifact");
});

it("omits MCP-only alternative operations from CLI target failure recovery", () => {
  const context = commandProjectionContext("inspect-analysis-view");
  const projected = projectAnalysisError(
    new AnalysisTargetFailureError(
      "inspect_analysis_view",
      "/selected/evidence.json",
      {
        kind: "unsupported",
        format: "evidence",
        detail:
          "inspect_recorded_crash Evidence does not expose analysis views",
        undecodedContent: false,
      },
      {
        related: {
          operations: ["get_evidence_bundle"],
        },
      },
    ),
  );
  const cliProjected = projectCliCommandOutput(projected, context);
  expect(cliProjected.remediation.action).toBe(
    renderTargetFailureRecovery(
      {
        operation: "inspect_analysis_view",
        kind: "unsupported",
        format: "evidence",
      },
      {
        operation: () => "rea inspect-analysis-view",
        provider: (providerId) => `--provider ${providerId}`,
      },
    ),
  );
  expect(cliProjected.remediation.action).toContain(
    "rea inspect-analysis-view",
  );
  expect(cliProjected.remediation.action).not.toContain("get_evidence_bundle");
  expect(cliProjected.remediation.action).not.toContain(
    "export_evidence_bundle",
  );
});

it("retains mapped CLI alternatives beside MCP-only target recovery operations", () => {
  const context = commandProjectionContext("inspect-analysis-view");
  const projected = projectAnalysisError(
    new AnalysisTargetFailureError(
      "inspect_analysis_view",
      "/selected/evidence.json",
      {
        kind: "unsupported",
        format: "evidence",
        detail:
          "inspect_recorded_crash Evidence does not expose analysis views",
        undecodedContent: false,
      },
      {
        related: {
          operations: ["get_evidence_bundle", "export_evidence_bundle"],
        },
      },
    ),
  );
  const cliProjected = projectCliCommandOutput(projected, context);
  expect(cliProjected.remediation.action).toContain(
    "Use rea evidence-export for this target.",
  );
  expect(cliProjected.remediation.action).not.toContain(
    "Choose another operation or provider",
  );
  expect(cliProjected.remediation.action).toContain(
    "rea inspect-analysis-view",
  );
  expect(cliProjected.remediation.action).not.toContain("get_evidence_bundle");
  expect(cliProjected.remediation.action).not.toContain(
    "export_evidence_bundle",
  );
});

it("rewrites conflict recovery input names to CLI flags even after renaming details.inputs", () => {
  const context = commandProjectionContext("inspect-il2cpp-metadata");
  const projected = projectAnalysisError(
    new AnalysisTargetFailureError(
      "inspect_il2cpp_metadata",
      "/selected/global-metadata.dat",
      {
        kind: "conflict",
        format: "il2cpp-metadata",
        detail: "code-registration-not-found: no registration matched",
        inputs: [
          { field: "path", path: "/selected/global-metadata.dat" },
          { field: "binary_path", path: "/selected/GameAssembly.dylib" },
        ],
      },
    ),
  );
  expect(projected.remediation.action).toContain("(path, binary_path)");

  const fieldProjected = projectCliInputFields(projected, {
    operation: "inspect_il2cpp_metadata",
    fields: { binary_path: "binary" },
    flags: { binary_path: "--binary" },
    operations: context.operations,
  });
  const cliProjected = projectCliCommandOutput(fieldProjected, context);
  expect(cliProjected).toMatchObject({
    details: {
      inputs: [
        { field: "path", path: "/selected/global-metadata.dat" },
        { field: "binary", path: "/selected/GameAssembly.dylib" },
      ],
    },
  });
  expect(cliProjected.remediation.action).toContain("(path, --binary)");
  expect(cliProjected.remediation.action).not.toContain("binary_path");

  const directProjected = projectCliCommandOutput(projected, context);
  expect(directProjected.remediation.action).toContain("(path, --binary)");
  expect(directProjected.remediation.action).not.toContain("binary_path");
});

it.each([
  {
    label: "selected COM",
    selection: { format: "dos-com" },
    flags: ['--target-format "dos-com"'],
  },
  {
    label: "vector-derived raw image",
    selection: {
      format: "raw-binary",
      architecture: "arm",
      base_address: "0x8000000",
      architecture_variant: "armv7-m",
      vector_table_address: "0x8000000",
    },
    flags: [
      '--target-format "raw-binary"',
      '--architecture "arm"',
      '--base-address "0x8000000"',
      '--architecture-variant "armv7-m"',
      '--vector-table-address "0x8000000"',
    ],
  },
  {
    label: "explicit raw entry",
    selection: {
      format: "raw-binary",
      architecture: "6502",
      entry_point: "0x8000",
    },
    flags: [
      '--target-format "raw-binary"',
      '--architecture "6502"',
      '--entry-point "0x8000"',
    ],
  },
  {
    label: "selected Intel HEX program",
    selection: {
      format: "intel-hex-program",
      architecture: "arm",
      architecture_variant: "armv7-m",
      vector_table_address: "0x8000a80",
    },
    flags: [
      '--target-format "intel-hex-program"',
      '--architecture "arm"',
      '--architecture-variant "armv7-m"',
      '--vector-table-address "0x8000a80"',
    ],
  },
])(
  "spells a provider alternative for $label with CLI commands and flags",
  ({ selection, flags }) => {
    const context = commandProjectionContext("search-bytes");
    const spelling = cliRefusalSpelling(context);
    const action = runWithAnalysisRefusalSpelling(spelling, () =>
      providerAlternativeRemediation({
        operation: "search_bytes",
        providerId: "ghidra",
        targetPath: "/selected/target",
        selection,
      }),
    );
    expect(action).not.toContain("open_binary");
    expect(action).toContain("--provider ghidra");
    expect(action).toContain('select path "/selected/target"');
    for (const flag of flags) expect(action).toContain(flag);
    expect(action).toContain("then retry the next rea search-bytes run");
    expect(action).not.toContain("search_bytes");
  },
);

it("leaves the MCP provider alternative as the open_binary call", () => {
  const action = providerAlternativeRemediation({
    operation: "search_bytes",
    providerId: "ghidra",
    targetPath: "/tmp/sample.com",
    selection: {},
  });
  expect(action).toContain('open_binary with provider_id "ghidra"');
  expect(action).toContain('path "/tmp/sample.com"');
});
