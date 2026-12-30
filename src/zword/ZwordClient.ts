import { primaryAnalysisError } from "../domain/analysisErrorBase.js";
import { decodeLimit } from "../domain/parseFailure.js";
import { parseLimitConstraint } from "../domain/parseFailureAnalysisError.js";
import { fixedAllowanceOptions } from "../domain/fixedAllowanceRemediation.js";
import { knownCoverageStatusSchema } from "../domain/coverage.js";
import { mkdtemp, rm, stat } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { z } from "zod";
import {
  classifyProviderFailure,
  type ProviderFailureDialect,
} from "../providers/classifyProviderFailure.js";
import { waitForCommandTurn } from "../process/AbortablePromise.js";
import { randomUUID } from "node:crypto";
import { runOwnedCommand } from "../process/OwnedCommand.js";
import { capturedProviderOutput } from "../process/capturedProviderOutput.js";
import { ArtifactResourceScope } from "../resources/index.js";
import { retainOwnedCommandCleanup } from "../providers/OwnedCommandCleanup.js";
import { analysisErrorWithCleanupDependencies } from "../domain/analysisErrorCleanup.js";
import { ProviderCleanupError } from "../domain/providerCleanupError.js";
import type { BinaryTarget } from "../domain/binaryTargetTypes.js";
import type { AnalysisProfileCommitment } from "../domain/analysisProfile.js";
import {
  AnalysisInputError,
  AnalysisTimeoutError,
  AnalysisOutputError,
  AnalysisCancelledError,
  AnalysisCapabilityUnavailableError,
  cancelledBy,
  carriedReason,
  OwnerCancellation,
} from "../domain/analysisErrorCore.js";
import {
  closedAnalysisClientError,
  ProviderAdapterError,
} from "../domain/providerAdapterError.js";
import { ok, err } from "../domain/result.js";
import {
  createAnalysisExecution,
  type AnalysisClient,
  type AnalysisOperation,
  type ExecutionOptions,
  type RetainedResourceScope,
} from "../ports/AnalysisProvider.js";
import type { JsonValue } from "../domain/jsonValue.js";
import { ZWORD_OPERATIONS } from "./ZwordProviderMetadata.js";

const commandTimeout = 30000;
const outputLimit = 8 * 1024 * 1024;
const operationTimeout = 120000;

export function zwordDialect(
  operation: string,
  signal?: AbortSignal,
): ProviderFailureDialect {
  return {
    providerId: "zword",
    operation,
    command: () => ({
      operation,
      capturedOutput: capturedProviderOutput,
      timeout: {
        ms: commandTimeout,
        remediationAction:
          "Retry with a smaller input or choose another provider.",
      },
      outputLimit: {
        reason: "Zword exceeded the output limit per stream.",
        limits: { max_output_bytes: outputLimit },
        recovery: {
          retryable: false,
          remediationAction: "Select a smaller input or another provider.",
        },
      },
      dialect: (_exit, _details, unclassified) => unclassified(),
    }),
    commandCleanup: (_failure, primary, outcome) =>
      outcome.output === undefined
        ? primary
        : primary.retainCapturedOutput(
            capturedProviderOutput(outcome.output.snapshot),
          ),
    recognise: () =>
      signal?.aborted ? cancelledBy(operation, signal) : undefined,
    unclassified: (cause, details) =>
      new ProviderAdapterError("zword", operation, {
        ...details,
        cause,
        userMessage:
          operation === "resolve_analysis_profile"
            ? "Could not verify Zword 0.2.4. Check REA_ZWORD_COMMAND points to zword, not zword-mcp."
            : "Zword could not verify a complete result for this input. Check the file and Zword version, or reopen with another provider.",
      }),
  };
}

export async function executableIdentity(command: string) {
  const file = await stat(command, { bigint: true });
  return [file.dev, file.ino, file.size, file.mtimeNs, file.ctimeNs].join("/");
}
export async function runZword<T>(
  command: string,
  args: string[],
  decode: (text: string) => T,
  {
    scope,
    operation,
    signal,
    executable,
  }: {
    executable?: string;
    scope: RetainedResourceScope;
    operation: string;
    signal: AbortSignal | undefined;
  },
) {
  const execute = async () => {
    try {
      const checkExecutable = async () => {
        if (
          executable !== undefined &&
          (await executableIdentity(command)) !== executable
        )
          throw new AnalysisOutputError(
            operation,
            "Zword executable changed.",
            {
              userMessage: "The Zword executable changed after verification.",
              remediationAction:
                "Reopen the target to verify the current Zword build.",
            },
          );
      };
      await checkExecutable();
      const output = await runOwnedCommand(
        {
          command,
          arguments: args,
          runId: "rea-zword-" + randomUUID(),
          expectedCommand: null,
          hostEnvironment: {},
        },
        {
          timeoutMs: commandTimeout,
          diagnosticBytes: { stdout: outputLimit, stderr: outputLimit },
        },
        { signal },
      );
      await checkExecutable();
      if (output.stdout.invalidUtf8)
        throw new AnalysisOutputError(
          operation,
          "Invalid Zword output encoding",
          { capturedOutput: capturedProviderOutput(output) },
        );
      try {
        return decode(output.stdout.text);
      } catch (cause) {
        throw new AnalysisOutputError(
          operation,
          "Zword returned an invalid or inconsistent response.",
          {
            cause,
            capturedOutput: capturedProviderOutput(output),
            ...(operation === "resolve_analysis_profile"
              ? {
                  userMessage: "Could not verify Zword 0.2.4.",
                  remediationAction:
                    "Set REA_ZWORD_COMMAND to the absolute path of Zword 0.2.4.",
                }
              : {}),
          },
        );
      }
    } catch (cause) {
      let failure = classifyProviderFailure(
        cause,
        zwordDialect(operation, signal),
      );
      for (const cleanup of retainOwnedCommandCleanup(
        cause,
        scope,
        "zword",
        operation,
      )) {
        failure = analysisErrorWithCleanupDependencies(
          failure,
          cleanup,
          operation,
        );
      }
      throw failure;
    }
  };
  return scope.run(execute, signal, (reason) => {
    throw cancelledBy(operation, carriedReason(reason));
  });
}

const candidate = z.object({
  address: z.bigint().min(0n).max(0xffffffffffffffffn),
  name: z.string().nullish(),
});
const entry = z.object({ candidate });
const decompiled = z.object({
  address: z.string().regex(/^0x[0-9a-f]+$/iu),
  status: z.literal("complete"),
  analysis_status: knownCoverageStatusSchema,
  complete_text: z.boolean(),
  offset: z.number().int().nonnegative().default(0),
  next_offset: z.number().int().positive().nullish(),
  pseudocode: z.string().min(1),
  decompilation: z.object({
    status: z.literal("complete"),
    line_count: z.number().int().positive().optional(),
    artifact_id: z.string().regex(/^[a-f0-9]{64}$/u),
  }),
});
const binaryReply = z.object({ binary_id: z.string() });
const executablePath = z.string();
const preparedSweep = z.object({
  sweep_id: z.string().regex(/^[a-f0-9]{64}$/u),
  discovery_status: knownCoverageStatusSchema,
  candidate_count: z.number().int().min(0).max(65536),
});
const sweepPage = z.object({
  sweep_id: z.string(),
  offset: z.number().int().nonnegative(),
  entries: z.array(entry).min(1).max(128),
  next_offset: z.number().int().nullable(),
});
const decompileReply = z.union([
  z.object({ status: z.literal("preparing") }),
  decompiled,
]);
type Procedure = { address: string; value: string };

function checkSize(operation: AnalysisOperation, bytes: number) {
  if (bytes > outputLimit)
    throw parseLimitConstraint(
      operation,
      "memory",
      decodeLimit(
        "Zword CLI output",
        "Zword retained output exceeds the byte limit.",
        { name: "retained_bytes", maximum: outputLimit, lowerBound: bytes },
      ),
      fixedAllowanceOptions("The Zword retained output allowance", "bytes", {
        limit: outputLimit,
        unit: "bytes",
        narrowing: "Select a smaller input or another provider.",
      }),
    );
}
export class ZwordClient implements AnalysisClient {
  readonly #stop = new AbortController();
  readonly #resources = new ArtifactResourceScope();
  #store?: string;
  #queue = Promise.resolve();
  #imported = false;
  #progress?: {
    sweep_id: string;
    candidate_count: number;
    discovery_status: string;
    rows: Procedure[];
    bytes: number;
  };
  #inventory?: { rows: Procedure[]; limitations: string[] };
  constructor(
    private readonly command: string,
    private readonly target: BinaryTarget,
    private readonly profile: AnalysisProfileCommitment,
  ) {}
  async close() {
    this.#stop.abort(OwnerCancellation.ownerClosed);
    await this.#queue;
    try {
      await this.#resources.close();
      if (this.#store) await rm(this.#store, { recursive: true, force: true });
      return ok(null);
    } catch (cause) {
      return err(
        new ProviderCleanupError(
          "zword",
          [
            ...this.#resources.cleanupResources,
            ...(this.#store ? [this.#store] : []),
          ],
          { reason: "Could not finish Zword cleanup." },
          { cause },
        ),
      );
    }
  }
  async #read<T>(
    operation: AnalysisOperation,
    signal: AbortSignal,
    parse: (raw: unknown) => T,
    ...args: string[]
  ) {
    const store = (this.#store ??= await mkdtemp(join(tmpdir(), "rea-zword-")));
    return runZword(
      this.command,
      [...args, "--store", store],
      (text) => {
        const raw: unknown = JSON.parse(
          text,
          (
            key: string,
            value: unknown,
            context?: { source?: string },
          ): unknown => {
            if (key !== "address" || typeof value !== "number") return value;
            const source = context?.source;
            if (!source || source.length > 20 || !/^\d+$/u.test(source))
              throw new Error("Invalid address");
            return BigInt(source);
          },
        );
        if (binaryReply.parse(raw).binary_id !== this.target.sha256)
          throw new Error("Unexpected Zword binary");
        return parse(raw);
      },
      {
        scope: this.#resources.forCloseOwners(),
        operation,
        signal,
        executable: executablePath.parse(this.profile.parameters.executable),
      },
    );
  }
  async #procedures(operation: AnalysisOperation, signal: AbortSignal) {
    if (this.#inventory) return this.#inventory;
    const id = this.target.sha256;
    if (!this.#imported) {
      await this.#read(
        operation,
        signal,
        binaryReply.parse,
        "import",
        this.target.path,
      );
      this.#imported = true;
    }
    if (!this.#progress) {
      const prepared = await this.#read(
        operation,
        signal,
        preparedSweep.parse,
        "sweep-prepare",
        id,
        "--max-candidates",
        "65536",
      );
      this.#progress = { ...prepared, rows: [], bytes: 0 };
    }
    const sweep = this.#progress;
    const { rows } = sweep;
    try {
      while (rows.length < sweep.candidate_count) {
        const offset = rows.length;
        const page = await this.#read(
          operation,
          signal,
          (raw) => {
            const page = sweepPage.parse(raw);
            const end = offset + page.entries.length;
            if (
              page.sweep_id !== sweep.sweep_id ||
              page.offset !== offset ||
              end > sweep.candidate_count ||
              page.next_offset !== (end === sweep.candidate_count ? null : end)
            )
              throw new Error("Inconsistent sweep page");
            return page;
          },
          "sweep-page",
          id,
          sweep.sweep_id,
          "--limit",
          "128",
          "--offset",
          String(offset),
        );
        const batch = page.entries.map(({ candidate: c }) => {
          const address = "0x" + c.address.toString(16);
          return { address, value: c.name || address };
        });
        const bytes = sweep.bytes + Buffer.byteLength(JSON.stringify(batch));
        checkSize(operation, bytes);
        rows.push(...batch);
        sweep.bytes = bytes;
      }
    } catch (cause) {
      const failure = classifyProviderFailure(
        cause,
        zwordDialect(operation, signal),
      );
      if (rows.length)
        failure.retainPartialObservation({
          binary_id: id,
          sweep_id: sweep.sweep_id,
          procedures: rows.slice(),
          coverage: {
            status: "partial",
            examined: rows.length,
            total: sweep.candidate_count,
          },
        });
      throw failure;
    }
    const limitations = [
      "Zword reports discovered candidates. Function boundaries are inferred.",
    ];
    if (sweep.discovery_status === "partial")
      limitations.push(
        "Zword reported partial discovery. Missing functions and additional matches are possible.",
      );
    this.#inventory = { rows, limitations };
    return this.#inventory;
  }
  async execute(
    operation: AnalysisOperation,
    parameters: Readonly<Record<string, JsonValue>>,
    options: ExecutionOptions = {},
  ) {
    if (this.#stop.signal.aborted)
      return err(closedAnalysisClientError("zword", operation));
    const deadline = AbortSignal.timeout(operationTimeout);
    const signal = AbortSignal.any([
      this.#stop.signal,
      deadline,
      ...(options.signal ? [options.signal] : []),
    ]);
    const previous = this.#queue;
    let release!: () => void;
    const turn = new Promise<void>((resolve) => {
      release = resolve;
    });
    this.#queue = previous.then(() => turn);
    try {
      await waitForCommandTurn(previous, signal, operation);
      const context = { analysisProfile: this.profile };
      const provider = this.profile.provider;
      signal.throwIfAborted();
      if (operation === "health")
        return ok(createAnalysisExecution({ ready: true }, provider, context));
      if (
        parameters.document !== undefined &&
        parameters.document !== this.target.path
      )
        return err(
          new AnalysisInputError(operation, {
            userMessage:
              "Omit document or pass the path of the open Zword target.",
            conformsToInputContract: true,
            remediationAction:
              "Omit document or pass the path of the open Zword target.",
          }),
        );
      if (
        !ZWORD_OPERATIONS.some((op) => op === operation) ||
        parameters.analysis !== undefined
      )
        return err(
          new AnalysisCapabilityUnavailableError(
            "zword",
            operation,
            "Unsupported Zword operation or analysis mode.",
          ),
        );
      if (operation === "list_documents")
        return ok(
          createAnalysisExecution([this.target.path], provider, context),
        );
      return await this.#lookup(operation, parameters, signal);
    } catch (cause) {
      const failure = classifyProviderFailure(
        cause,
        zwordDialect(operation, signal),
      );
      if (
        deadline.aborted &&
        signal.reason === deadline.reason &&
        primaryAnalysisError(failure) instanceof AnalysisCancelledError
      ) {
        const timeout = new AnalysisTimeoutError(operation, operationTimeout, {
          cause: failure,
          capturedOutput: failure.capturedOutput,
          partialObservation: failure.partialObservation,
          remediationAction:
            "Wait for earlier requests to finish or use a smaller input.",
        });
        return err(
          failure.cleanupIncomplete
            ? analysisErrorWithCleanupDependencies(timeout, failure, operation)
            : timeout,
        );
      }
      return err(failure);
    } finally {
      release();
    }
  }
  async #lookup(
    operation: AnalysisOperation,
    parameters: Readonly<Record<string, JsonValue>>,
    signal: AbortSignal,
  ) {
    const context = { analysisProfile: this.profile };
    const provider = this.profile.provider;
    const { rows, limitations } = await this.#procedures(operation, signal);
    if (operation === "list_procedures")
      return ok(
        createAnalysisExecution(rows, provider, {
          ...context,
          limitations,
        }),
      );
    const selector = parameters.procedure;
    const byAddress =
      typeof selector === "string" && /^0x[0-9a-f]{1,16}$/iu.test(selector)
        ? "0x" + BigInt(selector).toString(16)
        : undefined;
    const matches = rows.filter((r) =>
      byAddress ? r.address === byAddress : r.value === selector,
    );
    const row = matches[0];
    if (!row || matches.length !== 1) {
      const candidates = [...new Set(matches.map((match) => match.address))];
      const message = !row
        ? "No discovered Zword procedure matches the selector."
        : "Multiple Zword procedures match the selector.";
      return err(
        new AnalysisInputError(
          operation,
          {
            userMessage: message,
            conformsToInputContract: true,
            remediationAction:
              candidates.length > 1
                ? "Select one of the matching start addresses."
                : "Select a unique procedure from list_procedures.",
            ...(row
              ? { ambiguousSelector: { field: ["procedure"], candidates } }
              : {}),
          },
          [
            {
              path: ["procedure"],
              reason: "invalid_value",
              message,
              observed: { procedure: selector ?? null },
            },
          ],
        ),
      );
    }
    const address = row.address;
    const locations = [{ kind: "address" as const, address }];
    if (operation === "procedure_address")
      return ok(
        createAnalysisExecution(address, provider, {
          ...context,
          locations,
          limitations,
        }),
      );
    const chunks: string[] = [];
    let bytes = 0;
    let offset = 0;
    let artifact: string | undefined;
    let total: number | undefined;
    let partial = false;
    let preparations = 0;
    try {
      while (true) {
        signal.throwIfAborted();
        const result = await this.#read(
          operation,
          signal,
          (raw) => {
            const page = decompileReply.parse(raw);
            if (page.status === "preparing") return page;
            const count = page.decompilation.line_count;
            let end = offset + 1;
            for (let index = 0; index < page.pseudocode.length - 1; index++)
              if (page.pseudocode[index] === "\n") end++;
            if (
              BigInt(page.address) !== BigInt(address) ||
              page.offset !== offset ||
              (artifact !== undefined &&
                (artifact !== page.decompilation.artifact_id ||
                  total !== count))
            )
              throw new Error("Inconsistent Zword artifact");
            const valid = page.complete_text
              ? offset === 0 &&
                page.next_offset == null &&
                page.pseudocode.trim().length > 0 &&
                (count === undefined || end === count)
              : count !== undefined &&
                end <= count &&
                (end === count
                  ? offset > 0 && page.next_offset == null
                  : page.next_offset === end);
            if (!valid) throw new Error("Inconsistent Zword line coverage");
            return page;
          },
          "decompile",
          this.target.sha256,
          address,
          "--no-annotations",
          "--no-types",
          "--no-classes",
          "--no-debug-info",
          "--no-pdb",
          "--budget-ms",
          "20000",
          "--offset",
          String(offset),
        );
        if (result.status === "preparing") {
          if (++preparations >= 6)
            throw new AnalysisTimeoutError(operation, preparations * 20000, {
              remediationAction: "Retry to resume Zword index preparation.",
            });
          continue;
        }
        artifact = result.decompilation.artifact_id;
        total = result.decompilation.line_count;
        partial ||= result.analysis_status === "partial";
        const chunk =
          result.next_offset != null && !result.pseudocode.endsWith("\n")
            ? result.pseudocode + "\n"
            : result.pseudocode;
        bytes += Buffer.byteLength(chunk);
        checkSize(operation, bytes);
        chunks.push(chunk);
        if (result.next_offset == null) break;
        offset = result.next_offset;
      }
    } catch (cause) {
      const failure = classifyProviderFailure(
        cause,
        zwordDialect(operation, signal),
      );
      if (chunks.length && artifact !== undefined && total !== undefined)
        failure.retainPartialObservation({
          binary_id: this.target.sha256,
          address,
          artifact_id: artifact,
          pseudocode: chunks.join(""),
          complete_text: false,
          coverage: { status: "partial", examined: offset, total },
        });
      throw failure;
    }
    return ok(
      createAnalysisExecution(chunks.join(""), provider, {
        ...context,
        locations,
        sourceDescriptor: { kind: "single-function-decompile" },
        rawResult: {
          binary_id: this.target.sha256,
          address,
          artifact_id: artifact,
        },
        limitations: [
          ...limitations,
          ...(partial
            ? ["Zword reported partial analysis coverage for this function."]
            : []),
          "Zword inferred this pseudocode from machine instructions.",
        ],
      }),
    );
  }
}
