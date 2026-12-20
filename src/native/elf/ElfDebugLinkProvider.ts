import {
  readElfArtifact,
  type ElfArtifactObservation,
} from "./elfArtifactInspection.js";
import { parseLimitConstraint } from "../../domain/parseFailureAnalysisError.js";
import { decodeLimit } from "../../domain/parseFailure.js";
import {
  closeArtifactScope,
  ArtifactReaderFailure,
  completedStableArtifactStream,
  streamStableArtifact,
  type StableArtifactStream,
  artifactFileCompletion,
  ArtifactResourceScope,
  selectedFileRequirement,
} from "../../resources/index.js";
import type { ExecutionOptions } from "../../ports/AnalysisProvider.js";
import type { ElfDebugLinkPort } from "../../ports/binaryDiagnostics/ElfDebugLinkPort.js";
import { projectOfflineArtifactFailure } from "../../providers/classifyProviderFailure.js";
import {
  ELF_DEBUG_LINK_CANDIDATE_INCOMPLETE_LIMITATION,
  ELF_DEBUG_LINK_CANDIDATE_COMPARISON_INCOMPLETE_LIMITATION,
  ELF_DEBUG_LINK_READ_BUDGETS,
  DEFAULT_ELF_DEBUG_CANDIDATE_BYTES,
  elfDebugCandidateBudgetLimit,
  type ElfDebugLink,
  type InspectElfDebugLinkInput,
} from "../../domain/native/elfDebugLink.js";
import { err, ok } from "../../domain/result.js";
import type { AnalysisPartialObservation } from "../../domain/analysisErrorBase.js";
import { ELF_DEBUG_LINK_PROVIDER } from "../../domain/investigationProviders.js";
import { nativeStructureConstraint } from "../../domain/native/nativeStructureBudget.js";
import {
  continueGnuDebuglinkCrc32,
  parseElfDebugLinkFromHandle,
  unreadableElfDebugCandidate,
  verifyElfDebugCandidate,
  verifyElfDebugCandidateCooperative,
  type ElfDebugCandidateFile,
} from "./ElfDebugLink.js";
import { elfNoteLimitConstraint } from "./elfNoteLimitConstraint.js";
import { elfReadBudgetLimit } from "../../domain/native/elfReadBudgets.js";

const OPERATION = "inspect_elf_debug_link";

type SelectedField = "path" | "candidate_path";

export class ElfDebugLinkProvider implements ElfDebugLinkPort {
  readonly identity = ELF_DEBUG_LINK_PROVIDER;
  readonly #resources = new ArtifactResourceScope();

  close(): Promise<void> {
    return closeArtifactScope(
      this.#resources,
      ELF_DEBUG_LINK_PROVIDER,
      OPERATION,
    );
  }

  async inspect(input: InspectElfDebugLinkInput, options?: ExecutionOptions) {
    let field: SelectedField = "path";
    let candidatePhase: CandidatePhase | undefined;
    let candidate: StableArtifactStream | undefined;
    let crc32 = 0;
    const observedImage: ElfArtifactObservation<ElfDebugLink> = {};
    try {
      return await this.#resources.run(async () => {
        field = "path";
        const image = await readElfArtifact(
          this.#resources,
          input,
          options,
          observedImage,
          (handle, artifact) =>
            parseElfDebugLinkFromHandle(
              handle,
              artifact,
              input,
              options?.signal,
            ),
        );
        if (input.candidate_path === undefined) return ok(image);
        field = "candidate_path";
        candidatePhase = { report: image, path: input.candidate_path };
        try {
          candidate = await streamStableArtifact(
            input.candidate_path,
            input.max_candidate_bytes ?? DEFAULT_ELF_DEBUG_CANDIDATE_BYTES,
            {
              retainBytes: (size) =>
                size <= input.max_file_bytes ? size : ELF_HEADER_PREFIX_BYTES,
              onChunk: (chunk) => {
                crc32 = continueGnuDebuglinkCrc32(crc32, chunk);
              },
              signal: options?.signal,
              resourceScope: this.#resources,
            },
          );
        } catch (cause) {
          if (!candidateUnreadable(cause)) throw cause;
          return ok(unreadableElfDebugCandidate(image));
        }
        return ok(
          await verifiedCandidate(
            candidatePhase,
            candidate,
            crc32,
            input,
            options?.signal,
          ),
        );
      });
    } catch (cause) {
      let retained: AnalysisPartialObservation | undefined;
      if (candidatePhase !== undefined)
        retained = candidatePhaseObservation(
          candidatePhase,
          cause,
          crc32,
          input,
          candidate,
        );
      else if (observedImage.completed !== undefined) {
        retained =
          input.candidate_path === undefined
            ? observedImage.completed
            : incompleteCandidateObservation(observedImage.completed);
      }
      return err(
        elfDebugLinkFailure(cause, input, field, {
          retained,
          imageSnapshot:
            candidatePhase === undefined ? observedImage.identity : undefined,
        }),
      );
    }
  }
}

type CandidatePhase = { readonly report: ElfDebugLink; readonly path: string };

const candidateFile = (
  phase: CandidatePhase,
  candidate: StableArtifactStream,
  crc32: number,
): ElfDebugCandidateFile => ({
  path: phase.path,
  sha256: candidate.sha256,
  bytes: candidate.size,
  crc32,
  prefix: candidate.prefix,
});

const verifiedCandidate = (
  phase: CandidatePhase,
  candidate: StableArtifactStream,
  crc32: number,
  input: InspectElfDebugLinkInput,
  signal?: AbortSignal,
): Promise<ElfDebugLink> =>
  verifyElfDebugCandidateCooperative(
    phase.report,
    candidateFile(phase, candidate, crc32),
    input,
    signal,
  );

const incompleteCandidateObservation = (
  report: ElfDebugLink,
): ElfDebugLink => ({
  ...report,
  limitation_codes: [...report.limitation_codes, "candidate_read_incomplete"],
  limitations: [
    ...report.limitations,
    ELF_DEBUG_LINK_CANDIDATE_INCOMPLETE_LIMITATION,
  ],
});

const unverifiedCandidateObservation = (
  report: ElfDebugLink,
  candidate: ElfDebugCandidateFile,
): ElfDebugLink => ({
  ...report,
  candidate: {
    path: candidate.path,
    sha256: candidate.sha256,
    bytes: candidate.bytes,
    format: null,
    byte_order: null,
    debug_info: "unknown",
    symtab: "unknown",
  },
  limitation_codes: [
    ...report.limitation_codes,
    "candidate_comparison_incomplete",
  ],
  limitations: [
    ...report.limitations,
    ELF_DEBUG_LINK_CANDIDATE_COMPARISON_INCOMPLETE_LIMITATION,
  ],
});

const candidatePhaseObservation = (
  phase: CandidatePhase,
  cause: unknown,
  crc32: number,
  input: InspectElfDebugLinkInput,
  candidate: StableArtifactStream | undefined,
): AnalysisPartialObservation => {
  if (candidate !== undefined)
    return unverifiedCandidateObservation(
      phase.report,
      candidateFile(phase, candidate, crc32),
    );
  const completed = completedStableArtifactStream(cause);
  if (completed === undefined)
    return incompleteCandidateObservation(phase.report);
  const file = candidateFile(phase, completed, crc32);
  if (artifactFileCompletion(cause)?.cancellation !== undefined)
    return unverifiedCandidateObservation(phase.report, file);
  try {
    return verifyElfDebugCandidate(phase.report, file, input);
  } catch {
    return unverifiedCandidateObservation(phase.report, file);
  }
};

const ELF_HEADER_PREFIX_BYTES = 64;

const candidateUnreadable = (cause: unknown): boolean => {
  if (cause instanceof ArtifactReaderFailure)
    return cause.cleanup === undefined && cause.reason === "integrity";
  if (!(cause instanceof Error) || !("code" in cause)) return false;
  return (
    cause.code === "ENOENT" ||
    cause.code === "ENOTDIR" ||
    cause.code === "EACCES" ||
    cause.code === "EPERM" ||
    cause.code === "EIO"
  );
};

const selectedPath = (
  input: InspectElfDebugLinkInput,
  field: SelectedField,
): string =>
  field === "candidate_path"
    ? (input.candidate_path ?? input.path)
    : input.path;

const elfDebugLinkFailure = (
  cause: unknown,
  input: InspectElfDebugLinkInput,
  field: SelectedField,
  {
    retained,
    imageSnapshot,
  }: {
    readonly retained: AnalysisPartialObservation | undefined;
    readonly imageSnapshot?:
      | { readonly sha256: string; readonly bytes: number }
      | undefined;
  },
) => {
  const path = selectedPath(input, field);
  return projectOfflineArtifactFailure(
    cause,
    {
      providerId: ELF_DEBUG_LINK_PROVIDER.id,
      operation: OPERATION,
      path,
      description:
        field === "candidate_path" ? "debug file candidate" : "ELF image",
      field,
      fallbackMessage: "ELF debug-link inspection failed.",
      recognise: (failure) =>
        nativeStructureConstraint(OPERATION, failure) ??
        elfNoteLimitConstraint(
          OPERATION,
          failure,
          input,
          ELF_DEBUG_LINK_READ_BUDGETS,
        ),
      fileSize: (failure) => {
        const candidate = field === "candidate_path";
        const maxCandidateBytes =
          input.max_candidate_bytes ?? DEFAULT_ELF_DEBUG_CANDIDATE_BYTES;
        return parseLimitConstraint(
          OPERATION,
          "file-size",
          decodeLimit(
            "elf-debug-link",
            failure.message,
            {
              name: candidate ? "max_candidate_bytes" : "max_file_bytes",
              maximum: candidate ? maxCandidateBytes : input.max_file_bytes,
              ...(failure.observedBytes === undefined
                ? {}
                : { required: failure.observedBytes }),
            },
            { cause: failure },
          ),
          {
            retryable: false,
            limit: candidate
              ? elfDebugCandidateBudgetLimit(
                  maxCandidateBytes,
                  selectedFileRequirement(failure).required_value,
                )
              : elfReadBudgetLimit(
                  ELF_DEBUG_LINK_READ_BUDGETS,
                  "max_file_bytes",
                  input.max_file_bytes,
                ),
          },
        );
      },
    },
    imageSnapshot,
    retained,
  );
};
