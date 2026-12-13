import type { JsonValue } from "../domain/jsonValue.js";
import type {
  NativeLoadImageCheck,
  NativeLoadImageObservation,
} from "../domain/native/nativeLoadImage.js";

/** Record one attestation's checks, preserving compared values and source locations. */
export const createLoadImageChecks = () => {
  const checks: NativeLoadImageCheck[] = [];
  const check = (
    name: string,
    expected: JsonValue,
    observed: JsonValue,
    fileOffset: number | null = null,
    location: string | null = null,
  ): void => {
    checks.push({
      name,
      matched: JSON.stringify(expected) === JSON.stringify(observed),
      expected,
      observed,
      file_offset: fileOffset,
      address: location,
    });
  };
  const checkSource = (
    sources: NativeLoadImageObservation["source_files"],
    fileBytes: number,
    originalSha256: string,
    modifiedSha256 = originalSha256,
  ): void => {
    check("source_file_count", 1, sources.length);
    const { size, original_sha256, modified_sha256 } = sources[0] ?? {};
    check("source_file_size", fileBytes, size ?? null);
    check("original_file_sha256", originalSha256, original_sha256 ?? null);
    check("modified_file_sha256", modifiedSha256, modified_sha256 ?? null);
  };
  return { checks, check, checkSource };
};
