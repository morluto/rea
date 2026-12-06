import { setImmediate as immediate } from "node:timers/promises";
import {
  isParseLimit,
  parseLimitConstraint,
} from "../../domain/parseFailureAnalysisError.js";
import { decodeLimit } from "../../domain/parseFailure.js";
import {
  closeArtifactResources,
  projectStableArtifactFailure,
  withStableArtifactHandle,
  artifactFilePrimaryFacts,
  ArtifactResourceScope,
  assertArtifactReadActive,
} from "../../resources/index.js";
import { classifyProviderFailure } from "../../providers/classifyProviderFailure.js";
import { offlineArtifactFailureDialect } from "../../providers/offlineArtifactFailure.js";
import { fixedAllowanceOptions } from "../../domain/fixedAllowanceRemediation.js";
import {
  elfDependencyBudgetLimit,
  type ElfDependencies,
  type ElfDependencyBudget,
  type InspectElfDependenciesInput,
} from "../../domain/native/elfDependencies.js";
import { err, ok } from "../../domain/result.js";
import { ELF_DEPENDENCIES_PROVIDER } from "../../domain/investigationProviders.js";
import { parseElfDependenciesFromHandle } from "./ElfDependencyParser.js";

const OPERATION = "inspect_elf_dependencies";
const HEADER_PREFIX_BYTES = 4096;

/** Portable parser over one bounded, identity-checked regular file. */
/**
 * Satisfies ElfDependenciesPort structurally; composition
 * checks the fit, so this provider does not import the application layer.
 */
export class ElfDependenciesProvider {
  readonly identity = ELF_DEPENDENCIES_PROVIDER;
  readonly #resources = new ArtifactResourceScope();

  close(): Promise<void> {
    return closeArtifactResources(
      () => this.#resources.close(),
      ELF_DEPENDENCIES_PROVIDER,
      OPERATION,
    );
  }

  async inspect(
    input: InspectElfDependenciesInput,
    options?: { readonly signal?: AbortSignal },
  ) {
    let completed: ElfDependencies | undefined;
    let observed:
      | { readonly sha256: string; readonly bytes: number }
      | undefined;
    try {
      return await this.#resources.run(async () => {
        const result = await withStableArtifactHandle<ElfDependencies>(
          input.path,
          input.max_file_bytes,
          {
            signal: options?.signal,
            resourceScope: this.#resources,
            retainBytes: (size) => Math.min(size, HEADER_PREFIX_BYTES),
            onIdentity: (identity) => {
              observed = identity;
            },
            onVerifiedResult: (value) => {
              completed = value;
            },
          },
          async (handle) => {
            assertArtifactReadActive(options?.signal);
            const parsed = await parseElfDependenciesFromHandle(
              handle,
              {
                path: input.path,
                sha256: handle.sha256,
                bytes: handle.size,
              },
              input,
              async () => {
                await immediate();
                assertArtifactReadActive(options?.signal);
              },
            );
            assertArtifactReadActive(options?.signal);
            return parsed;
          },
        );
        return ok(result);
      });
    } catch (cause) {
      return err(elfDependenciesFailure(cause, input, observed, completed));
    }
  }
}

/** The count budgets the parser names in its limit. */
const COUNT_BUDGETS = ["max_needed", "max_versions", "max_imports"] as const;

/**
 * The per-call budget whose effective value or ceiling a dependency limit
 * names. A declared count above a budget's ceiling reports that budget at
 * its maximum value, so the refusal names the control even when raising it
 * cannot admit the same image.
 */
const dependencyLimitControl = (
  name: string,
): ElfDependencyBudget | undefined => {
  for (const parameter of COUNT_BUDGETS)
    if (name === parameter || name === `${parameter}_ceiling`)
      return parameter;
  if (name === "gnu_hash_entries" || name === "dynamic_symbols")
    return "max_imports";
  return undefined;
};

/**
 * Limits whose count a table declares in full. A walk that stops at its
 * first excess knows only a lower bound, so its refusal reports no
 * required_value; the lower bound stays in reportedLimits.
 */
const DECLARED_COUNT_LIMITS: ReadonlySet<string> = new Set([
  "gnu_hash_entries",
  "dynamic_symbols",
]);

const elfDependenciesFailure = (
  cause: unknown,
  input: InspectElfDependenciesInput,
  observed: { readonly sha256: string; readonly bytes: number } | undefined,
  completed?: ElfDependencies,
) => {
  const facts = artifactFilePrimaryFacts(cause);
  const primary = classifyProviderFailure(
    facts.cause,
    offlineArtifactFailureDialect(facts, {
      providerId: ELF_DEPENDENCIES_PROVIDER.id,
      operation: OPERATION,
      path: input.path,
      description: "ELF image",
      fallbackMessage: "ELF dependency inspection failed.",
      recognise: (failure) => {
        if (isParseLimit(failure, "elf-dependencies")) {
          const limit = failure.failure.limit;
          const parameter = dependencyLimitControl(limit.name);
          if (parameter !== undefined)
            return parseLimitConstraint(
              OPERATION,
              limit.name === "gnu_hash_entries" ? "cpu" : "capacity",
              failure,
              {
                path: input.path,
                retryable: false,
                limit: {
                  ...elfDependencyBudgetLimit(parameter, limit.maximum),
                  ...(DECLARED_COUNT_LIMITS.has(limit.name) &&
                  typeof limit.required === "number"
                    ? { required_value: limit.required }
                    : {}),
                },
              },
            );
          const text =
            limit.name === "scanned_text_bytes" ||
            limit.name === "retained_text_bytes";
          if (text)
            return parseLimitConstraint(OPERATION, "memory", failure, {
              path: input.path,
              ...fixedAllowanceOptions(
                "The ELF dependency text budget fixed by the admitted image length",
                "parser",
                { limit: limit.maximum, unit: "bytes" },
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
    }),
  );
  if (completed !== undefined) primary.retainPartialObservation(completed);
  return projectStableArtifactFailure(
    cause,
    primary,
    input.path,
    ELF_DEPENDENCIES_PROVIDER.id,
    OPERATION,
    observed,
  );
};
