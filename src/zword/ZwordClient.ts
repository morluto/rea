import { knownCoverageStatusSchema } from "../domain/coverage.js";
import { mkdtemp, rm } from "node:fs/promises";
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

export async function runZword<T>(
  command: string,
  args: string[],
  decode: (text: string) => T,
  {
    scope,
    operation,
    signal,
  }: {
    scope: RetainedResourceScope;
    operation: string;
    signal: AbortSignal | undefined;
  },
) {
  return scope.run(async () => {
    try {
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
          { cause, capturedOutput: capturedProviderOutput(output) },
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
  analysis_status: z.literal("complete"),
  complete_text: z.literal(true),
  pseudocode: z.string().trim().min(1),
  decompilation: z.object({
    status: z.literal("complete"),
    artifact_id: z.string().regex(/^[a-f0-9]{64}$/u),
  }),
});
type Procedure = { address: string; value: string };

export class ZwordClient implements AnalysisClient {
  readonly #stop = new AbortController();
  readonly #resources = new ArtifactResourceScope();
  #store?: string;
  #queue = Promise.resolve();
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
    schema: z.ZodType<T>,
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
        z.object({ binary_id: z.literal(this.target.sha256) }).parse(raw);
        return schema.parse(raw);
      },
      { scope: this.#resources.forCloseOwners(), operation, signal },
    );
  }
  async #procedures(operation: AnalysisOperation, signal: AbortSignal) {
    if (this.#inventory) return this.#inventory;
    const id = this.target.sha256;
    await this.#read(
      operation,
      signal,
      z.object({}),
      "import",
      this.target.path,
    );
    const sweep = await this.#read(
      operation,
      signal,
      z.object({
        sweep_id: z.string().regex(/^[a-f0-9]{64}$/u),
        discovery_status: knownCoverageStatusSchema,
        candidate_count: z.number().int().min(0).max(65536),
      }),
      "sweep-prepare",
      id,
      "--max-candidates",
      "65536",
    );
    const rows: Procedure[] = [];
    try {
      while (rows.length < sweep.candidate_count) {
        const offset = rows.length;
        const schema = z
          .object({
            sweep_id: z.literal(sweep.sweep_id),
            offset: z.literal(offset),
            entries: z.array(entry).min(1).max(128),
            next_offset: z.number().int().nullable(),
          })
          .refine((page) => {
            const end = offset + page.entries.length;
            return (
              end <= sweep.candidate_count &&
              page.next_offset === (end === sweep.candidate_count ? null : end)
            );
          });
        const page = await this.#read(
          operation,
          signal,
          schema,
          "sweep-page",
          id,
          sweep.sweep_id,
          "--limit",
          "128",
          "--offset",
          String(offset),
        );
        for (const { candidate: c } of page.entries) {
          const address = "0x" + c.address.toString(16);
          rows.push({ address, value: c.name || address });
        }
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
          procedures: rows,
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
        failure instanceof AnalysisCancelledError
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
    if (!row || matches.length !== 1)
      return err(
        new AnalysisInputError(operation, {
          userMessage:
            "Select a unique Zword procedure name or start address from list_procedures.",
        }),
      );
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
    const result = await this.#read(
      operation,
      signal,
      decompiled.refine((result) => BigInt(result.address) === BigInt(address)),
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
    );
    return ok(
      createAnalysisExecution(result.pseudocode, provider, {
        ...context,
        locations,
        sourceDescriptor: { kind: "single-function-decompile" },
        rawResult: {
          binary_id: this.target.sha256,
          address,
          artifact_id: result.decompilation.artifact_id,
        },
        limitations: [
          ...limitations,
          "Zword inferred this pseudocode from machine instructions.",
        ],
      }),
    );
  }
}
