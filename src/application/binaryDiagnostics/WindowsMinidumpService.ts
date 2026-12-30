import { BinaryDiagnosticService } from "./BinaryDiagnosticService.js";
import { insideArtifact } from "./artifactRange.js";
import type {
  ExecutionOptions,
  ProviderIdentity,
} from "../../ports/AnalysisProvider.js";
import type { WindowsMinidumpPort } from "../../ports/binaryDiagnostics/WindowsMinidumpPort.js";
import type { AnalysisError } from "../../domain/analysisErrorBase.js";
import type { BinaryArchitecture } from "../../domain/binaryTargetTypes.js";
import { createEvidence, type Evidence } from "../../domain/evidence.js";
import {
  inspectWindowsMinidumpInputSchema,
  WINDOWS_MINIDUMP_ARCHITECTURES,
  windowsMinidumpSchema,
  type InspectWindowsMinidumpInput,
  type WindowsMinidump,
} from "../../domain/native/windowsMinidump.js";
import type { Result } from "../../domain/result.js";
import { callerAnalysisParameters } from "../AnalysisInput.js";
import {
  executeArtifactInspection,
  reportAtPath,
} from "../ArtifactInspectionExecution.js";

const OPERATION = "inspect_windows_minidump";

export class WindowsMinidumpService extends BinaryDiagnosticService<WindowsMinidumpPort> {
  inspect(
    input: unknown,
    options?: ExecutionOptions,
  ): Promise<Result<Evidence, AnalysisError>> {
    const selectedParameters = callerAnalysisParameters(input);
    return executeArtifactInspection(
      {
        operation: OPERATION,
        inputSchema: inspectWindowsMinidumpInputSchema,
        outputSchema: windowsMinidumpSchema,
        provider: this.provider,
        invalidOutputMessage:
          "Windows minidump provider returned malformed output or changed artifact identity.",
        validateReport: reportAtPath(validReport),
        buildEvidence: (report, identity, parameters) =>
          observedMinidumpEvidence(
            report,
            identity,
            selectedParameters(parameters),
          ),
      },
      input,
      options,
    );
  }
}

const observedMinidumpEvidence = (
  report: WindowsMinidump,
  identity: ProviderIdentity,
  parameters: Partial<InspectWindowsMinidumpInput>,
): Evidence => {
  const architectures: Readonly<
    Record<number, { evidence: BinaryArchitecture }>
  > = WINDOWS_MINIDUMP_ARCHITECTURES;
  const architecture =
    report.system === null
      ? undefined
      : architectures[report.system.processor_architecture]?.evidence;
  const { path, sha256 } = report.artifact;
  return createEvidence(
    {
      path,
      format: "file",
      ...(architecture === undefined ? {} : { architecture }),
      sha256,
    },
    identity,
    {
      operation: OPERATION,
      parameters,
      result: report,
      rawResult: null,
      confidence: "observed",
      limitations: report.limitations,
      locations: [{ kind: "artifact-path", path }],
    },
  );
};

const validReport = (
  report: WindowsMinidump,
  input: InspectWindowsMinidumpInput,
): boolean => {
  const {
    artifact,
    coverage,
    header,
    streams,
    system,
    threads,
    exception,
    modules,
    memory,
  } = report;
  const inside = insideArtifact(artifact.bytes);
  const contextInside = (
    context: WindowsMinidump["threads"][number]["context"],
  ): boolean =>
    inside(context.location) &&
    (context.registers?.every(({ location }) => inside(location)) ?? true);
  const registers =
    threads.reduce(
      (sum, thread) => sum + (thread.context.registers?.length ?? 0),
      0,
    ) + (exception?.context.registers?.length ?? 0);
  let unknownStreams = 0;
  for (const [index, stream] of streams.entries()) {
    if (
      stream.index !== index ||
      !inside(stream.entry_location) ||
      !inside(stream.location)
    )
      return false;
    if (stream.interpretation === "unknown") unknownStreams += 1;
  }
  return (
    artifact.bytes <= input.max_file_bytes &&
    modules.reduce((sum, module) => sum + module.name_location.bytes, 0) <=
      input.max_name_bytes &&
    coverage.examined_entries <= input.max_entries &&
    coverage.examined_entries ===
      streams.length +
        threads.length +
        modules.length +
        memory.length +
        registers &&
    header.stream_count === streams.length &&
    coverage.unknown_streams === unknownStreams &&
    inside(header.location) &&
    inside(header.directory_location) &&
    (system === null || inside(system.location)) &&
    threads.every(
      ({ index: threadIndex, entry_location, stack, context }, index) =>
        threadIndex === index &&
        inside(entry_location) &&
        (stack.location === null
          ? stack.declared_bytes !== undefined
          : inside(stack.location) &&
            (stack.declared_bytes === undefined ||
              stack.location.bytes === stack.declared_bytes)) &&
        contextInside(context),
    ) &&
    (exception === null ||
      (inside(exception.location) && contextInside(exception.context))) &&
    modules.every(
      (module, index) =>
        module.index === index &&
        inside(module.entry_location) &&
        inside(module.name_location) &&
        inside(module.cv_record_location) &&
        inside(module.misc_record_location),
    ) &&
    memory.every(
      ({ descriptor_location, location }) =>
        inside(descriptor_location) && inside(location),
    )
  );
};
