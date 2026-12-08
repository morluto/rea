import type { AnalysisError } from "../domain/analysisErrorBase.js";
import { err, ok, type Result } from "../domain/result.js";
import type { ExecutionOptions } from "../ports/AnalysisProvider.js";
import {
  readStableArtifact,
  type ArtifactResourceScope,
  type StableArtifactSnapshot,
} from "../resources/index.js";

const snapshotIdentity = (
  input: { readonly path: string },
  snapshot: StableArtifactSnapshot,
) => ({
  path: input.path,
  sha256: snapshot.sha256,
  bytes: snapshot.bytes.length,
});

type SnapshotIdentity = ReturnType<typeof snapshotIdentity>;
type SnapshotFailure<Input> = (
  cause: unknown,
  input: Input,
  snapshot: StableArtifactSnapshot | undefined,
) => AnalysisError;

/** Admit a selected file once, then decode its verified bytes after descriptor close. */
export const inspectBufferedArtifact = async <
  Input extends { readonly path: string },
  Report,
>(
  resources: ArtifactResourceScope,
  input: Input,
  options: ExecutionOptions | undefined,
  allowance: (input: Input) => number,
  decode: (bytes: Buffer, identity: SnapshotIdentity, input: Input) => Report,
  failure: SnapshotFailure<Input>,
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
    return ok(decode(snapshot.bytes, snapshotIdentity(input, snapshot), input));
  } catch (cause: unknown) {
    return err(failure(cause, input, snapshot));
  }
};

/** Keep the artifact scope active through decoding and retain a completed read on failure. */
export const inspectScopedBufferedArtifact = async <
  Input extends { readonly path: string; readonly max_file_bytes: number },
  Report,
>(
  resources: ArtifactResourceScope,
  input: Input,
  options: ExecutionOptions | undefined,
  decode: (
    bytes: Buffer,
    identity: SnapshotIdentity,
    input: Input,
  ) => Report | Promise<Report>,
  failure: SnapshotFailure<Input>,
): Promise<Result<Report, AnalysisError>> => {
  let snapshot: StableArtifactSnapshot | undefined;
  try {
    const report = await resources.run(async () => {
      snapshot = await readStableArtifact(
        input.path,
        input.max_file_bytes,
        options?.signal,
        undefined,
        resources,
      );
      return decode(snapshot.bytes, snapshotIdentity(input, snapshot), input);
    });
    return ok(report);
  } catch (cause: unknown) {
    return err(failure(cause, input, snapshot));
  }
};
