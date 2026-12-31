import { canonicalJsonSerializer } from "./canonicalDigest.js";
import { z } from "zod";

import { architectureVariantSchema } from "./architectureVariant.js";
import type {
  BinaryTarget,
  UniversalMachOSliceIdentity,
} from "./binaryTargetTypes.js";
import { digestSchema } from "./digests.js";
import {
  DIRECTORY_TREE_DIGEST_ALGORITHM,
  DIRECTORY_TREE_DIGEST_VERSION,
} from "./directoryTreeDigest.js";
import { ARM_M_PROFILE_TABLE_ALIGNMENT_BYTES } from "./firmware/firmwareArmExceptions.js";
import {
  rawBinaryEntryPointSchema,
  rawLoadIdentity,
  rawLoadIdentitySchema,
} from "./rawBinary.js";
import { sha256Hex } from "../kernel/sha256Hex.js";

const flashOffsetSchema = z.number().int().min(0).max(0xffff_ffff).nullable();
const fatCpuSchema = z.number().int().min(0).max(0xffff_ffff).nullable();

export const intelHexProgramDeclaration = {
  format: z.literal("intel-hex-program"),
  architecture: z.literal("arm"),
};

const addressedProgramSelectionSchema = z.strictObject({
  kind: z.literal("addressed-program"),
  version: z.literal(1),
  architecture_variant: architectureVariantSchema,
  vector_table_address: z
    .string()
    .regex(/^0x(?:0|[1-9a-f][0-9a-f]{0,7})$/u, {
      message: "Expected a canonical lowercase 32-bit hexadecimal address",
    })
    .refine(
      (address) => Number(address) % ARM_M_PROFILE_TABLE_ALIGNMENT_BYTES === 0,
      `Vector table address must be aligned to ${String(ARM_M_PROFILE_TABLE_ALIGNMENT_BYTES)} bytes`,
    ),
});

export const fileTargetSelectionSchema = z.discriminatedUnion("kind", [
  z.strictObject({
    kind: z.literal("entry-point"),
    entry_point: rawBinaryEntryPointSchema,
    raw_load: rawLoadIdentitySchema.exactOptional(),
  }),
  z.strictObject({
    kind: z.literal("esp-flash"),
    flash_offset: flashOffsetSchema,
    partition_table_offset: flashOffsetSchema,
  }),
  z.strictObject({
    kind: z.literal("universal-slice"),
    offset: z.number().int().min(0).max(Number.MAX_SAFE_INTEGER),
    size: z.number().int().min(1).max(Number.MAX_SAFE_INTEGER),
    cpu_type: fatCpuSchema,
    cpu_subtype: fatCpuSchema,
  }),
  addressedProgramSelectionSchema,
]);

export type FileTargetSelection = z.infer<typeof fileTargetSelectionSchema>;

export const fileTargetIdentitySchema = z.strictObject({
  kind: z.literal("file"),
  sha256: digestSchema,
  format: z.string().min(1),
  architecture: z.string().min(1).nullable(),
  selection: fileTargetSelectionSchema.nullable(),
});

export interface FileTargetIdentity {
  readonly kind: "file";
  readonly sha256: string;
  readonly format: string;
  readonly architecture: string | null;
  readonly selection: FileTargetSelection | null;
}

const selectionKindByFormat = new Map<string, FileTargetSelection["kind"]>([
  ["raw-binary", "entry-point"],
  ["gamecube-dol", "entry-point"],
  ["esp-flash-image", "esp-flash"],
  ["mach-o-universal", "universal-slice"],
  [intelHexProgramDeclaration.format.value, "addressed-program"],
]);

export const fileTargetSelectionIssue = (
  { format, selection }: Pick<FileTargetIdentity, "format" | "selection">,
  role: "observation" | "open-target",
): string | undefined => {
  const expected = selectionKindByFormat.get(format);
  if (selection !== null && selection.kind !== expected)
    return `A ${selection.kind} selection does not apply to format ${format}`;
  if (
    selection === null &&
    expected !== undefined &&
    (role === "open-target" || expected === "addressed-program")
  )
    return `Format ${format} requires a ${expected} selection`;
  return undefined;
};

export const directoryTargetIdentitySchema = z.strictObject({
  kind: z.literal("directory"),
  algorithm: z.literal(DIRECTORY_TREE_DIGEST_ALGORITHM),
  version: z.literal(DIRECTORY_TREE_DIGEST_VERSION),
  sha256: digestSchema,
});

export interface DirectoryTargetIdentity {
  readonly kind: "directory";
  readonly algorithm: typeof DIRECTORY_TREE_DIGEST_ALGORITHM;
  readonly version: typeof DIRECTORY_TREE_DIGEST_VERSION;
  readonly sha256: string;
}

export const unknownTargetReasonSchema = z.enum([
  "derived-from-linked-evidence",
  "not-observed",
  "unsupported-subject",
  "withheld-by-caller",
]);

export const unknownTargetIdentitySchema = z.strictObject({
  kind: z.literal("unknown"),
  reason: unknownTargetReasonSchema,
});

export interface UnknownTargetIdentity {
  readonly kind: "unknown";
  readonly reason: z.infer<typeof unknownTargetReasonSchema>;
}

export const unknownTarget = (
  reason: UnknownTargetIdentity["reason"],
): UnknownTargetIdentity => ({ kind: "unknown", reason });

const urlOrigin = (parsed: URL): string | null =>
  parsed.origin === "null" ? null : parsed.origin;

export const urlTargetIdentitySchema = z
  .strictObject({
    kind: z.literal("url"),
    url: z.string().min(1),
    origin: z.string().min(1).nullable(),
  })
  .superRefine((identity, context) => {
    const parsed = URL.parse(identity.url);
    if (parsed === null) {
      context.addIssue({
        code: "custom",
        path: ["url"],
        message: "A URL target identity must be a parseable URL",
      });
      return;
    }
    if (parsed.username !== "" || parsed.password !== "")
      context.addIssue({
        code: "custom",
        path: ["url"],
        message: "A URL target identity must not carry userinfo",
      });
    if (urlOrigin(parsed) !== identity.origin)
      context.addIssue({
        code: "custom",
        path: ["origin"],
        message: "A URL target identity's origin must be its URL's origin",
      });
  });

export interface UrlTargetIdentity {
  readonly kind: "url";
  readonly url: string;
  readonly origin: string | null;
}

export const processTargetIdentitySchema = z.strictObject({
  kind: z.literal("process"),
  pid: z.int().positive(),
  start_time: z.string().min(1),
  executable_sha256: digestSchema.nullable(),
});

export interface ProcessTargetIdentity {
  readonly kind: "process";
  readonly pid: number;
  readonly start_time: string;
  readonly executable_sha256: string | null;
}

export const debuggerSessionKindSchema = z.enum(["rizin", "gdb"]);

export const sessionTargetIdentitySchema = z.strictObject({
  kind: z.literal("session"),
  session_kind: debuggerSessionKindSchema,
  id: z.string().min(1),
  target: z.discriminatedUnion("kind", [
    fileTargetIdentitySchema,
    unknownTargetIdentitySchema,
  ]),
});

export interface SessionTargetIdentity {
  readonly kind: "session";
  readonly session_kind: z.infer<typeof debuggerSessionKindSchema>;
  readonly id: string;
  readonly target: FileTargetIdentity | UnknownTargetIdentity;
}

export type TargetIdentity =
  | FileTargetIdentity
  | DirectoryTargetIdentity
  | UrlTargetIdentity
  | ProcessTargetIdentity
  | SessionTargetIdentity
  | UnknownTargetIdentity;

export type NonFileTargetIdentity = Exclude<
  TargetIdentity,
  FileTargetIdentity | DirectoryTargetIdentity
>;

export const nonFileTargetIdentitySchema = z.discriminatedUnion("kind", [
  unknownTargetIdentitySchema,
  urlTargetIdentitySchema,
  processTargetIdentitySchema,
]);

const universalSliceSelection = (
  slice: { readonly offset: number; readonly size: number },
  declarations: readonly UniversalMachOSliceIdentity[] | undefined,
): FileTargetSelection => {
  const declared = declarations?.find(
    (candidate) =>
      candidate.offset === slice.offset && candidate.size === slice.size,
  );
  return {
    kind: "universal-slice",
    offset: slice.offset,
    size: slice.size,
    cpu_type: declared?.cpuType ?? null,
    cpu_subtype: declared?.cpuSubtype ?? null,
  };
};

const rawBinarySelection = (
  load: Parameters<typeof rawLoadIdentity>[0],
): FileTargetSelection => {
  const identity = rawLoadIdentity(load);
  return {
    kind: "entry-point",
    entry_point: load.entryPoint,
    ...(identity === undefined ? {} : { raw_load: identity }),
  };
};

export const binaryTargetSelection = (
  target: BinaryTarget,
): FileTargetSelection | null => {
  switch (target.format) {
    case "raw-binary":
      return rawBinarySelection(target.rawLoad);
    case "gamecube-dol":
      return { kind: "entry-point", entry_point: target.entryPoint };
    case "esp-flash-image":
      return {
        kind: "esp-flash",
        flash_offset: target.espFlash.flashOffset,
        partition_table_offset: target.espFlash.partitionTableOffset,
      };
    case "mach-o-universal":
      return universalSliceSelection(
        target.universalSlice,
        target.universalSlices,
      );
    case "intel-hex-program": {
      const { variant, vectorAddress } = target.intelHex.selection;
      return {
        kind: "addressed-program",
        version: 1,
        architecture_variant: variant,
        vector_table_address: `0x${vectorAddress.toString(16)}`,
      };
    }
    default:
      return null;
  }
};

export const binaryTargetIdentity = (
  target: BinaryTarget,
): FileTargetIdentity => ({
  kind: "file",
  sha256: target.sha256,
  format: target.format,
  architecture: target.architecture ?? null,
  selection: binaryTargetSelection(target),
});

const serializeIdentity = canonicalJsonSerializer(
  "RFC 8785 canonicalization rejected a target identity",
);

/** The only comparison of two target identities: an RFC 8785 canonical digest. */
export const targetIdentityKey = (identity: TargetIdentity): string =>
  `target_${sha256Hex(serializeIdentity(identity))}`;

export const sameTargetIdentity = (
  left: TargetIdentity,
  right: TargetIdentity,
): boolean => targetIdentityKey(left) === targetIdentityKey(right);

const coordinateKey = (identity: TargetIdentity): string => {
  const load =
    identity.kind === "file" && identity.selection?.kind === "entry-point"
      ? identity.selection.raw_load
      : undefined;
  if (identity.kind !== "file" || load === undefined)
    return targetIdentityKey(identity);
  const encoded = serializeIdentity({
    kind: "raw-load-coordinates",
    sha256: identity.sha256,
    format: identity.format,
    architecture: identity.architecture,
    version: load.version,
    base_address: load.base_address,
    architecture_variant: load.architecture_variant ?? null,
  });
  return `coordinates_${sha256Hex(encoded)}`;
};

export const sameTargetCoordinates = (
  left: TargetIdentity,
  right: TargetIdentity,
): boolean => coordinateKey(left) === coordinateKey(right);
