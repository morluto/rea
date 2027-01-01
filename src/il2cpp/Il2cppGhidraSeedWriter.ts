import { lstat } from "node:fs/promises";
import { isAbsolute } from "node:path";
import type { ExecutionOptions } from "../ports/AnalysisProvider.js";
import type {
  Il2cppSeedWriterPort,
  Il2cppSeedOutput,
  Il2cppSeedReceipt,
} from "../ports/il2cpp/Il2cppSeedWriterPort.js";
import {
  writeTextParts,
  ArtifactResourceScope,
  ArtifactReaderFailure,
  AnalysisCleanupLease,
} from "../resources/index.js";
import { AnalysisError } from "../domain/analysisErrorBase.js";
import {
  AnalysisInputError,
  occupiedHostCapacityConstraint,
  OwnerCancellation,
  cancelledBy,
} from "../domain/analysisErrorCore.js";
import { EvidenceFileError } from "../domain/evidenceErrors.js";
import { ProviderCleanupError } from "../domain/providerCleanupError.js";
import type { Il2cppMetadata } from "../domain/il2cpp/il2cppMetadata.js";
import { err, ok, type Result } from "../domain/result.js";
import { ghidraDefaultBase, il2cppGhidraSeeds } from "./Il2cppGhidraSeeds.js";

const OPERATION = "inspect_il2cpp_metadata";
const invalid = (field: string, message: string) =>
  new AnalysisInputError(OPERATION, undefined, [
    { path: [field], reason: "invalid_value", message },
  ]);

export class Il2cppGhidraSeedWriter implements Il2cppSeedWriterPort {
  readonly #resources = new ArtifactResourceScope();
  readonly #cleanup = AnalysisCleanupLease.forCloseOwner(
    this.#resources,
    "IL2CPP seed output resources",
  );
  #writing: Promise<Result<Il2cppSeedReceipt, AnalysisError>> | undefined;
  #closed = false;

  #cleanupFailure(
    resources: readonly string[],
    reason: string,
    cause?: unknown,
  ): ProviderCleanupError {
    const failure = new ProviderCleanupError(
      "il2cpp-metadata",
      resources,
      { reason },
      {
        cause,
        operation: OPERATION,
        remediationAction:
          "Retry cleanup on the same seed writer. Check for a published seed file before starting another export.",
      },
    );
    this.#cleanup.bindCleanupError(failure);
    return failure;
  }

  #unavailable(options?: ExecutionOptions): AnalysisError | undefined {
    if (options?.signal?.aborted) return cancelledBy(OPERATION, options.signal);
    if (this.#resources.hasPending)
      return this.#cleanupFailure(
        this.#resources.cleanupResources,
        "Seed output cleanup is pending.",
      );
    if (this.#closed)
      return cancelledBy(OPERATION, OwnerCancellation.ownerClosed, {
        userMessage:
          "The seed writer is closed. Start a new inspection with a fresh writer and an unused output path.",
      });
    if (this.#writing !== undefined)
      return occupiedHostCapacityConstraint(
        OPERATION,
        "A seed export is already running.",
        { active_seed_exports: 1, maximum_concurrent_seed_exports: 1 },
        {
          remediationAction:
            "Wait for the active seed export to finish, then retry with an unused output path.",
        },
      );
    return undefined;
  }

  async check(
    output: Il2cppSeedOutput,
    options?: ExecutionOptions,
  ): Promise<Result<void, AnalysisError>> {
    const failure = this.#unavailable(options);
    return failure === undefined
      ? this.#checkDestination(output)
      : err(failure);
  }

  async #checkDestination(
    output: Il2cppSeedOutput,
  ): Promise<Result<void, AnalysisError>> {
    if (!isAbsolute(output.path))
      return err(
        invalid(
          "ghidra_seeds",
          "Seed output needs an absolute filesystem path.",
        ),
      );
    if (
      output.base !== undefined &&
      !/^0[xX][0-9a-fA-F]{1,16}$/u.test(output.base)
    )
      return err(
        invalid("seed_base", "Seed base must be a 64-bit hexadecimal address."),
      );
    try {
      await lstat(output.path);
      return err(
        invalid(
          "ghidra_seeds",
          `--ghidra-seeds ${output.path} already exists; seed files are created, never replaced.`,
        ),
      );
    } catch (cause) {
      if (cause instanceof Error && "code" in cause && cause.code === "ENOENT")
        return ok(undefined);
      if (cause instanceof Error && "code" in cause && cause.code === "ENOTDIR")
        return err(
          invalid(
            "ghidra_seeds",
            `--ghidra-seeds ${output.path} has a parent path component that is not a directory; choose an output path inside an existing directory.`,
          ),
        );
      return err(
        new EvidenceFileError("write", "io", { path: output.path, cause }),
      );
    }
  }
  async write(
    report: Il2cppMetadata,
    output: Il2cppSeedOutput,
    options?: ExecutionOptions,
  ): Promise<Result<Il2cppSeedReceipt, AnalysisError>> {
    const failure = this.#unavailable(options);
    if (failure !== undefined) return err(failure);
    this.#writing = this.#write(report, output, options);
    try {
      return await this.#writing;
    } finally {
      this.#writing = undefined;
    }
  }

  async #write(
    report: Il2cppMetadata,
    output: Il2cppSeedOutput,
    options: ExecutionOptions | undefined,
  ): Promise<Result<Il2cppSeedReceipt, AnalysisError>> {
    const ready = await this.#checkDestination(output);
    if (!ready.ok) return ready;
    if (report.binary === null)
      return err(invalid("binary_path", "Ghidra seeds need binary_path."));
    let seeds;
    try {
      seeds = il2cppGhidraSeeds(
        report,
        output.base === undefined
          ? ghidraDefaultBase(report.binary)
          : BigInt(output.base),
      );
    } catch (cause) {
      if (cause instanceof AnalysisError) return err(cause);
      throw cause;
    }
    const written = await writeTextParts(
      [seeds.text],
      output.path,
      false,
      this.#resources,
      options?.signal === undefined
        ? undefined
        : { signal: options.signal, operation: OPERATION },
    );
    if (!written.ok) {
      if (written.error.cleanupIncomplete)
        this.#cleanup.bindCleanupError(written.error);
      return written;
    }
    return ok({
      ...written.value,
      functions: seeds.functions,
      folded: seeds.folded,
      no_body: seeds.no_body,
      unknown: seeds.unknown,
      generic_instances: seeds.generic_instances,
    });
  }
  async close(): Promise<void> {
    this.#closed = true;
    if (this.#writing !== undefined) await Promise.allSettled([this.#writing]);
    try {
      await this.#cleanup.release();
    } catch (cause) {
      if (
        !(cause instanceof ArtifactReaderFailure) ||
        cause.cleanup === undefined
      )
        throw cause;
      throw this.#cleanupFailure(
        cause.cleanup.resources,
        cause.cleanup.reason,
        cause,
      );
    }
  }
}
