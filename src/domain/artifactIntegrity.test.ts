import { describe, expect, it } from "vitest";

import { artifactContradictionId } from "./artifactIdentity.js";
import {
  artifactContainerIntegrityDetails,
  artifactIntegrityPairOf,
  artifactNuitkaCrc32PairSchema,
  projectArtifactIntegrityDetails,
} from "./artifactIntegrity.js";

describe("nuitka-crc32 integrity pair", () => {
  const pair = {
    algorithm: "nuitka-crc32" as const,
    declared_crc32: "deadbeef",
    observed_crc32: "12345678",
  };

  it("accepts the nuitka pair with 8-digit lowercase hex only", () => {
    expect(artifactNuitkaCrc32PairSchema.parse(pair)).toEqual(pair);
    expect(
      artifactNuitkaCrc32PairSchema.safeParse({
        ...pair,
        algorithm: "dfu-crc32",
      }).success,
    ).toBe(false);
    expect(
      artifactNuitkaCrc32PairSchema.safeParse({
        ...pair,
        declared_crc32: "deadbeef0",
      }).success,
    ).toBe(false);
    expect(
      artifactNuitkaCrc32PairSchema.safeParse({
        ...pair,
        declared_crc32: "DEADBEEF",
      }).success,
    ).toBe(false);
  });

  it("round-trips through pairOf without being treated as dfu-crc32", () => {
    expect(artifactIntegrityPairOf(pair)).toEqual(pair);
    expect(
      artifactIntegrityPairOf({
        algorithm: "dfu-crc32",
        declared_crc32: "deadbeef",
        observed_crc32: "12345678",
      }),
    ).toEqual({
      algorithm: "dfu-crc32",
      declared_crc32: "deadbeef",
      observed_crc32: "12345678",
    });
  });

  it("projects nuitka crc details with their own algorithm literal", () => {
    expect(
      projectArtifactIntegrityDetails(
        artifactContainerIntegrityDetails("m.so", pair),
      ),
    ).toEqual({
      logical_path: "m.so",
      algorithm: "nuitka-crc32",
      declared_crc32: "deadbeef",
      calculated_crc32: "12345678",
      unpacked: false,
    });
  });

  it("keeps the dfu-crc32 projection unchanged", () => {
    expect(
      projectArtifactIntegrityDetails(
        artifactContainerIntegrityDetails("firmware.bin", {
          algorithm: "dfu-crc32",
          declared_crc32: "deadbeef",
          observed_crc32: "12345678",
        }),
      ),
    ).toEqual({
      logical_path: "firmware.bin",
      algorithm: "dfu-crc32",
      declared_crc32: "deadbeef",
      calculated_crc32: "12345678",
      unpacked: false,
    });
  });

  it("derives a stable contradiction id from the nuitka pair", () => {
    const input = {
      rootArtifactId: "art_a",
      logicalPath: "m.so",
      integrity: pair,
    };
    expect(artifactContradictionId(input)).toBe(artifactContradictionId(input));
    expect(artifactContradictionId(input)).not.toBe(
      artifactContradictionId({
        ...input,
        integrity: {
          algorithm: "dfu-crc32",
          declared_crc32: "deadbeef",
          observed_crc32: "12345678",
        },
      }),
    );
  });
});
