import { unknownTarget } from "../domain/targetIdentity.js";
import { capturedProviderOutput } from "../process/capturedProviderOutput.js";
import { decodeStrictUtf8 } from "../domain/strictUtf8.js";
import { WasmAdmissionError } from "./WasmAdmissionError.js";
import { HOST_PLATFORM } from "../platform/HostPlatform.js";
import { randomUUID } from "node:crypto";
import { access, stat, writeFile } from "node:fs/promises";
import { constants, type BigIntStats } from "node:fs";
import { join } from "node:path";
import { sameRegularFileState } from "../filesystem/RegularFile.js";
import type {
  WasmArtifactExecutionOptions,
  WasmArtifactExecution,
  WasmArtifactPort,
} from "../ports/wasm/WasmArtifactPort.js";
import { createAnalysisExecution } from "../ports/AnalysisProvider.js";
import { classifyProviderFailure } from "../providers/classifyProviderFailure.js";
import {
  completedStableArtifact,
  completedStableArtifactStream,
  readStableArtifact,
  streamStableArtifact,
  type StableArtifactSnapshot,
  ArtifactResourceScope,
  ArtifactResourceRetryFailure,
  AnalysisCleanupLeaseGroup,
  bindArtifactFileCleanup,
  ArtifactReaderFailure,
} from "../resources/index.js";
import type {
  AnalysisError,
  AnalysisCapturedOutput,
} from "../domain/analysisErrorBase.js";
import {
  AnalysisArtifactChangedError,
  AnalysisCapabilityUnavailableError,
  AnalysisInputError,
  AnalysisOutputError,
  cancelledBy,
  isAborted,
} from "../domain/analysisErrorCore.js";
import { isAbortOf } from "../process/SignalAbort.js";
import { ProviderCleanupError } from "../domain/providerCleanupError.js";
import { analysisErrorWithCleanupDependencies } from "../domain/analysisErrorCleanup.js";
import { analysisErrorWithCancellation } from "../domain/analysisErrorCancellation.js";
import { createEvidence } from "../domain/evidence.js";
import { createAnalysisExecutionEvidence } from "../domain/analysisObservation.js";
import { projectAnalysisError } from "../domain/analysisErrorProjection.js";
import {
  wasmArtifactSchema,
  WASM_TOOLS_RELEASE_LINE,
  WASM_TOOLS_SOURCE,
  WASM_TOOLS_SOURCE_COMMIT,
  WASM_TOOLS_VERSION,
  DEFAULT_WASM_COMMAND_TIMEOUT_MS,
  wasmResourceLimits,
  type InspectWasmArtifactInput,
  type WasmArtifact,
  type WasmToolsProfile,
} from "../domain/wasm/wasmArtifact.js";
import { err, ok, type Result } from "../domain/result.js";
import {
  WASM_TOOLS_COMMAND_ARGUMENTS,
  WASM_TOOLS_FEATURES,
} from "./WasmToolsInvocation.js";
import { runOwnedCommand } from "../process/OwnedCommand.js";
import {
  mergeEnvironmentOverrides,
  snapshotEnvironment,
} from "../process/snapshotEnvironment.js";
import { PrivateRuntimeRoot } from "../process/PrivateRuntimeRoot.js";
import {
  assertArtifactCommandPath,
  selectArtifactCommandPath,
  type ArtifactCommandPath,
} from "../process/ArtifactCommandPath.js";
import { WasmToolsRuntime } from "./WasmToolsRuntime.js";
import {
  WASM_TOOLS_PROVIDER_IDENTITY,
  admitWasmToolsVersion,
} from "./WasmToolsRelease.js";
import {
  wasmToolsFailureDialect,
  wasmToolsConfigurationRecoveryAction,
  type WasmToolsVersionProbe,
} from "./WasmToolsFailures.js";
import {
  WASM_TOOLS_PATH_SETTING,
  selectWasmToolsCommand,
} from "../process/wasmToolsCommand.js";
import { parseWasmToolsObjdump, type WasmSection } from "./WasmToolsObjdump.js";
import { parseWatModule } from "./WatModule.js";
import { associateWasmGlue } from "./WasmGlueAdapter.js";
import { errorMessage } from "../kernel/errorMessage.js";
import { sha256Hex } from "../kernel/sha256Hex.js";

type Launcher = NonNullable<Parameters<typeof runOwnedCommand>[2]>["launcher"];
type AcquiredGlue =
  | WasmArtifact["glue"][number]
  | {
      readonly artifact: WasmArtifact["glue"][number]["artifact"];
      readonly parse_status: "not-performed";
      readonly references: [];
    };
const OPERATION = "inspect_wasm_artifact";
const WASM_BINARY_MAGIC = [0x00, 0x61, 0x73, 0x6d] as const;
const hasWasmBinaryMagic = (bytes: Uint8Array): boolean =>
  WASM_BINARY_MAGIC.every((byte, index) => bytes[index] === byte);
const CHILD_ENVIRONMENT = { RUST_LOG: "off" } as const;

const customFailureOffset = (stderr: string): number | undefined => {
  const offset = /\(at offset 0x([\da-f]+)\)\s*$/u.exec(stderr)?.[1];
  return offset === undefined ? undefined : Number.parseInt(offset, 16);
};

const debugNameMetadata = (
  sections: readonly WasmSection[],
  customFailure: string | undefined,
): WasmArtifact["debug_name_metadata"] => {
  const names = sections.filter(
    (section) => section.kind === "Custom" && section.description === '"name"',
  );
  if (names.length === 0) return "not-present";
  if (customFailure === undefined) return "complete";
  const offset = customFailureOffset(customFailure);
  return offset !== undefined &&
    names.some((section) => offset >= section.start && offset <= section.end)
    ? "uninterpretable"
    : "unknown";
};

export class WasmToolsArtifactProvider implements WasmArtifactPort {
  readonly #resources = new ArtifactResourceScope();
  constructor(
    readonly environment: Readonly<NodeJS.ProcessEnv> = process.env,
    readonly launcher?: Launcher,
    readonly createRuntime: () => Promise<
      Pick<PrivateRuntimeRoot, "path" | "close">
    > = () => PrivateRuntimeRoot.create({ prefix: "rea-wasm-tools-" }),
    readonly selectCommand: typeof selectWasmToolsCommand = selectWasmToolsCommand,
  ) {}
  async close(): Promise<void> {
    try {
      await this.#resources.close();
    } catch (cause: unknown) {
      throw resourceCleanupFailure(cause);
    }
  }
  async inspect(
    input: InspectWasmArtifactInput,
    options?: WasmArtifactExecutionOptions,
  ): Promise<Result<WasmArtifactExecution, AnalysisError>> {
    const environment = snapshotEnvironment(
      this.environment,
      HOST_PLATFORM.platform,
    );
    try {
      return await this.#resources.run(() =>
        this.#inspect(input, environment, options),
      );
    } catch (cause: unknown) {
      if (cause instanceof ArtifactResourceRetryFailure)
        return err(resourceCleanupFailure(cause));
      if (
        cause instanceof ArtifactReaderFailure &&
        cause.reason === "unavailable" &&
        cause.cleanup === undefined
      )
        return err(this.#closedError());
      return err(
        classifyProviderFailure(
          cause,
          wasmToolsFailureDialect("artifact", input.path),
        ),
      );
    }
  }

  #closedError(): AnalysisCapabilityUnavailableError {
    return new AnalysisCapabilityUnavailableError(
      WASM_TOOLS_PROVIDER_IDENTITY.id,
      OPERATION,
      "Provider is closing",
    );
  }

  async #inspect(
    input: InspectWasmArtifactInput,
    environment: Readonly<NodeJS.ProcessEnv>,
    options?: WasmArtifactExecutionOptions,
  ): Promise<Result<WasmArtifactExecution, AnalysisError>> {
    const limits = wasmResourceLimits(input);
    let runtime: WasmToolsRuntime | undefined;
    let phase: "configuration" | "artifact" | "producer" = "configuration";
    let result: Result<WasmArtifactExecution, AnalysisError>;
    let capturedOutput: AnalysisCapturedOutput | undefined;
    let versionProbe: WasmToolsVersionProbe | undefined;
    let artifactInput: { path: string; field: (string | number)[] } = {
      path: input.path,
      field: ["path"],
    };
    let toolProfile: WasmToolsProfile | undefined;
    let admittedVersion = WASM_TOOLS_VERSION;
    let compatibleLimitation: string | undefined;
    let artifact: WasmArtifact["artifact"] | undefined;
    const candidates: WasmArtifact["candidates"] = [];
    const glue: AcquiredGlue[] = [];
    let validationState: "unknown" | "valid" = "unknown";
    const acquiredFacts = () => ({
      ...(artifact === undefined ? {} : { artifact }),
      ...(toolProfile === undefined ? {} : { tool_profile: toolProfile }),
      candidates: [...candidates],
      glue: [...glue],
    });
    const admittedIdentity = () => ({
      ...WASM_TOOLS_PROVIDER_IDENTITY,
      version: `wasm-tools@${admittedVersion}`,
    });
    const acquiredEvidence = () =>
      toolProfile === undefined
        ? undefined
        : createEvidence(
            artifact === undefined
              ? unknownTarget("not-observed")
              : {
                  path: artifact.path,
                  format: "file",
                  sha256: artifact.sha256,
                },
            admittedIdentity(),
            {
              operation: OPERATION,
              parameters: input,
              result: { ...acquiredFacts(), validation: validationState },
              confidence: "observed",
              locations: [{ kind: "artifact-path", path: input.path }],
              limitations: [
                artifact === undefined
                  ? "The selected WASM byte identity was not acquired. The admitted wasm-tools profile does not establish module validity or runtime behavior."
                  : validationState === "valid"
                    ? "wasm-tools validated the selected module, but inspection did not complete. Acquired file identities and glue references do not establish runtime loading or execution."
                    : "wasm-tools validation has no completed result. Acquired file identities and glue references do not establish module validity, runtime loading or execution.",
                ...(compatibleLimitation === undefined
                  ? []
                  : [compatibleLimitation]),
              ],
            },
          );
    const readSelectedInput = async (
      path: string,
      onCompleted: (snapshot: StableArtifactSnapshot) => void,
    ): Promise<StableArtifactSnapshot> => {
      try {
        const snapshot = await readStableArtifact(
          path,
          limits.inputBytes,
          options?.signal,
          undefined,
          this.#resources,
        );
        onCompleted(snapshot);
        return snapshot;
      } catch (cause: unknown) {
        const completed = completedStableArtifact(cause);
        if (completed !== undefined) onCompleted(completed);
        throw cause;
      }
    };
    const readIdentity = (path: string, maximumBytes: number) =>
      streamStableArtifact(path, maximumBytes, {
        retainBytes: () => 0,
        onChunk: () => {},
        chunkBytes: 1024 * 1024,
        signal: options?.signal,
        resourceScope: this.#resources,
      });
    const commandTimeoutMs =
      input.command_timeout_ms ??
      options?.commandTimeoutMs ??
      DEFAULT_WASM_COMMAND_TIMEOUT_MS;
    const commandTimeoutSource =
      input.command_timeout_ms !== undefined
        ? "request"
        : options?.commandTimeoutSource;
    const classifyFailure = (cause: unknown) =>
      classifyProviderFailure(
        cause,
        wasmToolsFailureDialect(
          phase,
          phase === "artifact" ? artifactInput.path : input.path,
          {
            commandTimeoutMs,
            ...(commandTimeoutSource === undefined
              ? {}
              : { commandTimeoutSource }),
            limits,
            inputField: artifactInput.field,
            observedOutput: capturedOutput,
            ...(versionProbe === undefined ? {} : { versionProbe }),
          },
        ),
      );
    try {
      if (isAborted(options?.signal))
        throw cancelledBy(OPERATION, options.signal);
      const selectedCommand = this.selectCommand(
        environment,
        HOST_PLATFORM.platform,
      );
      if (selectedCommand.status === "invalid-setting")
        throw new WasmAdmissionError("path_not_absolute", {
          setting: WASM_TOOLS_PATH_SETTING,
          configured: selectedCommand.configured,
        });
      if (selectedCommand.status === "missing")
        throw new WasmAdmissionError("executable_not_found", {
          setting: WASM_TOOLS_PATH_SETTING,
          checked: selectedCommand.checked.join("\n"),
        });
      const selection = await selectArtifactCommandPath(
        selectedCommand.path,
        options?.signal,
      );
      const executablePath = selection.resolvedPath;
      await access(executablePath, constants.X_OK);
      const initialStat = await stat(executablePath, { bigint: true });
      const binary = await readIdentity(executablePath, limits.toolBytes);
      const executable = {
        path: executablePath,
        sha256: binary.sha256,
        selection,
        initialStat,
      };
      const root = await this.createRuntime();
      runtime = new WasmToolsRuntime(root);
      const snapshotPath = join(root.path, "module.wasm");
      let snapshotHash: string | undefined;
      const verifySnapshot = async () => {
        if (snapshotHash === undefined) return;
        const bytes = await readIdentity(snapshotPath, limits.inputBytes);
        if (bytes.sha256 !== snapshotHash)
          throw new AnalysisArtifactChangedError(
            OPERATION,
            input.path,
            "Private WASM snapshot bytes changed.",
            { capturedOutput },
          );
      };
      const childEnvironment = mergeEnvironmentOverrides(
        environment,
        CHILD_ENVIRONMENT,
        HOST_PLATFORM.platform,
      );
      const execute = async (
        args: readonly string[],
        nonZeroExit: "fail" | "rejection" | "warning" = "fail",
      ) => {
        capturedOutput = undefined;
        await assertArtifactCommandPath(
          executable.selection,
          OPERATION,
          options,
        );
        const snapshot = await runOwnedCommand(
          {
            command: executable.selection.invocationPath,
            arguments: args,
            cwd: root.path,
            expectedCommand: null,
            runId: `rea-wasm-tools-${randomUUID()}`,
            hostEnvironment: childEnvironment,
          },
          {
            timeoutMs: commandTimeoutMs,
            diagnosticBytes: limits.outputBytes,
            acceptNonZeroExit: nonZeroExit !== "fail",
          },
          {
            ...(options?.signal === undefined
              ? {}
              : { signal: options.signal }),
            ...(this.launcher === undefined ? {} : { launcher: this.launcher }),
          },
        );
        capturedOutput = capturedProviderOutput(snapshot);
        const invalidUtf8Streams = [
          ...(snapshot.stdout.invalidUtf8 ? ["stdout"] : []),
          ...(snapshot.stderr.invalidUtf8 ? ["stderr"] : []),
        ];
        if (
          (snapshot.exitCode === 0 || nonZeroExit === "warning") &&
          invalidUtf8Streams.length > 0
        )
          throw new AnalysisOutputError(
            OPERATION,
            "wasm-tools output is not valid UTF-8; retained text contains replacement characters.",
            {
              capturedOutput,
              diagnostics: {
                tool: "wasm-tools",
                arguments: [...args],
                invalid_utf8_streams: invalidUtf8Streams,
              },
            },
          );
        await assertArtifactCommandPath(executable.selection, OPERATION, {
          ...(options?.signal === undefined ? {} : { signal: options.signal }),
          capturedOutput,
        });
        const currentStat = await stat(executable.path, {
          bigint: true,
        }).catch(() => undefined);
        if (
          currentStat === undefined ||
          !sameRegularFileState(executable.initialStat, currentStat)
        ) {
          const current = await readIdentity(executable.path, limits.toolBytes);
          if (current.sha256 !== executable.sha256)
            throw new AnalysisOutputError(
              OPERATION,
              "The wasm-tools executable changed during inspection.",
              { capturedOutput },
            );
        }
        await verifySnapshot();
        return snapshot;
      };
      versionProbe = {
        configuration_key: WASM_TOOLS_PATH_SETTING,
        selected_by: selectedCommand.source,
        executable_path: executable.path,
        tool: "wasm-tools",
        expected_version: WASM_TOOLS_VERSION,
        accepted_releases: WASM_TOOLS_RELEASE_LINE,
      };
      const version = await execute(["--version"]);
      const admission =
        version.exitCode === 0 && version.stderr.text === ""
          ? admitWasmToolsVersion(version.stdout.text)
          : undefined;
      if (admission === undefined || admission.status === "unsupported") {
        const reason = `${admission?.message ?? "Unsupported wasm-tools version banner"}; expected stdout from ${WASM_TOOLS_RELEASE_LINE} with empty stderr.`;
        throw new AnalysisCapabilityUnavailableError(
          WASM_TOOLS_PROVIDER_IDENTITY.id,
          OPERATION,
          reason,
          {
            userMessage: reason,
            diagnostics: versionProbe,
            capturedOutput: capturedProviderOutput(version),
            remediationAction: wasmToolsConfigurationRecoveryAction(),
          },
        );
      }
      if (admission.status === "compatible")
        compatibleLimitation = admission.limitation;
      admittedVersion = admission.version;
      versionProbe = undefined;
      toolProfile = {
        source: WASM_TOOLS_SOURCE,
        release: admittedVersion,
        source_commit:
          admittedVersion === WASM_TOOLS_VERSION
            ? WASM_TOOLS_SOURCE_COMMIT
            : null,
        commands: WASM_TOOLS_COMMAND_ARGUMENTS.map((args) => ({
          tool: "wasm-tools" as const,
          path: executable.path,
          sha256: executable.sha256,
          version_banner: version.stdout.text,
          arguments: [...args],
        })),
        timeout_ms: commandTimeoutMs,
        output_budget_bytes: limits.outputBytes,
      };
      capturedOutput = undefined;
      phase = "artifact";
      const selected = await readSelectedInput(input.path, (snapshot) => {
        const observed = {
          path: input.path,
          sha256: snapshot.sha256,
          bytes: snapshot.bytes.length,
        };
        artifact = observed;
        candidates.push(observed);
      });
      const seenCandidates = new Set([input.path]);
      for (const [index, path] of input.candidate_paths.entries()) {
        if (seenCandidates.has(path)) continue;
        seenCandidates.add(path);
        artifactInput = { path, field: ["candidate_paths", index] };
        try {
          const candidate = await readIdentity(path, limits.inputBytes);
          candidates.push({
            path,
            sha256: candidate.sha256,
            bytes: candidate.size,
          });
        } catch (cause: unknown) {
          const completed = completedStableArtifactStream(cause);
          if (completed !== undefined)
            candidates.push({
              path,
              sha256: completed.sha256,
              bytes: completed.size,
            });
          throw cause;
        }
      }
      for (const [index, path] of input.glue_paths.entries()) {
        artifactInput = { path, field: ["glue_paths", index] };
        const glueIndex = glue.length;
        const bytes = await readSelectedInput(path, (snapshot) => {
          glue.push({
            artifact: {
              path,
              sha256: snapshot.sha256,
              bytes: snapshot.bytes.length,
            },
            parse_status: "not-performed",
            references: [],
          });
        });
        const glueArtifact = {
          path,
          sha256: bytes.sha256,
          bytes: bytes.bytes.length,
        };
        try {
          const source = decodeStrictUtf8(bytes.bytes, "preserve");
          glue[glueIndex] = {
            artifact: glueArtifact,
            ...associateWasmGlue(
              source,
              path,
              candidates.map((candidate) => candidate.path),
            ),
          };
        } catch (cause: unknown) {
          glue[glueIndex] = {
            artifact: glueArtifact,
            parse_status: "failed",
            references: [],
          };
          throw cause;
        }
      }
      phase = "producer";
      const signal = options?.signal;
      await writeFile(snapshotPath, selected.bytes, {
        flag: "wx",
        mode: 0o400,
        ...(signal === undefined ? {} : { signal }),
      }).catch((cause: unknown) => {
        if (isAbortOf(cause, signal)) throw cancelledBy(OPERATION, signal);
        throw cause;
      });
      snapshotHash = selected.sha256;
      const [
        validateArguments,
        validateCustomArguments,
        objdumpArguments,
        printArguments,
        skeletonArguments,
      ] = WASM_TOOLS_COMMAND_ARGUMENTS;
      const rejectSelectedBytes = (
        facts: Readonly<Record<string, unknown>>,
        limitation: string,
        message: string,
        capturedOutput?: AnalysisCapturedOutput,
      ) =>
        new AnalysisInputError(
          OPERATION,
          {
            partialObservation: createEvidence(
              { path: input.path, format: "file", sha256: selected.sha256 },
              admittedIdentity(),
              {
                operation: OPERATION,
                parameters: input,
                result: {
                  ...acquiredFacts(),
                  validation: "rejected-by-selected-profile",
                  ...facts,
                },
                confidence: "observed",
                locations: [{ kind: "artifact-path", path: input.path }],
                limitations: [
                  limitation,
                  ...(compatibleLimitation === undefined
                    ? []
                    : [compatibleLimitation]),
                ],
              },
            ),
            ...(capturedOutput === undefined ? {} : { capturedOutput }),
          },
          [{ path: ["path"], reason: "invalid_format", message }],
        );
      if (!hasWasmBinaryMagic(selected.bytes))
        throw rejectSelectedBytes(
          { binary_magic: "absent" },
          "The selected bytes do not begin with the WebAssembly binary magic \\0asm, so they are not a binary module; wasm-tools was not run on them, because it would parse WebAssembly text instead. No inspection or target execution occurred.",
          "Selected bytes are not a binary WebAssembly module: they do not begin with \\0asm.",
        );
      const validation = await execute(validateArguments, "rejection");
      if (validation.exitCode !== 0) {
        const validationOutput = capturedProviderOutput(validation);
        throw rejectSelectedBytes(
          {
            exit_code: validationOutput.exit_code ?? null,
            stdout: validationOutput.stdout,
            stderr: validationOutput.stderr,
          },
          `wasm-tools rejected these exact selected bytes as a core module with --features ${WASM_TOOLS_FEATURES}; no complete inspection or target execution occurred. A WebAssembly component is outside this core-module profile.`,
          `Selected bytes failed wasm-tools core-module validation with --features ${WASM_TOOLS_FEATURES}; inspect retained upstream diagnostics.`,
          validationOutput,
        );
      }
      const unexpectedDiagnostics = (output: typeof validation) =>
        new AnalysisOutputError(
          OPERATION,
          "Unexpected wasm-tools diagnostic output.",
          {
            capturedOutput: capturedProviderOutput(output),
          },
        );
      if (validation.stdout.text !== "" || validation.stderr.text !== "")
        throw unexpectedDiagnostics(validation);
      validationState = "valid";
      const customValidation = await execute(
        validateCustomArguments,
        "warning",
      );
      if (
        customValidation.stdout.text !== "" ||
        (customValidation.exitCode === 0
          ? customValidation.stderr.text !== ""
          : !customValidation.stderr.text.startsWith("error: "))
      )
        throw unexpectedDiagnostics(customValidation);
      const customFailure =
        customValidation.exitCode === 0
          ? undefined
          : customValidation.stderr.text;
      const succeeded = async (args: readonly string[]) => {
        const output = await execute(args);
        if (output.stderr.text !== "") throw unexpectedDiagnostics(output);
        return output;
      };
      const dump = await succeeded(objdumpArguments);
      const wat = await succeeded(printArguments);
      const skeleton = await succeeded(skeletonArguments);
      for (const decoded of [wat, skeleton])
        if (!decoded.stdout.text.startsWith("(module"))
          throw new AnalysisOutputError(
            OPERATION,
            "Unexpected wasm-tools decoding output.",
            { capturedOutput: capturedProviderOutput(decoded) },
          );
      capturedOutput = capturedProviderOutput(wat);
      const {
        imports,
        exports,
        customSectionWarnings: printWarnings,
        interface: interfaceFacts,
      } = parseWatModule(wat.stdout.text, input.max_interface_bytes);
      capturedOutput = capturedProviderOutput(dump);
      const { sections, headers } = parseWasmToolsObjdump(
        dump.stdout.text,
        selected.bytes,
      );
      const customSectionWarnings = [
        ...(customFailure === undefined ? [] : [customFailure]),
        ...printWarnings,
      ].map((text) => ({ tool: "wasm-tools" as const, text }));
      const nameMetadata = debugNameMetadata(sections, customFailure);
      const optionalLimitations: string[] = [];
      if (nameMetadata === "uninterpretable")
        optionalLimitations.push(
          "wasm-tools could not fully interpret the optional WebAssembly name custom section. Decoded WAT may use names read before the failure and omits that section; its original bytes and section range remain available, and complete debug-name coverage remains unknown.",
        );
      else if (nameMetadata === "unknown")
        optionalLimitations.push(
          "wasm-tools stopped custom-section validation outside the name section, so complete debug-name coverage remains unknown.",
        );
      if (customSectionWarnings.length > 0)
        optionalLimitations.push(
          "wasm-tools reported optional custom-section interpretation warnings; exact warning output is retained in custom_section_warnings.",
        );
      const limitations = [
        "WAT is a decoded representation, not original source or proof of runtime behavior. wasm-tools prints the name section as identifiers rather than as a custom annotation, and other custom sections as annotations, so WAT does not establish original binary layout or round-trip byte identity. Original bytes and objdump section ranges remain authoritative.",
        "Imports and exports retain exact top-level wasm-tools WAT forms. Names remain escaped producer text.",
        "Section details are the wasm-tools skeleton WAT: declarations without function bodies or segment contents.",
        "JavaScript references are AST-observed static literals only. Candidate matches are associations, not proven data flow, URL-to-file identity or runtime loading. Computed references and aliases are not resolved.",
        "No target execution or implicit fetch. wasm-tools is a trusted local executable; SHA-256 identifies its bytes, not publisher authenticity. No OS memory sandbox is claimed.",
        `Each wasm-tools command has a ${String(commandTimeoutMs)} ms deadline and a ${String(limits.outputBytes)} byte combined output budget (max_output_bytes). The deadline is not a whole-inspection budget. Oversized output fails instead of producing truncated success.`,
        ...(compatibleLimitation === undefined ? [] : [compatibleLimitation]),
        ...optionalLimitations,
      ];
      const report = wasmArtifactSchema.parse({
        artifact,
        validation: "valid",
        sections,
        imports,
        exports,
        interface: interfaceFacts,
        debug_name_metadata: nameMetadata,
        custom_section_warnings: customSectionWarnings,
        headers,
        details: skeleton.stdout.text,
        wat: {
          text: wat.stdout.text,
          sha256: sha256Hex(wat.stdout.text),
          representation: "decoded-wat",
        },
        tool_profile: toolProfile,
        candidates,
        glue,
        runtime_execution: "not-performed",
        network_fetch: "not-performed",
        limitations,
      });
      result = ok(
        createAnalysisExecution(report, admittedIdentity(), {
          subject: {
            path: input.path,
            format: "file",
            sha256: selected.sha256,
          },
          locations: [{ kind: "artifact-path", path: input.path }],
          limitations,
        }),
      );
    } catch (cause: unknown) {
      const failure = classifyFailure(cause);
      if (failure.partialObservation === undefined) {
        const partial = acquiredEvidence();
        if (partial !== undefined) failure.retainPartialObservation(partial);
      }
      runtime?.retainCommandFailure(cause, failure, this.#resources);
      result = err(failure);
    }
    if (runtime !== undefined) {
      const cleanup = await this.#resources.release({
        kind: "lease",
        resource: runtime.path,
        lease: runtime.lease,
      });
      let partialObservation = result.ok
        ? undefined
        : result.error.partialObservation;
      if (
        result.ok &&
        (isAborted(options?.signal) || cleanup.kind === "failed")
      ) {
        partialObservation = createAnalysisExecutionEvidence(
          OPERATION,
          input,
          result.value,
          "observed",
        );
      }
      if (isAborted(options?.signal)) {
        result = err(
          analysisErrorWithCancellation(
            result.ok ? undefined : result.error,
            cancelledBy(
              OPERATION,
              options.signal,
              partialObservation === undefined ? {} : { partialObservation },
            ),
          ),
        );
      }
      if (cleanup.kind === "failed") {
        const cause = cleanup.cause;
        const retainedObservation = result.ok
          ? partialObservation
          : result.error.partialObservation;
        const failure = new ProviderCleanupError(
          WASM_TOOLS_PROVIDER_IDENTITY.id,
          [runtime.path],
          {
            reason: errorMessage(cause),
            previous_error: result.ok
              ? null
              : projectAnalysisError(result.error),
          },
          {
            operation: OPERATION,
            cause,
            ...(retainedObservation === undefined
              ? {}
              : { partialObservation: retainedObservation }),
          },
        );
        new AnalysisCleanupLeaseGroup(failure, [runtime.lease]);
        result = result.ok
          ? err(failure)
          : err(
              analysisErrorWithCleanupDependencies(
                result.error,
                failure,
                OPERATION,
              ),
            );
      }
    }
    return result;
  }
}

const resourceCleanupFailure = (cause: unknown): ProviderCleanupError => {
  const cleanup =
    cause instanceof ArtifactReaderFailure ? cause.cleanup : undefined;
  const failure = new ProviderCleanupError(
    WASM_TOOLS_PROVIDER_IDENTITY.id,
    cleanup?.resources ?? ["artifact-resources"],
    {
      reason: cleanup?.reason ?? errorMessage(cause),
    },
    { operation: OPERATION, cause },
  );
  bindArtifactFileCleanup(cause, failure);
  return failure;
};
