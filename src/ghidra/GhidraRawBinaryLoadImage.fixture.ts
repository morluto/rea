import { sha256 as hash } from "../../tests/support/sha256.js";

import type { NativeLoadImageObservation } from "../domain/native/nativeLoadImage.js";
import type { ArchitectureVariant } from "../domain/architectureVariant.js";
import type {
  FamilyRawBinaryTarget,
  RawBinaryLoad,
  RawBinaryTarget,
} from "../domain/binaryTargetTypes.js";
import { rawLoadAtEntry } from "../domain/rawBinary.fixture.js";
import { ghidraRawBinaryLanguage } from "./GhidraRawBinaryLanguage.js";

export const armBxLrImage = (): Buffer => Buffer.from("1eff2fe1", "hex");

export type FixtureRawBinaryArchitecture = "arm" | "arm64" | "x86" | "x86_64";

const DEFAULT_ENTRY_POINTS: Record<FixtureRawBinaryArchitecture, string> = {
  arm: "0x8000000",
  arm64: "0x40080000",
  x86: "0x100000",
  x86_64: "0x100000000",
};

export const fixtureRawBinaryLoadImage = (
  bytes: Buffer = armBxLrImage(),
  rawLoad: RawBinaryLoad = rawLoadAtEntry("0x8000000"),
): {
  snapshot: { sha256: string; bytes: number };
  target: RawBinaryTarget;
  observation: NativeLoadImageObservation;
} => buildRawBinaryLoadImageFixture("arm", bytes, rawLoad);

export const fixtureRawBinaryLoadImageForArch = (
  architecture: FixtureRawBinaryArchitecture,
  entryPoint = DEFAULT_ENTRY_POINTS[architecture],
  bytes: Buffer = armBxLrImage(),
): {
  snapshot: { sha256: string; bytes: number };
  target: RawBinaryTarget;
  observation: NativeLoadImageObservation;
} =>
  buildRawBinaryLoadImageFixture(
    architecture,
    bytes,
    rawLoadAtEntry(entryPoint),
  );

const buildRawBinaryLoadImageFixture = (
  architecture: FixtureRawBinaryArchitecture,
  bytes: Buffer,
  rawLoad: RawBinaryLoad,
): {
  snapshot: { sha256: string; bytes: number };
  target: RawBinaryTarget;
  observation: NativeLoadImageObservation;
} => {
  const digest = hash(bytes);
  const last = BigInt(rawLoad.baseAddress) + BigInt(bytes.length) - 1n;
  const fileName =
    architecture === "arm" ? "ecu.bin" : `firmware-${architecture}.bin`;
  const identity = {
    path: `/tmp/${fileName}`,
    sha256: digest,
    kind: "executable",
    format: "raw-binary",
  } as const;
  const target: RawBinaryTarget =
    rawLoad.providerLanguage === undefined
      ? {
          ...identity,
          architecture,
          availableArchitectures: [architecture],
          rawLoad,
        }
      : { ...identity, availableArchitectures: [], rawLoad };
  const language = ghidraRawBinaryLanguage(target);
  const space = language.defaultAddressSpace ?? "ram";
  return {
    snapshot: { sha256: digest, bytes: bytes.length },
    target,
    observation: {
      executable_format: "Raw Binary",
      language_id: language.languageId,
      compiler_spec_id: language.compilerSpecId,
      image_base: "0x0",
      default_address_space: space,
      source_files: [
        {
          name: fileName,
          size: bytes.length,
          original_sha256: digest,
          modified_sha256: digest,
        },
      ],
      mappings: [
        {
          block: "ram",
          start: rawLoad.baseAddress,
          end: `0x${last.toString(16)}`,
          address_space: space,
          initialized: true,
          loaded: true,
          overlay: false,
          readable: true,
          writable: false,
          executable: true,
          length: bytes.length,
          source_file_index: 0,
          file_offset: 0,
          sha256: digest,
        },
      ],
      relocations: [],
      entry_points: [rawLoad.entryPoint],
      entry_context: [],
    },
  };
};

export const m6809Image = (): Buffer => Buffer.from("121220fe", "hex");

export const familyRawTarget = (
  architecture: FamilyRawBinaryTarget["architecture"],
  architectureVariant?: ArchitectureVariant,
): RawBinaryTarget => ({
  path: "/tmp/image.bin",
  sha256: "a".repeat(64),
  kind: "executable",
  format: "raw-binary",
  architecture,
  availableArchitectures: [architecture],
  rawLoad: {
    ...rawLoadAtEntry("0x0"),
    ...(architectureVariant === undefined ? {} : { architectureVariant }),
  },
});
