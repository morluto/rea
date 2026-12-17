import type { BinaryTarget } from "../domain/binaryTargetTypes.js";
import { readFileHandleRange } from "../filesystem/readFileHandleRange.js";
import {
  withArtifactRegularFile,
  assertArtifactReadActive,
  artifactSelectedPathErrno,
} from "./ArtifactFileOperation.js";
import { ArtifactReaderFailure, malformedArtifact } from "./ArtifactReader.js";
import type { ArtifactResourceScope } from "./ArtifactResourceScope.js";
import { hashStableRootArtifactHandle } from "./StableRootArtifact.js";
import { targetDigestChangedFailure } from "./withArtifactTargetIdentity.js";
import { errorMessage } from "../kernel/errorMessage.js";
import { isSafeByteRange } from "../kernel/isSafeByteRange.js";

export interface MachoTargetSource {
  readonly bytes: number;
  readSlice(
    sliceOffset: number,
    sliceSize: number,
    offset: number,
    length: number,
  ): Promise<Uint8Array>;
}

export class MachoTargetSourceVerificationFailure extends ArtifactReaderFailure {
  constructor(
    readonly outcome:
      | { readonly kind: "completed"; readonly value: unknown }
      | { readonly kind: "failed"; readonly cause: unknown },
    readonly verificationCause: unknown,
  ) {
    super(
      verificationCause instanceof ArtifactReaderFailure
        ? verificationCause.reason
        : "io",
      errorMessage(verificationCause),
      {
        cause: verificationCause,
        ...(verificationCause instanceof ArtifactReaderFailure
          ? {
              ...verificationCause.primaryFacts(),
              ...(verificationCause.cancellation === undefined
                ? {}
                : { cancellation: verificationCause.cancellation }),
            }
          : { integrityCheck: undefined, parseFailure: undefined }),
      },
      verificationCause instanceof ArtifactReaderFailure
        ? verificationCause.details
        : undefined,
    );
  }

  get completed(): unknown {
    return this.outcome.kind === "completed" ? this.outcome.value : undefined;
  }
}

export const withMachoTargetSource = <T>(
  target: Pick<BinaryTarget, "path" | "sha256">,
  resources: ArtifactResourceScope,
  signal: AbortSignal | undefined,
  run: (source: MachoTargetSource) => Promise<T>,
): Promise<T> =>
  withArtifactRegularFile(
    target.path,
    resources,
    signal,
    async ({ handle, initial }) => {
      const verify = async () => {
        const digest = await hashStableRootArtifactHandle(
          target.path,
          handle,
          initial,
          signal,
        ).catch((cause: unknown) => {
          if (artifactSelectedPathErrno(cause) !== undefined)
            throw new ArtifactReaderFailure(
              "integrity",
              `Active Mach-O target changed: ${target.path}`,
              { cause, integrityCheck: "container-identity" },
            );
          throw cause;
        });
        if (digest.sha256 !== target.sha256)
          throw targetDigestChangedFailure(
            "Mach-O target",
            target.sha256,
            digest.sha256,
          );
      };
      await verify();
      const source: MachoTargetSource = {
        bytes: initial.size,
        async readSlice(sliceOffset, sliceSize, offset, length) {
          if (
            !isSafeByteRange(sliceOffset, sliceSize) ||
            !isSafeByteRange(offset, length) ||
            sliceOffset > initial.size - sliceSize ||
            offset > sliceSize - length
          )
            throw malformedArtifact(
              "macho",
              "Mach-O read exceeds the selected slice.",
            );
          const bytes = await readFileHandleRange(
            handle,
            sliceOffset + offset,
            length,
            () => assertArtifactReadActive(signal),
          );
          if (bytes.byteLength !== length)
            throw new ArtifactReaderFailure(
              "integrity",
              "Mach-O source changed during slice read.",
              { integrityCheck: "read-coverage" },
            );
          return bytes;
        },
      };
      let outcome:
        | { readonly kind: "completed"; readonly value: T }
        | { readonly kind: "failed"; readonly cause: unknown };
      try {
        outcome = { kind: "completed", value: await run(source) };
      } catch (cause: unknown) {
        outcome = { kind: "failed", cause };
      }
      try {
        await verify();
      } catch (cause: unknown) {
        throw new MachoTargetSourceVerificationFailure(outcome, cause);
      }
      if (outcome.kind === "failed") throw outcome.cause;
      return outcome.value;
    },
  );
