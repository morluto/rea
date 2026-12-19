import { addAbortListener } from "node:events";
import { OwnerCancellation } from "../domain/analysisErrorCore.js";
import { HOST_PLATFORM } from "../platform/HostPlatform.js";
import {
  assertProcessOwnershipInspectionActive,
  ProcessOwnershipInspectionCancelled,
  isProcessOwnershipInspectionCancellation,
  rethrowProcessOwnershipInspectionFailure,
} from "./ProcessInspectionCancellation.js";
import { ProcessAdmissionError } from "./ProcessAdmissionError.js";
import { access, mkdir, mkdtemp, rm, stat } from "node:fs/promises";
import { constants, rmSync, writeSync } from "node:fs";
import {
  findPackagedDarwinHelper,
  PackagedDarwinHelperError,
} from "./packagedDarwinHelper.js";
import { tmpdir } from "node:os";
import { isAbsolute, join } from "node:path";
import { fileURLToPath } from "node:url";
import { z } from "zod";

import {
  DEFAULT_SWIFTC_COMPILE_TIMEOUT_MS,
  providerStartupTimeoutSchema,
} from "../config/providerStartupTimeout.js";
import { MAX_NODE_TIMER_DELAY_MS } from "../domain/analysisResourceLimits.js";
import type { AnalysisControlLimit } from "../domain/analysisSettings.js";
import { err, ok, type Result } from "../domain/result.js";
import { ProviderCleanupError } from "../domain/providerCleanupError.js";
import { AnalysisCleanupRelease } from "../domain/analysisCleanupRelease.js";
import type {
  AnalysisCapturedOutput,
  AnalysisError,
} from "../domain/analysisErrorBase.js";
import { analysisErrorWithCleanupDependencies } from "../domain/analysisErrorCleanup.js";
import { safeParseJson } from "../domain/safeJson.js";
import { utf8HeadExcerpt } from "../domain/utf8HeadExcerpt.js";
import {
  createDarwinHelperCache,
  resolveDarwinToolchain,
} from "./DarwinHelperCache.js";
import { snapshotEnvironment } from "./snapshotEnvironment.js";
import {
  execFileOutput,
  execFileOutputFailure,
  execFileFailureCapturedOutput,
} from "./ExecFileOutput.js";
import type {
  ProcessIdentityObservation,
  ProcessRunTokenObservation,
  ProcessTableEntry,
} from "./ProcessOwnership.js";
import { errorMessage } from "../kernel/errorMessage.js";

const removeHelperRootAtExit = (path: string): void => {
  try {
    rmSync(path, { recursive: true, force: true });
  } catch (cause: unknown) {
    try {
      writeSync(
        2,
        `REA could not remove the Darwin ownership helper root ${path} at exit: ${errorMessage(cause)}\n`,
      );
    } catch {
      // Exit is not the place to report a failed report.
    }
  }
};

const responseSchema = z.strictObject({
  results: z.array(
    z.discriminatedUnion("state", [
      z.strictObject({
        pid: z.int().positive(),
        state: z.literal("readable"),
        run_id: z.string().optional(),
        reason: z.null().optional(),
      }),
      z.strictObject({
        pid: z.int().positive(),
        state: z.literal("unavailable"),
        run_id: z.union([z.string(), z.null()]).optional(),
        reason: z.string().min(1),
      }),
    ]),
  ),
});
const identityResponseSchema = z.strictObject({
  results: z.array(
    z.discriminatedUnion("state", [
      z.strictObject({
        pid: z.int().positive(),
        state: z.literal("absent"),
        identity: z.null().optional(),
        reason: z.literal("not-in-snapshot"),
      }),
      z.strictObject({
        pid: z.int().positive(),
        state: z.literal("readable"),
        identity: z.string().min(1),
        effective_uid: z.int().nonnegative().optional(),
        lifecycle: z.enum(["non-zombie", "zombie"]).optional(),
        relation: z
          .strictObject({
            state: z.literal("observed"),
            parent_pid: z.int().nonnegative(),
            process_group_id: z.int().nonnegative(),
          })
          .optional(),
        name: z.string().optional(),
        reason: z.null().optional(),
      }),
      z.strictObject({
        pid: z.int().positive(),
        state: z.literal("unavailable"),
        identity: z.null().optional(),
        reason: z.string().min(1),
      }),
    ]),
  ),
});

const packagedHelperPath = fileURLToPath(
  new URL("../../bridge/process/rea-process-token-reader", import.meta.url),
);

const sourceFiles = [
  fileURLToPath(
    new URL(
      "../../bridge/process/ProcessRunTokenReader.swift",
      import.meta.url,
    ),
  ),
  fileURLToPath(
    new URL(
      "../../bridge/process/ProcessRunTokenReaderMain.swift",
      import.meta.url,
    ),
  ),
];

export const SWIFTC_INTERRUPT = "SIGINT";

export const resolveSwiftcCompileTimeoutMs = (
  options: {
    readonly compileTimeoutMs?: number;
    readonly environment?: Readonly<Record<string, string | undefined>>;
  } = {},
): number => {
  if (options.compileTimeoutMs !== undefined) return options.compileTimeoutMs;
  const raw = (options.environment ?? process.env)
    .REA_SWIFTC_COMPILE_TIMEOUT_MS;
  if (raw === undefined) return DEFAULT_SWIFTC_COMPILE_TIMEOUT_MS;
  const parsed = providerStartupTimeoutSchema.safeParse(raw);
  return parsed.success ? parsed.data : DEFAULT_SWIFTC_COMPILE_TIMEOUT_MS;
};

const swiftcCompileTimeoutRecovery = (timeoutMs: number): string =>
  `The effective REA_SWIFTC_COMPILE_TIMEOUT_MS value is ${String(timeoutMs)} ms (integer range 1..${String(MAX_NODE_TIMER_DELAY_MS)}; omitted default ${String(DEFAULT_SWIFTC_COMPILE_TIMEOUT_MS)} ms). Set it in the environment that starts REA and restart REA; the next ownership-helper compile uses the new value.`;

const STDERR_EXCERPT_LIMIT = 512;

export class DarwinProcessOwnershipInspectionError extends Error {
  readonly #cleanupOwner: { close(): Promise<void> } | undefined;
  get cleanupOwner(): { close(): Promise<void> } | undefined {
    return this.#cleanupOwner;
  }
  constructor(
    message: string,
    options?: ErrorOptions & {
      readonly compilerOutcome?: DarwinCompilerOutcome;
      readonly capturedOutput?: AnalysisCapturedOutput;
      readonly cleanupOwner?: { close(): Promise<void> } | undefined;
      readonly cleanupFailure?: AnalysisError;
      readonly origin?: "cancelled" | "physical";
      readonly cancellation?: { readonly reason: unknown };
    },
  ) {
    const {
      compilerOutcome,
      capturedOutput,
      cleanupFailure,
      cleanupOwner,
      origin,
      cancellation,
      ...errorOptions
    } = options ?? {};
    super(message, errorOptions);
    this.name = "DarwinProcessOwnershipInspectionError";
    this.compilerOutcome = compilerOutcome;
    this.capturedOutput = capturedOutput;
    this.#cleanupOwner = cleanupOwner;
    this.cleanupFailure = cleanupFailure;
    this.origin =
      origin ?? (cancellation === undefined ? "physical" : "cancelled");
    this.cancellation = cancellation;
  }

  readonly compilerOutcome: DarwinCompilerOutcome | undefined;
  readonly capturedOutput: AnalysisCapturedOutput | undefined;
  readonly cleanupFailure: AnalysisError | undefined;
  readonly origin: "cancelled" | "physical";
  readonly cancellation: { readonly reason: unknown } | undefined;

  get compilerTimedOut(): boolean {
    return this.compilerOutcome?.outcome === "timed_out";
  }

  get compileTimeout():
    | {
        readonly timeoutMs: number;
        readonly userMessage: string;
        readonly remediationAction: string;
        readonly limit: AnalysisControlLimit;
      }
    | undefined {
    const outcome = this.compilerOutcome;
    if (outcome?.outcome !== "timed_out" || outcome.timeoutMs === undefined)
      return undefined;
    return {
      timeoutMs: outcome.timeoutMs,
      userMessage: `The macOS process ownership helper compiler reached its REA_SWIFTC_COMPILE_TIMEOUT_MS deadline of ${String(outcome.timeoutMs)} ms.`,
      remediationAction: swiftcCompileTimeoutRecovery(outcome.timeoutMs),
      limit: {
        control_kind: "environment",
        environment: "REA_SWIFTC_COMPILE_TIMEOUT_MS",
        effective_value: outcome.timeoutMs,
        unit: "ms",
        minimum: 1,
        maximum: MAX_NODE_TIMER_DELAY_MS,
        default_value: DEFAULT_SWIFTC_COMPILE_TIMEOUT_MS,
        applies_at: "next_startup",
      },
    };
  }

  withCleanupFailure(
    cleanup: AnalysisError,
    owner?: { close(): Promise<void> },
  ): DarwinProcessOwnershipInspectionError {
    const combined =
      this.cleanupFailure === undefined || this.cleanupFailure === cleanup
        ? cleanup
        : analysisErrorWithCleanupDependencies(this.cleanupFailure, cleanup);
    return new DarwinProcessOwnershipInspectionError(this.message, {
      ...(Object.hasOwn(this, "cause") ? { cause: this.cause } : {}),
      ...(this.compilerOutcome === undefined
        ? {}
        : { compilerOutcome: this.compilerOutcome }),
      ...(this.capturedOutput === undefined
        ? {}
        : { capturedOutput: this.capturedOutput }),
      cleanupFailure: combined,
      cleanupOwner: owner ?? this.cleanupOwner,
      origin: this.origin,
      ...(this.cancellation === undefined
        ? {}
        : { cancellation: this.cancellation }),
    });
  }
}

export interface DarwinCompilerOutcome {
  readonly outcome:
    | "exited"
    | "signaled"
    | "timed_out"
    | "spawn_failed"
    | "failed";
  readonly code: string | number | null;
  readonly signal: string | null;
  readonly stderr: string;
  readonly stderrBytes?: number;
  readonly stderrTruncated: boolean;
  readonly outputTruncated: boolean;
  readonly killed: boolean;
  readonly timeoutMs?: number;
}

const MAX_COMPILER_OUTPUT_BYTES = 8 * 1024;

const compilerFailureFacts = (
  cause: unknown,
  timeoutMs: number,
):
  | {
      readonly outcome: DarwinCompilerOutcome;
      readonly capturedOutput: AnalysisCapturedOutput;
    }
  | undefined => {
  const failure = execFileOutputFailure(cause);
  if (failure === undefined) return undefined;
  const stderr = utf8HeadExcerpt(failure.stderr, MAX_COMPILER_OUTPUT_BYTES);
  const stdout = utf8HeadExcerpt(failure.stdout, MAX_COMPILER_OUTPUT_BYTES);
  const outcome =
    failure.code === "ETIMEDOUT"
      ? "timed_out"
      : typeof failure.code === "number"
        ? "exited"
        : failure.signal !== null
          ? "signaled"
          : failure.code === "ENOENT"
            ? "spawn_failed"
            : "failed";
  return {
    outcome: {
      outcome,
      code: failure.code,
      signal: failure.signal,
      stderr: stderr.text,
      ...(failure.stderrBytes === undefined
        ? {}
        : { stderrBytes: failure.stderrBytes }),
      stderrTruncated: stderr.truncated,
      outputTruncated: failure.outputTruncated,
      killed: failure.killed,
      ...(outcome === "timed_out" ? { timeoutMs } : {}),
    },
    capturedOutput: {
      ...execFileFailureCapturedOutput(failure),
      stdout: stdout.text,
      stderr: stderr.text,
      truncated:
        stdout.truncated || stderr.truncated || failure.outputTruncated,
    },
  };
};

const compilerOutcomeDescription = (
  outcome: DarwinCompilerOutcome | undefined,
  fallbackCode: string | number,
): string => {
  if (outcome === undefined) return `compiler result: ${String(fallbackCode)}`;
  if (outcome.outcome === "exited")
    return `compiler result: exit code ${String(outcome.code)}`;
  if (outcome.outcome === "timed_out") {
    if (outcome.timeoutMs === undefined)
      return "compiler result: timed out. The effective REA_SWIFTC_COMPILE_TIMEOUT_MS value was not reported.";
    return `compiler result: timed out after ${String(outcome.timeoutMs)} ms. ${swiftcCompileTimeoutRecovery(outcome.timeoutMs)}`;
  }
  if (outcome.outcome === "signaled")
    return `compiler result: stopped by signal ${outcome.signal ?? "an unknown signal"}`;
  return `compiler result: ${String(outcome.code)}`;
};

const compilerInspectionError = (
  cause: unknown,
  timeoutMs: number,
  compiler: DarwinProcessReaderCompiler,
): DarwinProcessOwnershipInspectionError => {
  const facts = compilerFailureFacts(cause, timeoutMs);
  const outcome = facts?.outcome;
  const code = outcome?.code ?? "unknown";
  const description = compilerOutcomeDescription(outcome, code);
  const launcher =
    compiler.kind === "xcrun"
      ? "xcrun"
      : "the selected Swift compiler (REA_DARWIN_SWIFTC_PATH)";
  const prefix =
    code === "ENOENT"
      ? `macOS process ownership inspection requires the Apple Swift compiler via ${launcher}`
      : `macOS process ownership helper compilation failed via ${launcher}`;
  const stderr = utf8HeadExcerpt(outcome?.stderr ?? "", STDERR_EXCERPT_LIMIT);
  const diagnostics = stderr.text.trim();
  const truncated =
    stderr.truncated ||
    outcome?.stderrTruncated === true ||
    outcome?.outputTruncated === true;
  const truncationNote = !truncated
    ? ""
    : stderr.truncated
      ? `… [diagnostics truncated at ${String(STDERR_EXCERPT_LIMIT)} bytes; this release has no runtime override]`
      : "… [diagnostics truncated; this release has no runtime override]";
  const suffix = diagnostics
    ? `: ${diagnostics}${truncationNote}`
    : outcome === undefined
      ? `: ${errorMessage(cause)}`
      : ": no compiler diagnostics were captured";
  return new DarwinProcessOwnershipInspectionError(
    `${prefix} (${description})${suffix}`,
    {
      cause,
      ...(facts === undefined
        ? {}
        : {
            compilerOutcome: facts.outcome,
            capturedOutput: facts.capturedOutput,
          }),
    },
  );
};

interface ProcessReaderRoot {
  readonly path: string;
  close(): Promise<void>;
  cleanupPromise?: Promise<void> | undefined;
  cleanupRelease?: AnalysisCleanupRelease | undefined;
}

interface ProcessReaderCompilation {
  readonly controller: AbortController;
  promise: Promise<Result<string, unknown>>;
  primaryFailure?: { readonly cause: unknown };
  waiters: number;
  aborting: boolean;
  settled: boolean;
}

type CompilationWaitOutcome =
  | { readonly kind: "completed"; readonly result: Result<string, unknown> }
  | { readonly kind: "cancelled"; readonly reason: unknown };

const waitForCompilation = async (
  operation: ProcessReaderCompilation,
  signal: AbortSignal | undefined,
): Promise<CompilationWaitOutcome> => {
  if (signal === undefined)
    return { kind: "completed", result: await operation.promise };
  return new Promise((resolve) => {
    let completed = false;
    const finish = (outcome: CompilationWaitOutcome) => {
      if (completed) return;
      completed = true;
      subscription[Symbol.dispose]();
      resolve(outcome);
    };
    const onAbort = () => {
      if (operation.primaryFailure !== undefined) return;
      finish({ kind: "cancelled", reason: signal.reason });
    };
    const subscription = addAbortListener(signal, onAbort);
    void operation.promise.then((result) =>
      finish({ kind: "completed", result }),
    );
    if (signal.aborted) onAbort();
  });
};

const helperLaunchFailed = (cause: unknown): boolean => {
  const failure = execFileOutputFailure(cause);
  const code =
    failure?.code ??
    (cause instanceof Error && "code" in cause ? cause.code : undefined);
  return (
    ["EACCES", "EPERM", "ENOEXEC", "ENOENT"].includes(String(code)) ||
    (failure?.signal === "SIGKILL" && !failure.killed)
  );
};

export type DarwinProcessReaderCompiler =
  | { readonly kind: "xcrun"; readonly executable: string }
  | {
      readonly kind: "swiftc";
      readonly executable: string;
      readonly sdkRoot: string;
    };

export const createDarwinProcessRunTokenReader = (
  options: {
    readonly compiler?: DarwinProcessReaderCompiler;
    readonly compileTimeoutMs?: number;
    readonly environment?: Readonly<Record<string, string | undefined>>;
    readonly moduleCachePath?: string;
    readonly helperCacheDirectory?: string;
  } = {},
) => {
  const compiler = options.compiler ?? {
    kind: "xcrun",
    executable: "/usr/bin/xcrun",
  };
  const environment = snapshotEnvironment(
    options.environment ?? process.env,
    HOST_PLATFORM.platform,
  );
  const compilerTimeoutMs = resolveSwiftcCompileTimeoutMs({
    ...options,
    environment,
  });
  const moduleCachePath = options.moduleCachePath ?? "";
  const helperCache =
    options.helperCacheDirectory === undefined || compiler.kind !== "xcrun"
      ? undefined
      : createDarwinHelperCache({
          directory: options.helperCacheDirectory,
          sources: sourceFiles,
          xcrun: compiler.executable,
          environment,
        });
  let root: ProcessReaderRoot | undefined;
  let executable: string | undefined;
  let sharedExecutable: string | undefined;
  let perRunExecutable: string | undefined;
  let bypassCache = false;
  let compilation: ProcessReaderCompilation | undefined;
  let closePromise: Promise<void> | undefined;
  let closed = false;
  let exitCleanupInstalled = false;
  const activeCommands = new Set<Promise<unknown>>();
  const trackCommand = <T>(pending: Promise<T>): Promise<T> => {
    activeCommands.add(pending);
    return pending.finally(() => {
      activeCommands.delete(pending);
    });
  };

  const cleanupAtExit = () => {
    if (root !== undefined) removeHelperRootAtExit(root.path);
  };
  const cleanupRoot = (target: ProcessReaderRoot): Promise<void> => {
    target.cleanupPromise ??= Promise.resolve()
      .then(async () => {
        try {
          await rm(target.path, { recursive: true, force: true });
        } catch (cause: unknown) {
          const failure = new ProviderCleanupError(
            "process-ownership",
            [target.path],
            {
              reason:
                "The Darwin ownership helper root remains owned until removal succeeds.",
            },
            { cause, operation: "prepare_owned_process" },
          );
          throw (target.cleanupRelease ??= new AnalysisCleanupRelease()).bind(
            failure,
          );
        }
        target.cleanupRelease?.confirm();
        target.cleanupRelease = undefined;
        if (root !== target) return;
        root = undefined;
        executable = undefined;
        if (exitCleanupInstalled) process.removeListener("exit", cleanupAtExit);
        exitCleanupInstalled = false;
      })
      .catch((cause: unknown) => {
        target.cleanupPromise = undefined;
        throw cause;
      });
    return target.cleanupPromise;
  };
  const cleanupFailedCompilationRoot = async (
    target: ProcessReaderRoot,
    primaryFailure?: ProcessReaderCompilation["primaryFailure"],
  ): Promise<void> => {
    try {
      await target.close();
    } catch (cleanup: unknown) {
      if (!(cleanup instanceof ProviderCleanupError)) throw cleanup;
      const cause =
        primaryFailure === undefined ? cleanup : primaryFailure.cause;
      const primary =
        cause instanceof DarwinProcessOwnershipInspectionError
          ? cause
          : new DarwinProcessOwnershipInspectionError(
              primaryFailure === undefined
                ? "Darwin process ownership helper root cleanup retry failed"
                : "Darwin process ownership helper preparation failed",
              {
                cause,
                ...(cause instanceof ProcessOwnershipInspectionCancelled
                  ? { cancellation: { reason: cause.reason } }
                  : {}),
              },
            );
      throw primary.withCleanupFailure(cleanup, target);
    }
  };
  const assertCompilationActive = (signal: AbortSignal): void => {
    if (signal.aborted || closed)
      throw new ProcessOwnershipInspectionCancelled(signal.reason);
  };

  const selectedPackageHelper = () =>
    options.compiler === undefined && moduleCachePath === ""
      ? findPackagedDarwinHelper(packagedHelperPath)
      : undefined;

  const validateCompilerSelection = () => {
    if (
      compiler.kind === "swiftc" &&
      (!isAbsolute(compiler.executable) || !isAbsolute(compiler.sdkRoot))
    ) {
      throw new DarwinProcessOwnershipInspectionError(
        "Direct Darwin helper compilation requires absolute REA_DARWIN_SWIFTC_PATH and SDKROOT paths selecting a compatible installed Swift compiler and macOS SDK.",
      );
    }
  };

  const checkToolchain = async (signal?: AbortSignal): Promise<void> => {
    validateCompilerSelection();
    try {
      const { compilerPath, sdkPath } =
        compiler.kind === "xcrun"
          ? await resolveDarwinToolchain(
              { xcrun: compiler.executable, environment },
              signal,
            )
          : { compilerPath: compiler.executable, sdkPath: compiler.sdkRoot };
      await access(compilerPath, constants.X_OK);
      if (
        !(await stat(compilerPath)).isFile() ||
        !(await stat(sdkPath)).isDirectory()
      )
        throw new Error(
          "Expected a Swift compiler executable and macOS SDK directory.",
        );
      assertProcessOwnershipInspectionActive(signal);
    } catch (cause: unknown) {
      rethrowProcessOwnershipInspectionFailure(cause);
      const failure = execFileOutputFailure(cause);
      throw new DarwinProcessOwnershipInspectionError(
        `Could not locate the Swift compiler and macOS SDK for process ownership inspection: ${errorMessage(cause)}`,
        {
          cause,
          origin: "physical",
          ...(failure === undefined
            ? {}
            : { capturedOutput: execFileFailureCapturedOutput(failure) }),
          ...(signal?.aborted === true
            ? { cancellation: { reason: signal.reason } }
            : {}),
        },
      );
    }
  };

  const checkPrerequisites = async (signal?: AbortSignal): Promise<void> => {
    if (closed) throw new ProcessAdmissionError("reader_closed");
    assertProcessOwnershipInspectionActive(signal);
    if (executable !== undefined || selectedPackageHelper() !== undefined)
      return;
    await trackCommand(checkToolchain(signal));
  };

  const runCompilation = async (
    operation: ProcessReaderCompilation,
  ): Promise<string> => {
    const signal = operation.controller.signal;
    let operationRoot: ProcessReaderRoot | undefined;
    try {
      assertCompilationActive(signal);
      const packaged = selectedPackageHelper();
      if (packaged !== undefined) {
        executable = packaged;
        return packaged;
      }
      validateCompilerSelection();
      const cached = bypassCache
        ? undefined
        : await helperCache?.lookup(signal);
      assertCompilationActive(signal);
      if (cached?.kind === "hit") {
        sharedExecutable = cached.executable;
        executable = cached.executable;
        return cached.executable;
      }
      const allocatedRoot: ProcessReaderRoot = {
        path: await mkdtemp(join(tmpdir(), "rea-process-token-")),
        close: () => cleanupRoot(allocatedRoot),
      };
      operationRoot = allocatedRoot;
      root = allocatedRoot;
      process.once("exit", cleanupAtExit);
      exitCleanupInstalled = true;
      assertCompilationActive(signal);
      const output = join(operationRoot.path, "reader");
      const compilerTemporary = join(operationRoot.path, "tmp");
      await mkdir(compilerTemporary);
      const compilerEnvironment: NodeJS.ProcessEnv = {
        ...environment,
        TMPDIR: compilerTemporary,
      };
      const compilerArguments =
        compiler.kind === "xcrun" ? ["swiftc"] : ["-sdk", compiler.sdkRoot];
      if (compiler.kind === "swiftc")
        compilerEnvironment.SDKROOT = compiler.sdkRoot;
      if (moduleCachePath === "") {
        delete compilerEnvironment.CLANG_MODULE_CACHE_PATH;
      } else {
        await mkdir(moduleCachePath, { recursive: true });
        compilerArguments.push("-module-cache-path", moduleCachePath);
        compilerEnvironment.CLANG_MODULE_CACHE_PATH = moduleCachePath;
      }
      compilerArguments.push(...sourceFiles, "-o", output);
      try {
        await execFileOutput(compiler.executable, compilerArguments, {
          timeout: compilerTimeoutMs,
          maxBuffer: 1024 * 1024,
          signal,
          stopSignal: SWIFTC_INTERRUPT,
          lifetimePipe: true,
          env: compilerEnvironment,
        });
      } catch (cause: unknown) {
        rethrowProcessOwnershipInspectionFailure(cause);
        throw compilerInspectionError(cause, compilerTimeoutMs, compiler);
      }
      assertCompilationActive(signal);
      const shared =
        cached?.kind === "miss"
          ? await helperCache?.publish(cached.key, output, signal)
          : undefined;
      assertCompilationActive(signal);
      perRunExecutable = output;
      sharedExecutable = shared;
      executable = shared ?? output;
      return executable;
    } catch (cause: unknown) {
      operation.primaryFailure = { cause };
      if (operationRoot !== undefined) {
        await cleanupFailedCompilationRoot(
          operationRoot,
          operation.primaryFailure,
        );
      }
      throw cause;
    }
  };

  const beginCompilation = (): ProcessReaderCompilation => {
    const controller = new AbortController();
    const operation: ProcessReaderCompilation = {
      controller,
      promise: Promise.resolve()
        .then(() => runCompilation(operation))
        .then(ok, err)
        .finally(() => {
          operation.settled = true;
          if (compilation === operation) compilation = undefined;
        }),
      waiters: 0,
      aborting: false,
      settled: false,
    };
    compilation = operation;
    return operation;
  };

  const compile = async (signal?: AbortSignal): Promise<string> => {
    if (closed) throw new ProcessAdmissionError("reader_closed");
    assertProcessOwnershipInspectionActive(signal);
    while (true) {
      if (closed) throw new ProcessAdmissionError("reader_closed");
      assertProcessOwnershipInspectionActive(signal);
      if (executable !== undefined) return executable;
      if (compilation === undefined && root !== undefined) {
        await cleanupFailedCompilationRoot(root);
        continue;
      }
      let operation = compilation;
      if (operation?.aborting === true) {
        const waited = await waitForCompilation(operation, signal);
        if (waited.kind === "cancelled")
          throw new ProcessOwnershipInspectionCancelled(waited.reason);
        if (!waited.result.ok) {
          const failure = waited.result.error;
          if (
            (failure instanceof DarwinProcessOwnershipInspectionError &&
              failure.cleanupFailure !== undefined) ||
            !isProcessOwnershipInspectionCancellation(
              operation.primaryFailure?.cause,
            )
          )
            throw failure;
        }
        continue;
      }
      operation ??= beginCompilation();
      operation.waiters += 1;
      const waited = await waitForCompilation(operation, signal);
      operation.waiters -= 1;
      if (
        operation.waiters === 0 &&
        !operation.settled &&
        !operation.aborting
      ) {
        operation.aborting = true;
        operation.controller.abort(OwnerCancellation.noLongerNeeded);
        const finalized = await operation.promise;
        if (
          waited.kind === "cancelled" &&
          !finalized.ok &&
          finalized.error instanceof DarwinProcessOwnershipInspectionError &&
          finalized.error.cleanupFailure !== undefined
        ) {
          throw new DarwinProcessOwnershipInspectionError(
            "Darwin process ownership helper preparation was cancelled",
            {
              cause: waited.reason,
              cancellation: { reason: waited.reason },
              cleanupFailure: finalized.error.cleanupFailure,
              cleanupOwner: finalized.error.cleanupOwner,
            },
          );
        }
      }
      if (waited.kind === "cancelled")
        throw new ProcessOwnershipInspectionCancelled(waited.reason);
      if (!waited.result.ok) throw waited.result.error;
      return waited.result.value;
    }
  };

  const runHelper = (
    arguments_: readonly string[],
    signal?: AbortSignal,
  ): Promise<string> => {
    if (closed)
      return Promise.reject(new ProcessAdmissionError("reader_closed"));
    const execute = async (binary: string) => {
      if (closed)
        throw new ProcessOwnershipInspectionCancelled(
          OwnerCancellation.ownerClosed,
        );
      const { stdout } = await execFileOutput(binary, arguments_, {
        env: environment,
        timeout: 15_000,
        stopSignal: "SIGTERM",
        ...(signal === undefined ? {} : { signal }),
      });
      assertProcessOwnershipInspectionActive(signal);
      return stdout;
    };
    const pending = (async () => {
      const binary = await compile(signal);
      const usedShared = binary === sharedExecutable;
      try {
        return await execute(binary);
      } catch (cause: unknown) {
        if (binary === packagedHelperPath && helperLaunchFailed(cause))
          throw new PackagedDarwinHelperError(binary, cause);
        if (!usedShared || !helperLaunchFailed(cause)) throw cause;
        bypassCache = true;
        sharedExecutable = undefined;
        if (executable === binary) executable = perRunExecutable;
        return execute(await compile(signal));
      }
    })();
    return trackCommand(pending);
  };

  const read = async (
    processes: readonly Pick<ProcessTableEntry, "pid">[],
    signal?: AbortSignal,
  ): Promise<ReadonlyMap<number, ProcessRunTokenObservation>> => {
    assertProcessOwnershipInspectionActive(signal);
    if (processes.length === 0) return new Map();
    const pids = processes.map(({ pid }) => String(pid));
    const stdout = await runHelper(pids, signal);
    const decoded = safeParseJson(stdout);
    if (!decoded.ok)
      throw new ProcessAdmissionError(
        "token_json_invalid",
        { parser: decoded.error },
        { cause: decoded.cause },
      );
    const parsed = responseSchema.safeParse(decoded.value);
    if (!parsed.success)
      throw new ProcessAdmissionError("token_response_invalid", undefined, {
        cause: parsed.error,
      });
    const requested = new Set(processes.map(({ pid }) => pid));
    const observations = new Map<number, ProcessRunTokenObservation>();
    for (const result of parsed.data.results) {
      if (!requested.has(result.pid) || observations.has(result.pid))
        throw new ProcessAdmissionError("token_pid_set");
      observations.set(
        result.pid,
        result.state === "readable"
          ? { state: "readable", runId: result.run_id }
          : {
              state: "unavailable",
              reason:
                result.reason ?? "process token observation is unavailable",
            },
      );
    }
    if (observations.size !== requested.size)
      throw new ProcessAdmissionError("token_pid_incomplete");
    return observations;
  };

  const identities = async (
    processes: readonly Pick<ProcessTableEntry, "pid">[],
    signal?: AbortSignal,
  ): Promise<ReadonlyMap<number, ProcessIdentityObservation>> => {
    if (processes.length === 0) return new Map();
    const pids = processes.map(({ pid }) => String(pid));
    const stdout = await runHelper(["--identities", ...pids], signal);
    const decoded = safeParseJson(stdout);
    if (!decoded.ok)
      throw new ProcessAdmissionError(
        "identity_json_invalid",
        { parser: decoded.error },
        { cause: decoded.cause },
      );
    const parsed = identityResponseSchema.safeParse(decoded.value);
    if (!parsed.success)
      throw new ProcessAdmissionError("identity_response_invalid", undefined, {
        cause: parsed.error,
      });
    const requested = new Set(processes.map(({ pid }) => pid));
    const observations = new Map<number, ProcessIdentityObservation>();
    for (const result of parsed.data.results) {
      if (!requested.has(result.pid) || observations.has(result.pid))
        throw new ProcessAdmissionError("identity_pid_set");
      observations.set(
        result.pid,
        result.state === "readable"
          ? {
              state: "readable",
              identity: result.identity,
              ...(result.effective_uid === undefined
                ? {}
                : { effectiveUid: result.effective_uid }),
              ...(result.lifecycle === undefined
                ? {}
                : {
                    lifecycle: {
                      state: "observed" as const,
                      lifecycle: result.lifecycle,
                    },
                  }),
              ...(result.relation === undefined
                ? {}
                : {
                    relation: {
                      state: "observed" as const,
                      parentPid: result.relation.parent_pid,
                      processGroupId: result.relation.process_group_id,
                    },
                  }),
              ...(result.name === undefined || result.name === ""
                ? {}
                : { name: result.name }),
            }
          : result.state === "absent"
            ? { state: "absent", reason: result.reason }
            : { state: "unavailable", reason: result.reason },
      );
    }
    if (observations.size !== requested.size)
      throw new ProcessAdmissionError("identity_pid_incomplete");
    return observations;
  };

  const close = (): Promise<void> => {
    if (closePromise !== undefined) return closePromise;
    closed = true;
    const pendingClose = (async () => {
      const operation = compilation;
      if (operation !== undefined && !operation.settled) {
        operation.aborting = true;
        operation.controller.abort(OwnerCancellation.ownerClosed);
        await operation.promise;
      }
      await Promise.allSettled(activeCommands);
      const [rootCleanup, cacheCleanup] = await Promise.allSettled([
        root?.close(),
        helperCache?.close(),
      ]);
      if (
        rootCleanup.status === "rejected" &&
        cacheCleanup.status === "rejected" &&
        rootCleanup.reason instanceof ProviderCleanupError &&
        cacheCleanup.reason instanceof ProviderCleanupError
      )
        throw analysisErrorWithCleanupDependencies(
          rootCleanup.reason,
          cacheCleanup.reason,
        );
      if (rootCleanup.status === "rejected") throw rootCleanup.reason;
      if (cacheCleanup.status === "rejected") throw cacheCleanup.reason;
    })().catch((cause: unknown) => {
      if (closePromise === pendingClose) closePromise = undefined;
      throw cause;
    });
    closePromise = pendingClose;
    return closePromise;
  };

  return { read, identities, checkPrerequisites, prepare: compile, close };
};
