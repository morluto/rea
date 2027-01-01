import {
  ArtifactResourceScope,
  artifactParseFailure,
  closeArtifactScope,
  readStableArtifact,
  type CompletedStableArtifact,
} from "../../resources/index.js";
import type { WindowsMinidumpPort } from "../../ports/binaryDiagnostics/WindowsMinidumpPort.js";
import type { ExecutionOptions } from "../../ports/AnalysisProvider.js";
import {
  isParseLimit,
  parseLimitConstraint,
} from "../../domain/parseFailureAnalysisError.js";
import { WINDOWS_MINIDUMP_FORMAT as FORMAT } from "../../domain/native/windowsMinidumpFormat.js";
import {
  windowsMinidumpBudgetLimit,
  type InspectWindowsMinidumpInput,
} from "../../domain/native/windowsMinidump.js";
import { err, ok } from "../../domain/result.js";
import { WINDOWS_MINIDUMP_PROVIDER } from "../../domain/investigationProviders.js";
import { projectOfflineArtifactFailure } from "../../providers/classifyProviderFailure.js";
import { artifactFileSizeConstraint } from "../../providers/offlineArtifactFailure.js";
import { parseWindowsMinidump } from "./WindowsMinidumpParser.js";

const OPERATION = "inspect_windows_minidump";

export class WindowsMinidumpProvider implements WindowsMinidumpPort {
  readonly identity = WINDOWS_MINIDUMP_PROVIDER;
  readonly #resources = new ArtifactResourceScope();

  close(): Promise<void> {
    return closeArtifactScope(this.#resources, this.identity, OPERATION);
  }

  async inspect(
    input: InspectWindowsMinidumpInput,
    options?: ExecutionOptions,
  ) {
    let observed: CompletedStableArtifact | undefined;
    const signal = options?.signal;
    try {
      return await this.#resources.run(async () => {
        const snapshot = await readStableArtifact(
          input.path,
          input.max_file_bytes,
          signal,
          undefined,
          this.#resources,
        );
        const artifact = {
          path: input.path,
          sha256: snapshot.sha256,
          bytes: snapshot.bytes.length,
        };
        observed = artifact;
        return ok(
          await parseWindowsMinidump(snapshot.bytes, artifact, input, signal),
        );
      }, options?.signal);
    } catch (cause) {
      const failure =
        isParseLimit(cause, FORMAT) && !Object.is(cause, signal?.reason)
          ? cause
          : artifactParseFailure(cause, signal);
      return err(minidumpFailure(failure, input, observed));
    }
  }
}

const minidumpFailure = (
  cause: unknown,
  input: InspectWindowsMinidumpInput,
  observed: CompletedStableArtifact | undefined,
) =>
  projectOfflineArtifactFailure(
    cause,
    {
      providerId: WINDOWS_MINIDUMP_PROVIDER.id,
      operation: OPERATION,
      path: input.path,
      description: "Windows minidump",
      fallbackMessage: "Minidump inspection failed.",
      fileSize: (failure) =>
        artifactFileSizeConstraint(
          OPERATION,
          FORMAT,
          failure,
          windowsMinidumpBudgetLimit("max_file_bytes", input.max_file_bytes),
        ),
      recognise: (failure, origin) => {
        if (origin !== "owned-or-classified" || !isParseLimit(failure, FORMAT))
          return undefined;
        const { name, maximum } = failure.failure.limit;
        if (name === "max_entries")
          return parseLimitConstraint(OPERATION, "capacity", failure, {
            retryable: false,
            limit: windowsMinidumpBudgetLimit("max_entries", maximum),
          });
        if (name === "max_name_bytes")
          return parseLimitConstraint(OPERATION, "memory", failure, {
            retryable: false,
            limit: windowsMinidumpBudgetLimit("max_name_bytes", maximum),
          });
        return undefined;
      },
    },
    observed,
  );
