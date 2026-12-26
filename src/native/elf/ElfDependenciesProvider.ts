import { inspectElfArtifact } from "./elfArtifactInspection.js";
import { setImmediate as immediate } from "node:timers/promises";
import {
  isParseLimit,
  parseLimitConstraint,
} from "../../domain/parseFailureAnalysisError.js";
import { decodeLimit } from "../../domain/parseFailure.js";
import {
  closeArtifactScope,
  ArtifactResourceScope,
  assertArtifactReadActive,
} from "../../resources/index.js";
import { projectOfflineArtifactFailure } from "../../providers/classifyProviderFailure.js";
import { fixedAllowanceOptions } from "../../domain/fixedAllowanceRemediation.js";
import {
  elfDependencyBudgetLimit,
  type ElfDependencies,
  type InspectElfDependenciesInput,
} from "../../domain/native/elfDependencies.js";
import { ELF_DEPENDENCIES_PROVIDER } from "../../domain/investigationProviders.js";
import { parseElfDependenciesFromHandle } from "./ElfDependencyParser.js";

const OPERATION = "inspect_elf_dependencies";

export class ElfDependenciesProvider {
  readonly identity = ELF_DEPENDENCIES_PROVIDER;
  readonly #resources = new ArtifactResourceScope();

  close(): Promise<void> {
    return closeArtifactScope(
      this.#resources,
      ELF_DEPENDENCIES_PROVIDER,
      OPERATION,
    );
  }

  async inspect(
    input: InspectElfDependenciesInput,
    options?: { readonly signal?: AbortSignal },
  ) {
    return inspectElfArtifact(
      this.#resources,
      input,
      options,
      async (handle, artifact) => {
        assertArtifactReadActive(options?.signal);
        const parsed = await parseElfDependenciesFromHandle(
          handle,
          artifact,
          input,
          async () => {
            await immediate();
            assertArtifactReadActive(options?.signal);
          },
        );
        assertArtifactReadActive(options?.signal);
        return parsed;
      },
      (cause, observed) =>
        elfDependenciesFailure(
          cause,
          input,
          observed.identity,
          observed.completed,
        ),
    );
  }
}

const COUNT_BUDGETS = [
  "max_needed",
  "max_versions",
  "max_imports",
  "max_dynamic_symbols",
] as const;

const elfDependenciesFailure = (
  cause: unknown,
  input: InspectElfDependenciesInput,
  observed: { readonly sha256: string; readonly bytes: number } | undefined,
  completed?: ElfDependencies,
) => {
  return projectOfflineArtifactFailure(
    cause,
    {
      providerId: ELF_DEPENDENCIES_PROVIDER.id,
      operation: OPERATION,
      path: input.path,
      description: "ELF image",
      fallbackMessage: "ELF dependency inspection failed.",
      recognise: (failure) => {
        if (isParseLimit(failure, "elf-dependencies")) {
          const limit = failure.failure.limit;
          const parameter =
            COUNT_BUDGETS.find((name) => name === limit.name) ??
            (limit.name === "gnu_hash_entries"
              ? "max_dynamic_symbols"
              : undefined);
          if (parameter !== undefined) {
            const required =
              limit.name === "gnu_hash_entries" ||
              limit.name === "max_dynamic_symbols"
                ? limit.required
                : undefined;
            return parseLimitConstraint(
              OPERATION,
              limit.name === "gnu_hash_entries" ? "cpu" : "capacity",
              failure,
              {
                path: input.path,
                retryable: false,
                limit: elfDependencyBudgetLimit(
                  parameter,
                  input[parameter],
                  required,
                ),
              },
            );
          }
          return parseLimitConstraint(OPERATION, "memory", failure, {
            path: input.path,
            ...fixedAllowanceOptions(
              "The ELF dependency text budget fixed by the admitted image length",
              "parser",
              {
                limit: limit.maximum,
                unit: "bytes",
                narrowing:
                  "Repeated DT_NEEDED, version, or symbol string offsets are charged for each retained copy and can exceed the admitted image length; raising max_file_bytes does not raise retained text for repeated references in the same image.",
              },
            ),
          });
        }
        return undefined;
      },
      fileSize: (failure) =>
        parseLimitConstraint(
          OPERATION,
          "file-size",
          decodeLimit(
            "elf-dependencies",
            failure.message,
            { name: "max_file_bytes", maximum: input.max_file_bytes },
            { cause: failure },
          ),
          {
            path: input.path,
            retryable: false,
            limit: elfDependencyBudgetLimit(
              "max_file_bytes",
              input.max_file_bytes,
            ),
          },
        ),
    },
    observed,
    completed,
  );
};
