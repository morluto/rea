import { knownCoverageStatusSchema } from "../domain/coverage.js";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { z } from "zod";
import { execFileOutput } from "../process/ExecFileOutput.js";
import type { BinaryTarget } from "../domain/binaryTargetTypes.js";
import type { AnalysisProfileCommitment } from "../domain/analysisProfile.js";
import {
  AnalysisInputError,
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

export async function runZword(
  command: string,
  args: string[],
  signal?: AbortSignal,
) {
  signal?.throwIfAborted();
  const output = await execFileOutput(command, args, {
    env: {},
    timeout: 30000,
    maxBuffer: 8 * 1024 * 1024,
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
  execute(
    operation: AnalysisOperation,
    parameters: Readonly<Record<string, JsonValue>>,
    options: ExecutionOptions = {},
  ) {
    const job = this.#queue.then(() =>
      this.#execute(operation, parameters, options),
    );
    this.#queue = job.then(
      () => undefined,
      () => undefined,
    );
    return job;
  }
  async #execute(
    operation: AnalysisOperation,
    parameters: Readonly<Record<string, JsonValue>>,
    options: ExecutionOptions,
  ) {
    if (this.#stop.signal.aborted)
      return err(closedAnalysisClientError("zword", operation));
    const signal = AbortSignal.any([
      this.#stop.signal,
      AbortSignal.timeout(120000),
      ...(options.signal ? [options.signal] : []),
    ]);
    const context = { analysisProfile: this.profile };
    const provider = this.profile.provider;
    try {
      signal.throwIfAborted();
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
    } catch (cause) {
      if (signal.aborted) return err(cancelledBy(operation, signal));
      return err(
        new ProviderAdapterError("zword", operation, {
          cause,
          userMessage:
            "Zword could not verify a complete result for this input. Check the file and Zword version, or reopen with another provider.",
        }),
      );
    }
  }
}
