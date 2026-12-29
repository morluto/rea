import { open } from "node:fs/promises";
import { join } from "node:path";
import { isDeepStrictEqual } from "node:util";

import { HEX_RECORD_MAX_FILE_BYTES } from "../domain/firmware/hexRecords.js";
import type {
  IntelHexProgram,
  IntelHexSelection,
} from "../domain/firmware/intelHexProgram.js";
import {
  createIntelHexProgramReader,
  type IntelHexReadFailure,
} from "../domain/firmware/intelHexProgramReader.js";
import { invariantViolation } from "../domain/internalInvariant.js";
import { err, ok, type Result } from "../domain/result.js";
import { systemCodeFromError } from "../kernel/reportedSystemCode.js";
import { PrivateRuntimeRoot } from "../process/PrivateRuntimeRoot.js";
import { GhidraAdmissionError } from "./GhidraAdmissionError.js";
import {
  assertArtifactReadActive,
  streamStableArtifact,
  withArtifactFileHandle,
  type ArtifactResourceScope,
} from "../resources/index.js";
import { ghidraSourceReadFailure } from "./GhidraTargetSnapshot.js";

const STAGE_WRITE_CHUNK_BYTES = 256 * 1024;

interface IntelHexCommitment {
  readonly sourceSha256: string;
  readonly program: IntelHexProgram;
  readonly packedSha256: string;
}

type SnapshotRequest = {
  readonly sourcePath: string;
  readonly selection: IntelHexSelection;
  readonly maximumPackedBytes: number;
  readonly resources: ArtifactResourceScope;
  readonly signal?: AbortSignal | undefined;
} & (
  | { readonly kind: "preflight"; readonly expectedSourceSha256: string }
  | {
      readonly kind: "stage";
      readonly expected: IntelHexCommitment;
      readonly runtimeRoot: PrivateRuntimeRoot;
    }
);

type SnapshotOutcome =
  | { readonly kind: "preflight"; readonly commitment: IntelHexCommitment }
  | {
      readonly kind: "staged";
      readonly packedOffsets: readonly number[];
      readonly commitment: IntelHexCommitment;
      readonly path: string;
    };

type SnapshotRefusal =
  | IntelHexReadFailure
  | { readonly kind: "plan-changed" }
  | { readonly kind: "stage-exists"; readonly path: string }
  | {
      readonly kind: "source-changed" | "packed-commitment-changed";
      readonly expectedSha256: string;
      readonly observedSha256: string;
    }
  | {
      readonly kind: "packed-size-limit";
      readonly maximumBytes: number;
      readonly requiredBytes: number;
    }
  | {
      readonly kind: "stage-mismatch";
      readonly expectedBytes: number;
      readonly observedBytes: number;
      readonly expectedSha256: string;
      readonly observedSha256: string;
    };

export const intelHexSnapshotFailure = (
  refusal: SnapshotRefusal,
): GhidraAdmissionError => {
  const { kind, ...facts } = refusal;
  return new GhidraAdmissionError("intel_hex_snapshot", {
    refusal: kind,
    ...("cause" in facts ? { cause: JSON.stringify(facts.cause) } : facts),
  });
};

export const prepareGhidraIntelHexSnapshot = (
  request: SnapshotRequest,
): Promise<Result<SnapshotOutcome, SnapshotRefusal>> =>
  request.resources.run<Result<SnapshotOutcome, SnapshotRefusal>>(async () => {
    const { sourcePath, resources, signal, maximumPackedBytes } = request;
    const { variant, vectorAddress } = request.selection;
    const expectedSourceSha256 =
      request.kind === "preflight"
        ? request.expectedSourceSha256
        : request.expected.sourceSha256;
    if (
      request.kind === "stage" &&
      !(request.runtimeRoot instanceof PrivateRuntimeRoot)
    )
      throw new TypeError("Intel HEX staging requires a private runtime root");
    if (!/^[a-f0-9]{64}$/u.test(expectedSourceSha256))
      throw new TypeError("Intel HEX source SHA-256 commitment is invalid");
    if (!Number.isSafeInteger(maximumPackedBytes) || maximumPackedBytes < 0)
      throw new TypeError(
        "Intel HEX packed byte limit must be a nonnegative safe integer",
      );

    let decoder: ReturnType<typeof createIntelHexProgramReader> | undefined;
    const source = await streamStableArtifact(
      sourcePath,
      HEX_RECORD_MAX_FILE_BYTES,
      {
        signal,
        resourceScope: resources,
        retainBytes(size) {
          decoder = createIntelHexProgramReader(size, {
            variant,
            vectorAddress,
          });
          return 0;
        },
        onChunk(chunk) {
          decoder?.write(chunk);
        },
      },
    ).catch((cause: unknown) => {
      throw ghidraSourceReadFailure(cause, sourcePath);
    });
    assertArtifactReadActive(signal);
    if (source.sha256 !== expectedSourceSha256)
      return err({
        kind: "source-changed",
        expectedSha256: expectedSourceSha256,
        observedSha256: source.sha256,
      });
    if (decoder === undefined)
      throw invariantViolation(
        "A stable Intel HEX read must initialize its decoder",
      );
    const decoded = decoder.finish();
    if (!decoded.ok) return decoded;
    const { program, packedSha256, regions } = decoded.value;
    if (
      request.kind === "stage" &&
      !isDeepStrictEqual(program, request.expected.program)
    )
      return err({ kind: "plan-changed" });
    if (program.decodedBytes > maximumPackedBytes)
      return err({
        kind: "packed-size-limit",
        maximumBytes: maximumPackedBytes,
        requiredBytes: program.decodedBytes,
      });

    const commitment = { sourceSha256: source.sha256, program, packedSha256 };
    if (request.kind === "preflight")
      return ok({ kind: "preflight", commitment });
    if (packedSha256 !== request.expected.packedSha256)
      return err({
        kind: "packed-commitment-changed",
        expectedSha256: request.expected.packedSha256,
        observedSha256: packedSha256,
      });

    const packedOffsets: number[] = [];
    const path = join(request.runtimeRoot.path, "packed.bin");
    assertArtifactReadActive(signal);
    const file = await open(path, "wx", 0o600).catch((cause: unknown) => {
      if (systemCodeFromError(cause) === "EEXIST") return null;
      throw cause;
    });
    if (file === null) return err({ kind: "stage-exists", path });
    await withArtifactFileHandle(
      path,
      file,
      resources,
      signal,
      async (handle) => {
        let position = 0;
        for (const { bytes } of regions) {
          packedOffsets.push(position);
          position += bytes.length;
          for (
            let offset = 0;
            offset < bytes.length;
            offset += STAGE_WRITE_CHUNK_BYTES
          ) {
            assertArtifactReadActive(signal);
            await handle.writeFile(
              bytes.subarray(offset, offset + STAGE_WRITE_CHUNK_BYTES),
            );
          }
        }
      },
    );

    const observed = await streamStableArtifact(path, program.decodedBytes, {
      signal,
      resourceScope: resources,
      retainBytes: () => 0,
      onChunk: () => undefined,
    });
    assertArtifactReadActive(signal);
    if (
      observed.size !== program.decodedBytes ||
      observed.sha256 !== packedSha256
    )
      return err({
        kind: "stage-mismatch",
        expectedBytes: program.decodedBytes,
        observedBytes: observed.size,
        expectedSha256: packedSha256,
        observedSha256: observed.sha256,
      });
    return ok({
      kind: "staged",
      packedOffsets,
      path,
      commitment,
    });
  });
