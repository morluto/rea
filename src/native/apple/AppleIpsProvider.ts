import {
  completedStableArtifactObservation,
  type StableArtifactSnapshot,
  projectStableArtifactFailure,
  closeArtifactScope,
  readStableArtifact,
  readAdmittedRange,
  withStableArtifactHandle,
  artifactFileCompletion,
  artifactFilePrimaryFacts,
  assertArtifactReadActive,
  yieldArtifactRead,
  ArtifactResourceScope,
} from "../../resources/index.js";
import { FieldReader } from "./AppleIpsFieldReader.js";
import {
  type AppleIps,
  appleIpsBudgetLimit,
  type AppleIpsBudget,
  type InspectAppleIpsInput,
  type AppleIpsPartialObservation,
} from "../../domain/native/appleIps.js";
import type { AppleIpsPort } from "../../ports/binaryDiagnostics/AppleIpsPort.js";
import type { ExecutionOptions } from "../../ports/AnalysisProvider.js";
import type { AnalysisError } from "../../domain/analysisErrorBase.js";
import { parameterFileSizeConstraint } from "../../domain/analysisErrorCore.js";
import {
  isParseLimit,
  parseLimitConstraint,
} from "../../domain/parseFailureAnalysisError.js";
import { classifyProviderFailure } from "../../providers/classifyProviderFailure.js";
import { offlineArtifactFailureDialect } from "../../providers/offlineArtifactFailure.js";
import type { LimitRef } from "../../domain/parseFailure.js";
import { fixedAllowanceOptions } from "../../domain/fixedAllowanceRemediation.js";
import { err, ok } from "../../domain/result.js";
import { APPLE_IPS_PROVIDER } from "../../domain/investigationProviders.js";
import {
  APPLE_IPS_FORMAT,
  type AppleIpsFixedBoundary,
  type AppleIpsSelectedBoundary,
} from "./AppleIps.errors.js";
import { parseAppleIpsSteps } from "./AppleIpsParser.js";
import { resolveAppleIpsJoin } from "./AppleIpsMachOJoin.js";

const OPERATION = "inspect_apple_ips";

type SelectedIpsFile = {
  readonly path: string;
  readonly field: "path" | "join_path";
};

export class AppleIpsProvider implements AppleIpsPort {
  readonly identity = APPLE_IPS_PROVIDER;
  readonly #resources = new ArtifactResourceScope();

  close(): Promise<void> {
    return closeArtifactScope(this.#resources, APPLE_IPS_PROVIDER, OPERATION);
  }

  async inspect(input: InspectAppleIpsInput, options?: ExecutionOptions) {
    let completedReport: AppleIps | undefined;
    let candidateJoin: AppleIps | undefined;
    let active: SelectedIpsFile = { path: input.path, field: "path" };
    let completedSnapshot:
      | StableArtifactSnapshot
      | { readonly sha256: string; readonly bytes: number }
      | undefined;
    const read = new FieldReader(input.max_integer_text_bytes);
    try {
      return await this.#resources.run(async () => {
        const snapshot = await readStableArtifact(
          input.path,
          input.max_file_bytes,
          options?.signal,
          undefined,
          this.#resources,
        );
        completedSnapshot = snapshot;
        const signal = options?.signal;
        assertArtifactReadActive(signal);
        const steps = parseAppleIpsSteps(
          snapshot.bytes,
          {
            path: input.path,
            sha256: snapshot.sha256,
            bytes: snapshot.bytes.length,
          },
          input,
          read,
        );
        let step;
        try {
          do {
            step = steps.next();
            if (!step.done && signal !== undefined)
              await yieldArtifactRead(signal);
          } while (!step.done);
        } finally {
          steps.return(undefined as never);
        }
        const report = step.value;
        completedReport = report;
        if (signal !== undefined) await yieldArtifactRead(signal);
        if (input.join_path === undefined) return ok(report);
        const joinPath = input.join_path;
        active = { path: joinPath, field: "join_path" };
        completedSnapshot = undefined;
        completedReport = await withStableArtifactHandle(
          joinPath,
          input.max_join_bytes,
          {
            retainBytes: (size) => Math.min(size, 4096),
            signal: options?.signal,
            resourceScope: this.#resources,
            onIdentity: (identity) => {
              completedSnapshot = identity;
            },
          },
          async (joinHandle) => {
            assertArtifactReadActive(options?.signal);
            const readJoinRange: typeof joinHandle.readRange = (
              offset,
              length,
            ) =>
              offset >= 0 &&
              length >= 0 &&
              offset + length <= joinHandle.prefix.length
                ? Promise.resolve(
                    joinHandle.prefix.subarray(offset, offset + length),
                  )
                : readAdmittedRange(
                    "IPS Mach-O join",
                    joinHandle,
                    offset,
                    length,
                  );
            candidateJoin = {
              ...report,
              join: await resolveAppleIpsJoin(
                report,
                {
                  path: joinPath,
                  sha256: joinHandle.sha256,
                  size: joinHandle.size,
                  readRange: readJoinRange,
                },
                read,
              ),
            };
            return candidateJoin;
          },
        );
        assertArtifactReadActive(options?.signal);
        return ok(completedReport);
      });
    } catch (cause) {
      if (
        candidateJoin !== undefined &&
        artifactFileCompletion(cause)?.value === candidateJoin
      )
        completedReport = candidateJoin;
      const facts = artifactFilePrimaryFacts(cause);
      const primary = appleIpsFailurePrimary(facts, input, active);
      if (completedReport !== undefined) {
        const joinArtifact = completedStableArtifactObservation(
          cause,
          active.path,
          completedSnapshot,
        );
        primary.retainPartialObservation(
          active.field === "join_path" && joinArtifact !== undefined
            ? ({
                ...completedReport,
                join_artifact: joinArtifact,
              } satisfies AppleIpsPartialObservation)
            : completedReport,
        );
      }
      const failure = projectStableArtifactFailure(
        cause,
        primary,
        active.path,
        APPLE_IPS_PROVIDER.id,
        OPERATION,
        completedSnapshot,
      );
      return err(failure);
    }
  }
}

const SELECTED_BUDGETS = {
  threads: "max_threads",
  frames: "max_frames",
  images: "max_images",
  registers: "max_registers",
  integer_text: "max_integer_text_bytes",
} as const satisfies Record<AppleIpsSelectedBoundary, AppleIpsBudget>;

const isSelectedBoundary = (
  boundary: string,
): boundary is AppleIpsSelectedBoundary =>
  Object.hasOwn(SELECTED_BUDGETS, boundary);

const FIXED_BOUNDARY_UNITS: Readonly<Record<AppleIpsFixedBoundary, string>> = {
  termination_reasons: "termination reasons",
  unlisted_keys: "keys",
  nesting: "levels",
};

const isFixedBoundary = (name: string): name is AppleIpsFixedBoundary =>
  Object.hasOwn(FIXED_BOUNDARY_UNITS, name);

const resourceRecovery = ({ name, maximum }: LimitRef) =>
  isSelectedBoundary(name)
    ? {
        retryable: false,
        limit: appleIpsBudgetLimit(SELECTED_BUDGETS[name], maximum),
      }
    : fixedAllowanceOptions(
        `The IPS ${name.replaceAll("_", " ")} allowance`,
        "parser",
        {
          limit: maximum,
          ...(isFixedBoundary(name)
            ? { unit: FIXED_BOUNDARY_UNITS[name] }
            : {}),
        },
      );

const appleIpsFailurePrimary = (
  facts: ReturnType<typeof artifactFilePrimaryFacts>,
  input: InspectAppleIpsInput,
  { path, field }: SelectedIpsFile,
): AnalysisError => {
  const control = field === "path" ? "max_file_bytes" : "max_join_bytes";
  return classifyProviderFailure(
    facts.cause,
    offlineArtifactFailureDialect(facts, {
      providerId: APPLE_IPS_PROVIDER.id,
      operation: OPERATION,
      path,
      description: "report",
      field,
      recognise: (failure) =>
        isParseLimit(failure, APPLE_IPS_FORMAT)
          ? parseLimitConstraint(OPERATION, "capacity", failure, {
              ...resourceRecovery(failure.failure.limit),
              path,
            })
          : undefined,
      fileSize: (failure) =>
        parameterFileSizeConstraint(
          OPERATION,
          failure.message,
          appleIpsBudgetLimit(control, input[control]),
          failure.observedBytes,
          { cause: failure, reportedLimitContext: { selected_input: field } },
        ),
    }),
  );
};
