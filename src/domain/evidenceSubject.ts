import { z } from "zod";

import {
  BINARY_ARCHITECTURES,
  RAW_ONLY_ARCHITECTURES,
} from "./binaryTargetTypes.js";

import {
  BINARY_TARGET_FORMAT_KINDS,
  BINARY_TARGET_FORMATS,
  targetFormatsOfKind,
} from "./targetFormats.js";
import { intelHexProgramDeclaration } from "./targetIdentity.js";

const nonArtifactTargetFormats = BINARY_TARGET_FORMATS.filter(
  (format) =>
    format !== "mach-o-universal" &&
    BINARY_TARGET_FORMAT_KINDS[format] !== "artifact",
);
const trailingArchiveIndex = nonArtifactTargetFormats.indexOf("intel-hex");

export const evidenceSubjectFormatSchema = z.enum([
  "hopper",
  ...nonArtifactTargetFormats.slice(0, trailingArchiveIndex),
  ...targetFormatsOfKind("artifact"),
  "directory",
  "file",
  "unknown",
  "mach-o-universal",
  "javascript-bundle",
  "entitlements",
  "pyinstaller",
  "node-sea",
  "dotnet-bundle",
  "dotnet-assembly",
  "bun-standalone",
  "deno-standalone",
  ...nonArtifactTargetFormats.slice(trailingArchiveIndex),
]);

const detectedEvidenceSubjectDeclaration = {
  format: evidenceSubjectFormatSchema.exclude([
    "raw-binary",
    "gamecube-dol",
    intelHexProgramDeclaration.format.value,
  ]),
  architecture: z
    .enum(BINARY_ARCHITECTURES)
    .exclude([...RAW_ONLY_ARCHITECTURES])
    .nullable(),
};

const rawEvidenceSubjectDeclaration = {
  format: z.literal("raw-binary"),
  architecture: z.enum(BINARY_ARCHITECTURES).nullable(),
};

const gamecubeEvidenceSubjectDeclaration = {
  format: z.literal("gamecube-dol"),
  architecture: z.literal("powerpc"),
};

export const withEvidenceSubjectDeclaration = <
  Shape extends z.ZodRawShape,
  Config extends z.core.$ZodObjectConfig,
>(
  base: z.ZodObject<Shape, Config>,
) =>
  z.discriminatedUnion("format", [
    base.extend(detectedEvidenceSubjectDeclaration),
    base.extend(rawEvidenceSubjectDeclaration),
    base.extend(gamecubeEvidenceSubjectDeclaration),
    base.extend(intelHexProgramDeclaration),
  ]);
