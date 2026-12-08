import type { AnalysisError } from "../domain/analysisErrorBase.js";
import { err, ok, type Result } from "../domain/result.js";
import type { ExecutionOptions } from "../ports/AnalysisProvider.js";
import {
  readStableArtifact,
  type ArtifactResourceScope,
  type StableArtifactSnapshot,
} from "../resources/index.js";

/** Admit a selected file once, then decode its verified bytes after descriptor close. */
export const inspectBufferedArtifact = async <
  Input extends { readonly path: string },
  Report,
>(
  resources: ArtifactResourceScope,
  input: Input,
  options: ExecutionOptions | undefined,
  allowance: (input: Input) => number,
  decode: (
    bytes: Buffer,
    identity: {
      readonly path: string;
      readonly sha256: string;
      readonly bytes: number;
    },
    input: Input,
  ) => Report,
  failure: (
    cause: unknown,
    input: Input,
    snapshot: StableArtifactSnapshot | undefined,
  ) => AnalysisError,
): Promise<Result<Report, AnalysisError>> => {
  let snapshot: StableArtifactSnapshot | undefined;
  try {
    snapshot = await resources.run(() =>
      readStableArtifact(
        input.path,
        allowance(input),
        options?.signal,
        undefined,
        resources,
      ),
    );
    return ok(
      decode(
        snapshot.bytes,
        {
          path: input.path,
          sha256: snapshot.sha256,
          bytes: snapshot.bytes.length,
        },
        input,
      ),
    );
  } catch (cause: unknown) {
    return err(failure(cause, input, snapshot));
  }
};
