import type { AnalysisError } from "../../domain/analysisErrorBase.js";
import { err, ok, type Result } from "../../domain/result.js";
import {
  withStableArtifactHandle,
  type ArtifactResourceScope,
  type StableArtifactHandle,
} from "../../resources/index.js";

interface SelectedElfArtifact {
  readonly path: string;
  readonly max_file_bytes: number;
}

interface ElfReadOptions {
  readonly signal?: AbortSignal | undefined;
}

type FileIdentity = { readonly sha256: string; readonly bytes: number };

export interface ElfArtifactObservation<Report> {
  identity?: FileIdentity;
  completed?: Report;
}

type ParseElfArtifact<Report> = (
  handle: StableArtifactHandle,
  artifact: FileIdentity & { readonly path: string },
) => Promise<Report>;

const HEADER_PREFIX_BYTES = 4096;

/** Read one selected ELF on its already-admitted scope and retain only verified facts. */
export const readElfArtifact = <Report>(
  resources: ArtifactResourceScope,
  input: SelectedElfArtifact,
  options: ElfReadOptions | undefined,
  observed: ElfArtifactObservation<Report>,
  parse: ParseElfArtifact<Report>,
): Promise<Report> =>
  withStableArtifactHandle(
    input.path,
    input.max_file_bytes,
    {
      signal: options?.signal,
      resourceScope: resources,
      retainBytes: (size) => Math.min(size, HEADER_PREFIX_BYTES),
      onIdentity: (identity) => {
        observed.identity = identity;
      },
      onVerifiedResult: (report) => {
        observed.completed = report;
      },
    },
    (handle) =>
      parse(handle, {
        path: input.path,
        sha256: handle.sha256,
        bytes: handle.size,
      }),
  );

/** Admit a single-file ELF inspection and project its own failure after finalization. */
export const inspectElfArtifact = async <Report>(
  resources: ArtifactResourceScope,
  input: SelectedElfArtifact,
  options: ElfReadOptions | undefined,
  parse: ParseElfArtifact<Report>,
  failure: (
    cause: unknown,
    observed: ElfArtifactObservation<Report>,
  ) => AnalysisError,
): Promise<Result<Report, AnalysisError>> => {
  const observed: ElfArtifactObservation<Report> = {};
  try {
    return await resources.run(async () =>
      ok(await readElfArtifact(resources, input, options, observed, parse)),
    );
  } catch (cause: unknown) {
    return err(failure(cause, observed));
  }
};
