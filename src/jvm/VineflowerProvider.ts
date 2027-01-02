import { randomUUID } from "node:crypto";
import { mkdir, mkdtemp, realpath, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { extname, join, relative } from "node:path";
import {
  createAnalysisExecution,
  type RequestAnalysisPort,
  type AnalysisExecution,
  type ExecutionOptions,
  type ProviderAvailability,
} from "../ports/AnalysisProvider.js";
import {
  ArtifactResourceScope,
  AnalysisCleanupLease,
  SafeOutputTree,
  SafeOutputTreeCreationFailure,
  assertPathIdentity,
  readDirectoryIdentity,
  type DirectoryIdentity,
} from "../resources/index.js";
import { createAnalysisExecutionEvidence } from "../domain/analysisObservation.js";
import type { Evidence } from "../domain/evidence.js";
import { classifyProviderFailure } from "../providers/classifyProviderFailure.js";
import { capturedProviderOutput } from "../process/capturedProviderOutput.js";
import { errorMessage } from "../kernel/errorMessage.js";
import {
  vineflowerFailureDialect,
  withVineflowerDeadline,
  VERSION_PROBE_LIMITS,
  type VineflowerCommandLimits,
  TIMEOUT_MS,
} from "./VineflowerFailure.js";
import { retainOwnedCommandCleanup } from "../providers/OwnedCommandCleanup.js";
import type {
  AnalysisError,
  AnalysisCapturedOutput,
} from "../domain/analysisErrorBase.js";
import {
  AnalysisCapabilityUnavailableError,
  AnalysisOutputError,
  cancelledBy,
  carriedReason,
} from "../domain/analysisErrorCore.js";
import { analysisErrorWithCleanupDependencies } from "../domain/analysisErrorCleanup.js";
import { AbortedWait, waitForAbortable } from "../process/AbortablePromise.js";
import {
  VINEFLOWER_DIAGNOSTIC_BYTES,
  jvmResultSchemas,
  type JvmDecompilationInput,
  type JvmDecompilationResult,
  type JvmRequest,
  type JvmOperation,
} from "../domain/jvm/jvmAnalysis.js";
import { ProviderCleanupError } from "../domain/providerCleanupError.js";
import { err, ok, type Result } from "../domain/result.js";
import {
  prepareOwnedCommand,
  runOwnedCommand,
} from "../process/OwnedCommand.js";
import type { ProviderProcessSnapshot } from "../process/ProviderProcess.js";
import { snapshotEnvironment } from "../process/snapshotEnvironment.js";
import { HOST_PLATFORM } from "../platform/HostPlatform.js";
import {
  parseVineflowerVersion,
  resolveVineflowerCommand,
  inspectVineflowerAvailability,
} from "./VineflowerConfiguration.js";
import {
  checkJvmCancellation,
  JvmMetadataBudget,
  jvmInputFailure,
  publishJvmSources,
  snapshotJvmFile,
  verifyJvmSnapshots,
  type JvmSnapshot,
} from "./VineflowerFiles.js";
import { VINEFLOWER_PROVIDER_IDENTITY } from "./VineflowerProviderIdentity.js";
import { recordJvmSourceExport } from "./VineflowerEvidence.js";

const JAVA_VIEW_OPTIONS = [
  "--include-runtime=current",
  "--include-classpath=0",
  "--kt-enable=0",
  "--remove-synthetic=0",
  "--decompile-inner=0",
  "--skip-extra-files=1",
  "--bytecode-source-mapping=1",
  "--log-level=warn",
] as const;

type Resources = {
  operation: JvmOperation;
  scope: ArtifactResourceScope;
  lease?: AnalysisCleanupLease;
  publishedEvidence?: Evidence;
  commandLimits: VineflowerCommandLimits;
  capturedOutput?: AnalysisCapturedOutput;
  root?: string;
  rootIdentity?: DirectoryIdentity;
  inputs?: SafeOutputTree;
  output?: SafeOutputTree;
};

const decompilationLimits = (
  input: JvmDecompilationInput,
): VineflowerCommandLimits => ({
  kind: "decompile",
  timeoutMs: TIMEOUT_MS,
  diagnosticBytes:
    input.producer_limits?.diagnostic_bytes ?? VINEFLOWER_DIAGNOSTIC_BYTES,
});

export class VineflowerProvider implements RequestAnalysisPort<JvmRequest> {
  readonly #platform: NodeJS.Platform;
  readonly #environment: Readonly<Record<string, string | undefined>>;
  #tail: Promise<void> = Promise.resolve();
  #closing = false;
  #pending: Resources | undefined;

  constructor(
    options: {
      readonly environment?: Readonly<Record<string, string | undefined>>;
      readonly platform?: NodeJS.Platform;
    } = {},
  ) {
    this.#platform = options.platform ?? HOST_PLATFORM.platform;
    this.#environment = snapshotEnvironment(
      options.environment ?? process.env,
      this.#platform,
    );
  }

  async inspectAvailability(
    signal?: AbortSignal,
  ): Promise<ProviderAvailability> {
    return inspectVineflowerAvailability({
      environment: this.#environment,
      platform: this.#platform,
      closing: this.#closing,
      pending: this.#pending !== undefined,
      signal,
    });
  }

  execute(
    request: JvmRequest,
    options?: ExecutionOptions,
  ): Promise<Result<AnalysisExecution, AnalysisError>> {
    const run = this.#tail.then(() =>
      this.#closing
        ? err(
            new AnalysisCapabilityUnavailableError(
              "vineflower",
              request.operation,
              "Provider is closed",
            ),
          )
        : this.#execute(request, options),
    );
    this.#tail = run.then(
      () => undefined,
      () => undefined,
    );
    return run;
  }

  async #execute(
    request: JvmRequest,
    options?: ExecutionOptions,
  ): Promise<Result<AnalysisExecution, AnalysisError>> {
    const previous = await waitForAbortable(this.#retire(), options?.signal);
    if (previous instanceof AbortedWait)
      return err(
        cancelledBy(request.operation, carriedReason(previous.carried)),
      );
    if (previous !== undefined) return err(previous);
    const resources: Resources = {
      operation: request.operation,
      scope: new ArtifactResourceScope(),
      commandLimits: VERSION_PROBE_LIMITS,
    };
    const timeoutMs =
      request.operation === "inspect_jvm_decompiler"
        ? VERSION_PROBE_LIMITS.timeoutMs
        : TIMEOUT_MS;
    let deadline: AbortSignal | undefined;
    let signal = options?.signal;
    let result: AnalysisExecution | undefined;
    let failure: AnalysisError | undefined;
    try {
      checkJvmCancellation(signal, request.operation);
      if (request.operation === "decompile_jvm_artifact") {
        await reserveSourceOutput(resources, request.input.output_directory);
      }
      const command = await resolveVineflowerCommand(
        this.#environment,
        this.#platform,
        request.operation,
      );
      await prepareOwnedCommand(signal);
      deadline = AbortSignal.timeout(timeoutMs);
      signal =
        options?.signal === undefined
          ? deadline
          : AbortSignal.any([options.signal, deadline]);
      const versionRun = await this.#run(
        command.command,
        ["--help"],
        resources,
        { limits: VERSION_PROBE_LIMITS, signal },
      );
      const version = parseVineflowerVersion(
        versionRun.stdout.text,
        versionRun.stderr.text,
        request.operation,
      );
      const client = {
        command: command.command,
        command_source: command.commandSource,
        version,
      };
      if (request.operation === "inspect_jvm_decompiler")
        result = createAnalysisExecution(
          jvmResultSchemas.inspect_jvm_decompiler.parse({ client }),
          { ...VINEFLOWER_PROVIDER_IDENTITY, version },
        );
      else {
        result = await this.#decompile(
          request.input,
          client,
          resources,
          signal,
        );
        await this.#cleanupWorkspace(resources);
        checkJvmCancellation(signal);
        await resources.output!.commit(signal);
      }
    } catch (cause: unknown) {
      const pending = retainOwnedCommandCleanup(
        cause,
        resources.scope.forCloseOwners(),
        "vineflower",
        request.operation,
      );
      failure = classifyProviderFailure(
        cause,
        vineflowerFailureDialect(
          request.operation,
          resources.commandLimits,
          signal,
        ),
      );
      if (resources.capturedOutput !== undefined)
        failure.retainCapturedOutput(resources.capturedOutput);
      if (deadline?.aborted && Object.is(signal?.reason, deadline.reason))
        failure = withVineflowerDeadline(
          failure,
          request.operation,
          timeoutMs,
          deadline,
        );
      for (const dependency of pending)
        failure = analysisErrorWithCleanupDependencies(
          failure,
          dependency,
          request.operation,
        );
    }
    return this.#finish(request, resources, result, failure);
  }

  async #finish(
    request: JvmRequest,
    resources: Resources,
    result: AnalysisExecution | undefined,
    failure: AnalysisError | undefined,
  ): Promise<Result<AnalysisExecution, AnalysisError>> {
    this.#pending = resources;
    const cleanup = await this.#retire();
    if (cleanup !== undefined) {
      if (result !== undefined && resources.output?.published) {
        resources.publishedEvidence = createAnalysisExecutionEvidence(
          request.operation,
          request.input,
          result,
          "derived",
        );
        cleanup.retainPartialObservation(resources.publishedEvidence);
        failure?.retainPartialObservation(resources.publishedEvidence);
      }
      return err(
        failure === undefined
          ? cleanup
          : analysisErrorWithCleanupDependencies(
              failure,
              cleanup,
              request.operation,
            ),
      );
    }
    if (
      failure !== undefined &&
      !(resources.output?.published && result !== undefined)
    )
      return err(failure);
    return result === undefined
      ? err(
          new AnalysisOutputError(
            request.operation,
            "No provider result was produced",
          ),
        )
      : ok(result);
  }

  async #decompile(
    input: JvmDecompilationInput,
    client: JvmDecompilationResult["client"],
    resources: Resources,
    signal?: AbortSignal,
  ): Promise<AnalysisExecution> {
    resources.root = await mkdtemp(join(tmpdir(), "rea-vineflower-"));
    resources.rootIdentity = await readDirectoryIdentity(resources.root);
    resources.root = await realpath(resources.root);
    try {
      resources.inputs = await SafeOutputTree.create(
        join(resources.root, "inputs"),
      );
    } catch (cause: unknown) {
      if (cause instanceof SafeOutputTreeCreationFailure)
        resources.inputs = cause.tree;
      throw cause;
    }
    const archiveOutput = extname(input.path).toLowerCase() !== ".class";
    const outputName = archiveOutput ? "generated.zip" : "generated";
    const staging = join(resources.root, outputName);
    if (!archiveOutput) await mkdir(staging, { mode: 0o700 });
    const stagingIdentity = archiveOutput
      ? undefined
      : await readDirectoryIdentity(staging);
    const target = await snapshotJvmFile(
      resources.scope,
      resources.inputs,
      { path: input.path },
      signal,
    );
    const dependencies: JvmSnapshot[] = [];
    const budget = new JvmMetadataBudget();
    for (const [index, path] of input.classpath.entries()) {
      budget.add(path);
      dependencies.push(
        await snapshotJvmFile(
          resources.scope,
          resources.inputs,
          { path, dependencyIndex: index },
          signal,
        ),
      );
    }
    const arguments_ = [
      archiveOutput ? "--file" : "--folder",
      ...JAVA_VIEW_OPTIONS,
      ...(input.class_prefix === undefined
        ? []
        : [`--only=${input.class_prefix}`]),
      ...dependencies.map(
        (dependency) =>
          `--add-external=${relative(resources.root!, dependency.snapshot.path)}`,
      ),
      relative(resources.root, target.snapshot.path),
      outputName,
    ];
    const run = await this.#run(client.command, arguments_, resources, {
      limits: decompilationLimits(input),
      signal,
    });
    resources.capturedOutput = capturedProviderOutput(run);
    await assertPathIdentity(resources.root, resources.rootIdentity);
    if (stagingIdentity !== undefined)
      await assertPathIdentity(staging, stagingIdentity);
    await verifyJvmSnapshots(
      resources.scope,
      [target, ...dependencies],
      signal,
    );
    const output = resources.output!;
    const sources = await publishJvmSources(
      resources.scope,
      { path: staging, format: archiveOutput ? "zip" : "directory" },
      output,
      signal,
    );
    if (stagingIdentity !== undefined)
      await assertPathIdentity(staging, stagingIdentity);
    return recordJvmSourceExport(
      output,
      {
        client,
        target: target.original,
        dependencies: dependencies.map((dependency) => dependency.original),
        classPrefix: input.class_prefix ?? null,
        format: archiveOutput ? "zip" : "file",
        hasDexEntries: target.hasDexEntries,
        captured: resources.capturedOutput,
        sources,
      },
      signal,
    );
  }

  #run(
    command: string,
    arguments_: readonly string[],
    resources: Resources,
    {
      limits,
      signal,
    }: { limits: VineflowerCommandLimits; signal: AbortSignal | undefined },
  ): Promise<ProviderProcessSnapshot> {
    resources.commandLimits = limits;
    return runOwnedCommand(
      {
        command,
        expectedCommand: null,
        arguments: arguments_,
        runId: randomUUID(),
        hostEnvironment: { ...this.#environment },
        ...(resources.root === undefined ? {} : { cwd: resources.root }),
      },
      limits,
      signal === undefined ? {} : { signal },
    );
  }

  async close(): Promise<void> {
    this.#closing = true;
    await this.#tail;
    const failure = await this.#retire();
    if (failure !== undefined) throw failure;
  }

  async #cleanupWorkspace(resources: Resources): Promise<void> {
    await resources.scope.close();
    if (resources.inputs !== undefined) {
      await resources.inputs.rollback();
      delete resources.inputs;
    }
    if (resources.root !== undefined) {
      if (resources.rootIdentity === undefined)
        throw new Error("Private workspace identity could not be established");
      await assertPathIdentity(resources.root, resources.rootIdentity);
      await rm(resources.root, { recursive: true, force: true });
      delete resources.root;
      delete resources.rootIdentity;
    }
  }

  async #retire(): Promise<ProviderCleanupError | undefined> {
    const resources = this.#pending;
    if (resources === undefined) return undefined;
    const lease = (resources.lease ??= new AnalysisCleanupLease(
      async () => {
        await this.#cleanupWorkspace(resources);
        await resources.output?.rollback();
      },
      {
        get cleanupResources() {
          if (resources.lease?.released === true) return [];
          return [
            ...resources.scope.cleanupResources,
            ...(resources.root === undefined ? [] : [resources.root]),
            ...(resources.output === undefined
              ? []
              : [resources.output.outputRoot]),
          ];
        },
      },
    ));
    try {
      await lease.release();
      this.#pending = undefined;
      return undefined;
    } catch (cause: unknown) {
      const failure = new ProviderCleanupError(
        "vineflower",
        lease.cleanupResources ?? [],
        {
          reason: errorMessage(cause),
        },
        {
          operation: resources.operation,
          cause,
          ...(resources.publishedEvidence === undefined
            ? {}
            : { partialObservation: resources.publishedEvidence }),
        },
      ).bindCleanupResourceOwner(lease);
      lease.bindCleanupError(failure);
      return resources.capturedOutput === undefined
        ? failure
        : failure.retainCapturedOutput(resources.capturedOutput);
    }
  }
}

const reserveSourceOutput = async (resources: Resources, path: string) => {
  try {
    resources.output = await SafeOutputTree.create(path);
  } catch (cause: unknown) {
    if (cause instanceof SafeOutputTreeCreationFailure)
      resources.output = cause.tree;
    throw jvmInputFailure(
      "output_directory",
      `Cannot create the requested absent output directory: ${errorMessage(cause)}`,
      cause,
    );
  }
};
