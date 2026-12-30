import {
  readAdmittedRange,
  type StableArtifactHandle,
} from "../resources/index.js";
import { inflateGzipMembers } from "../domain/compression/gzipMember.js";
import type {
  ErlangBeam,
  InspectErlangBeamInput,
} from "../domain/erlang/beam.js";
import {
  decodeLimit,
  malformedInput,
  truncatedInput,
} from "../domain/parseFailure.js";
import { sha256Hex } from "../kernel/sha256Hex.js";

const GZIP_MAGIC = Buffer.from([0x1f, 0x8b]);

interface BeamForm {
  readonly handle: StableArtifactHandle;
  readonly decompressed: ErlangBeam["decompressed"];
  readonly limitations: readonly string[];
}

export const openBeamForm = async (
  stored: StableArtifactHandle,
  input: InspectErlangBeamInput,
): Promise<BeamForm> => {
  if (!stored.prefix.subarray(0, GZIP_MAGIC.length).equals(GZIP_MAGIC))
    return { handle: stored, decompressed: undefined, limitations: [] };
  const inflated = inflateGzipMembers(
    await readAdmittedRange("BEAM", stored, 0, stored.size),
    input.max_file_bytes,
  );
  if (!inflated.ok)
    switch (inflated.error) {
      case "too_large":
        throw decodeLimit(
          "beam",
          `The gzip data of this BEAM file expands past max_file_bytes (${String(input.max_file_bytes)}).`,
          { name: "max_file_bytes", maximum: input.max_file_bytes },
        );
      case "truncated":
        throw truncatedInput(
          "beam",
          "The gzip data of this BEAM file ends early.",
        );
      case "unreadable":
        throw malformedInput(
          "beam",
          "The gzip data of this BEAM file cannot be decompressed.",
        );
    }
  const { output, end } = inflated.value;
  const sha256 = sha256Hex(output);
  const unread = stored.size - end;
  return {
    handle: {
      sha256,
      size: output.length,
      prefix: output.subarray(0, stored.prefix.length),
      readRange: async (offset, length) =>
        output.subarray(offset, offset + length),
    },
    decompressed: { compression: "gzip", sha256, bytes: output.length },
    limitations:
      unread === 0
        ? []
        : [
            `The gzip data ends at file offset ${String(end)}; ${String(unread)} trailing ${unread === 1 ? "byte was" : "bytes were"} not examined.`,
          ],
  };
};
