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
import {
  execFileOutput,
  execFileOutputFailure,
  execFileFailureCapturedOutput,
} from "../process/ExecFileOutput.js";
import type { BinaryTarget } from "../domain/binaryTargetTypes.js";
import type { AnalysisProfileCommitment } from "../domain/analysisProfile.js";
import {
  AnalysisInputError,
  AnalysisTimeoutError,
  measuredResourceConstraint,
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
} from "../ports/AnalysisProvider.js";
import type { JsonValue } from "../domain/jsonValue.js";
import { ZWORD_OPERATIONS } from "./ZwordProviderMetadata.js";

const commandTimeout = 30000;
const outputLimit = 8 * 1024 * 1024;
const operationTimeout = 120000;

const commandOutput = (failure: ReturnType<typeof execFileOutputFailure>) =>
  failure ? { capturedOutput: execFileFailureCapturedOutput(failure) } : {};

export function zwordDialect(
  operation: string,
  signal?: AbortSignal,
): ProviderFailureDialect {
  return {
    providerId: "zword",
    operation,
    recognise(cause, { limit: _ignoredLimit, ...details }) {
      const failure = execFileOutputFailure(cause);
      const output = commandOutput(failure);
      if (signal?.aborted) return cancelledBy(operation, signal, output);
      if (failure?.code === "ETIMEDOUT")
        return new AnalysisTimeoutError(operation, commandTimeout, {
          ...details,
          cause,
          ...output,
          remediationAction:
            "Retry with a smaller input or choose another provider.",
        });
      if (failure?.outputTruncated)
        return measuredResourceConstraint(
          operation,
          "transport",
          "Zword exceeded the output limit per stream.",
          { max_bytes: outputLimit },
          {
            ...details,
            cause,
            ...output,
            remediationAction: "Select a smaller input or another provider.",
          },
        );
      return undefined;
    },
    unclassified(cause, details) {
      const failure = execFileOutputFailure(cause);
      return new ProviderAdapterError("zword", operation, {
        ...details,
        cause,
        ...commandOutput(failure),
        userMessage:
          operation === "resolve_analysis_profile"
            ? "Could not verify Zword 0.2.4. Check REA_ZWORD_COMMAND points to zword, not zword-mcp."
            : "Zword could not verify a complete result for this input. Check the file and Zword version, or reopen with another provider.",
      });
    },
  };
}

export async function runZword(
  command: string,
  args: string[],
  signal?: AbortSignal,
) {
  signal?.throwIfAborted();
  const output = await execFileOutput(command, args, {
    env: {},
    timeout: commandTimeout,
    maxBuffer: outputLimit,
    stopSignal: "SIGTERM",
    ...(signal ? { signal } : {}),
  });
  if (output.stdoutInvalidUtf8)
    throw new Error("Invalid Zword output encoding");
  return output.stdout;
}

const candidate = z.object({
  address: z.number().int().nonnegative(),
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
      if (this.#store) await rm(this.#store, { recursive: true, force: true });
      return ok(null);
    } catch (cause) {
      return err(
        new ProviderAdapterError("zword", "close", {
          cause,
          userMessage: "Could not remove the private Zword store.",
        }),
      );
    }
  }
  async #read(signal: AbortSignal, ...args: string[]) {
    const store = (this.#store ??= await mkdtemp(join(tmpdir(), "rea-zword-")));
    const raw: unknown = JSON.parse(
      await runZword(this.command, [...args, "--store", store], signal),
    );
    z.object({ binary_id: z.literal(this.target.sha256) }).parse(raw);
    return raw;
  }
  async #procedures(signal: AbortSignal) {
    if (this.#inventory) return this.#inventory;
    const id = this.target.sha256;
    await this.#read(signal, "import", this.target.path);
    const sweep = z
      .object({
        sweep_id: z.string().regex(/^[a-f0-9]{64}$/u),
        discovery_status: knownCoverageStatusSchema,
        candidate_count: z.number().int().min(0).max(65536),
      })
      .parse(
        await this.#read(
          signal,
          "sweep-prepare",
          id,
          "--max-candidates",
          "65536",
        ),
      );
    const rows: Procedure[] = [];
    while (rows.length < sweep.candidate_count) {
      const offset = rows.length;
      const page = z
        .object({
          sweep_id: z.literal(sweep.sweep_id),
          offset: z.literal(offset),
          entries: z.array(entry).min(1).max(128),
          next_offset: z.number().int().nullable(),
        })
        .parse(
          await this.#read(
            signal,
            "sweep-page",
            id,
            sweep.sweep_id,
            "--limit",
            "128",
            "--offset",
            String(offset),
          ),
        );
      for (const { candidate: c } of page.entries) {
        const address = "0x" + c.address.toString(16);
        rows.push({ address, value: c.name || address });
      }
      if (
        rows.length > sweep.candidate_count ||
        page.next_offset !==
          (rows.length === sweep.candidate_count ? null : rows.length)
      )
        throw new Error("Inconsistent Zword inventory");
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
      if (deadline.aborted && signal.reason === deadline.reason) {
        const failure = execFileOutputFailure(cause);
        return err(
          new AnalysisTimeoutError(operation, operationTimeout, {
            cause,
            ...commandOutput(failure),
            remediationAction:
              "Wait for earlier requests to finish or use a smaller input.",
          }),
        );
      }
      return err(
        classifyProviderFailure(cause, zwordDialect(operation, signal)),
      );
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
    const { rows, limitations } = await this.#procedures(signal);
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
    const result = decompiled.parse(
      await this.#read(
        signal,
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
      ),
    );
    if (BigInt(result.address) !== BigInt(address))
      throw new Error("Wrong procedure address");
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
