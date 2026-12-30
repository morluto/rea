import { z } from "zod";

import { digestSchema } from "../digests.js";
import {
  absoluteLocalPathStringSchema,
  localPathStringSchema,
} from "../localPath.js";
import {
  parameterBudgetLimitFor,
  parameterBudgetSchema,
  type ParameterBudget,
} from "../parameterBudget.js";

export const ELECTRON_FUSE_SENTINEL = "dL7pKGdnNz796PbbjQWNKmHXBZaB9tsX";

export const ELECTRON_FUSE_BUDGETS = {
  max_file_bytes: {
    minimum: 1,
    maximum: 4 * 1024 * 1024 * 1024,
    default_value: 1024 * 1024 * 1024,
    unit: "bytes",
  },
  max_sentinels_per_slice: {
    minimum: 1,
    maximum: 4096,
    default_value: 32,
    unit: "count",
  },
  max_fuses: {
    minimum: 1,
    maximum: 262_144,
    default_value: 65_536,
    unit: "count",
  },
} as const satisfies Record<string, ParameterBudget>;

export type ElectronFuseBudget = keyof typeof ELECTRON_FUSE_BUDGETS;

export const electronFuseBudgetLimit =
  parameterBudgetLimitFor<ElectronFuseBudget>(ELECTRON_FUSE_BUDGETS);

export const ELECTRON_FUSE_SENTINEL_PREFIX_MIN_BYTES = 4;

export const ELECTRON_FUSE_STATE_BYTES = {
  disabled: 0x30,
  enabled: 0x31,
  removed: 0x72,
} as const;

export const ELECTRON_FUSE_V1_NAMES = [
  "RunAsNode",
  "EnableCookieEncryption",
  "EnableNodeOptionsEnvironmentVariable",
  "EnableNodeCliInspectArguments",
  "EnableEmbeddedAsarIntegrityValidation",
  "OnlyLoadAppFromAsar",
  "LoadBrowserProcessSpecificV8Snapshot",
  "GrantFileProtocolExtraPrivileges",
  "WasmTrapHandlers",
] as const;

const FUSE_IMPLICATIONS = [
  {
    subject: "node_cli_inspect_arguments",
    fuseIndex: 3,
    enabled: "honored",
    inactive: "not_honored",
  },
  {
    subject: "electron_run_as_node",
    fuseIndex: 0,
    enabled: "honored",
    inactive: "not_honored",
  },
  {
    subject: "embedded_asar_integrity_validation",
    fuseIndex: 4,
    enabled: "enforced",
    inactive: "not_enforced",
  },
  {
    subject: "only_load_app_from_asar",
    fuseIndex: 5,
    enabled: "restricted_to_app_asar",
    inactive: "not_restricted_to_app_asar",
  },
] as const;

const OTHER_MEANS_LIMITATION =
  "Fuse state does not prove the application enables Inspector through other means, such as app.commandLine or a remote-debugging switch in application code.";
const MISSING_SENTINEL_LIMITATION =
  "A missing sentinel means fuse state is unknown, not that every fuse is disabled.";

const byteSchema = z.int().min(0).max(255);
const fuseStateSchema = z.enum(["enabled", "disabled", "removed", "unknown"]);

export const electronFuseSchema = z.strictObject({
  index: z.int().nonnegative(),
  name: z.string().min(1).nullable(),
  state: fuseStateSchema,
  raw_byte: byteSchema,
});

const electronFuseSentinelSchema = z.strictObject({
  sentinel_offset: z.int().nonnegative(),
  wire_version: byteSchema.nullable(),
  declared_length: byteSchema.nullable(),
  fuses: z.array(electronFuseSchema),
  complete: z.boolean(),
});

const electronFuseSliceSchema = z.strictObject({
  index: z.int().nonnegative(),
  file_offset: z.int().nonnegative(),
  size: z.int().nonnegative(),
  architecture: z.string().min(1).nullable(),
  hidden: z.boolean().exactOptional(),
  sentinel_count: z.int().nonnegative(),
  sentinels: z.array(electronFuseSentinelSchema),
});

const implicationLocation = {
  relationship: z.literal("derivation"),
  slice_index: z.int().nonnegative(),
  sentinel_offset: z.int().nonnegative(),
};

export const electronFuseImplicationSchema = z.discriminatedUnion("subject", [
  z.strictObject({
    ...implicationLocation,
    subject: z.literal("node_cli_inspect_arguments"),
    fuse_index: z.literal(3),
    outcome: z.enum(["honored", "not_honored", "unknown"]),
  }),
  z.strictObject({
    ...implicationLocation,
    subject: z.literal("electron_run_as_node"),
    fuse_index: z.literal(0),
    outcome: z.enum(["honored", "not_honored", "unknown"]),
  }),
  z.strictObject({
    ...implicationLocation,
    subject: z.literal("embedded_asar_integrity_validation"),
    fuse_index: z.literal(4),
    outcome: z.enum(["enforced", "not_enforced", "unknown"]),
  }),
  z.strictObject({
    ...implicationLocation,
    subject: z.literal("only_load_app_from_asar"),
    fuse_index: z.literal(5),
    outcome: z.enum([
      "restricted_to_app_asar",
      "not_restricted_to_app_asar",
      "unknown",
    ]),
  }),
]);

export const electronFuseReportSchema = z
  .strictObject({
    artifact: z
      .strictObject({
        selected_path: localPathStringSchema,
        resolved_path: localPathStringSchema,
        sha256: digestSchema,
        bytes: z.int().nonnegative(),
        format: z.enum(["mach-o", "mach-o-universal", "pe", "elf"]),
      })
      .describe(
        "Caller-selected path, resolved regular file, and the container that was read",
      ),
    slices: z
      .array(electronFuseSliceSchema)
      .describe(
        "One entry per universal Mach-O slice, or a single entry for a thin Mach-O, PE, or ELF file. Sentinel offsets are file-absolute.",
      ),
    runtime_implications: z
      .array(electronFuseImplicationSchema)
      .describe(
        "Derivations from version-1 fuse bytes. Each entry names the fuse index it came from.",
      ),
    limitations: z.array(z.string().min(1)),
  })
  .superRefine((report, context) => {
    validateReportBounds(report, context);
  });

export const inspectElectronFusesInputSchema = z.strictObject({
  path: absoluteLocalPathStringSchema.describe(
    "Absolute filesystem path to a macOS .app bundle, Electron Framework binary, Windows PE executable, or Linux ELF executable",
  ),
  max_file_bytes: parameterBudgetSchema(
    ELECTRON_FUSE_BUDGETS.max_file_bytes,
  ).describe(
    "Maximum regular-file bytes admitted for reading (default 1 GiB, up to 4 GiB).",
  ),
  max_sentinels_per_slice: parameterBudgetSchema(
    ELECTRON_FUSE_BUDGETS.max_sentinels_per_slice,
  ).describe(
    "Maximum Electron fuse sentinels kept per slice (default 32, up to 4096).",
  ),
  max_fuses: parameterBudgetSchema(ELECTRON_FUSE_BUDGETS.max_fuses).describe(
    "Maximum decoded fuse entries kept across all slices (default 65536, up to 262144).",
  ),
});

export type ElectronFuseState = z.infer<typeof fuseStateSchema>;
export type ElectronFuseSentinel = z.infer<typeof electronFuseSentinelSchema>;
export type ElectronFuseSlice = z.infer<typeof electronFuseSliceSchema>;
export type ElectronFuseImplication = z.infer<
  typeof electronFuseImplicationSchema
>;
export type ElectronFuseReport = z.infer<typeof electronFuseReportSchema>;
export type InspectElectronFusesRequest = z.input<
  typeof inspectElectronFusesInputSchema
>;

export const electronFuseState = (byte: number): ElectronFuseState => {
  if (byte === ELECTRON_FUSE_STATE_BYTES.disabled) return "disabled";
  if (byte === ELECTRON_FUSE_STATE_BYTES.enabled) return "enabled";
  if (byte === ELECTRON_FUSE_STATE_BYTES.removed) return "removed";
  return "unknown";
};

export const electronFuseName = (
  wireVersion: number,
  index: number,
): string | null =>
  wireVersion === 1 ? (ELECTRON_FUSE_V1_NAMES[index] ?? null) : null;

export const describeElectronFuseFindings = (
  slices: readonly ElectronFuseSlice[],
  container: ElectronFuseReport["artifact"]["format"],
): {
  readonly runtime_implications: ElectronFuseImplication[];
  readonly limitations: string[];
} => {
  const runtime_implications: ElectronFuseImplication[] = [];
  const limitations = [OTHER_MEANS_LIMITATION, MISSING_SENTINEL_LIMITATION];
  for (const slice of slices) {
    if (slice.sentinel_count === 0)
      limitations.push(
        `Slice ${slice.index} at file offset ${slice.file_offset} contains no Electron fuse sentinel; fuse state for that slice is unknown, not disabled.`,
      );
    else if (slice.sentinel_count > 1)
      limitations.push(
        `Slice ${slice.index} at file offset ${slice.file_offset} contains ${slice.sentinel_count} Electron fuse sentinels; every sentinel is reported and none is selected.`,
      );
    for (const sentinel of slice.sentinels)
      describeSentinel(
        slice.index,
        sentinel,
        container,
        runtime_implications,
        limitations,
      );
  }
  return { runtime_implications, limitations };
};

const ELECTRON_29_V1_WIRE_LENGTH = 8;

const embeddedAsarIntegrityUnknownReason = (
  container: ElectronFuseReport["artifact"]["format"],
  sentinel: ElectronFuseSentinel,
): string | null => {
  if (container === "elf")
    return `Electron compiles embedded ASAR integrity validation only on macOS and Windows; the observed fuse byte at file offset ${sentinel.sentinel_offset} does not establish enforcement.`;
  if (
    container === "pe" &&
    (sentinel.declared_length ?? 0) < ELECTRON_29_V1_WIRE_LENGTH
  )
    return `Electron compiles embedded ASAR integrity validation on Windows only from Electron 30, and a version-1 wire with fewer than ${ELECTRON_29_V1_WIRE_LENGTH} fuses comes from Electron 28 or earlier; the observed fuse byte at file offset ${sentinel.sentinel_offset} does not establish enforcement.`;
  return null;
};

const describeSentinel = (
  sliceIndex: number,
  sentinel: ElectronFuseSentinel,
  container: ElectronFuseReport["artifact"]["format"],
  implications: ElectronFuseImplication[],
  limitations: string[],
): void => {
  if (!sentinel.complete)
    limitations.push(
      `Electron fuse sentinel or wire at file offset ${sentinel.sentinel_offset} is truncated; fuse bytes past the slice stay unknown.`,
    );
  if (sentinel.wire_version === null) return;
  if (sentinel.wire_version !== 1) {
    limitations.push(
      `Electron fuse wire at file offset ${sentinel.sentinel_offset} uses wire version ${sentinel.wire_version}; version 1 is the only pinned name table, so runtime implications for this wire are unknown.`,
    );
    return;
  }
  for (const spec of FUSE_IMPLICATIONS) {
    const fuse = sentinel.fuses.find((item) => item.index === spec.fuseIndex);
    if (fuse === undefined) {
      limitations.push(
        `Electron fuse wire at file offset ${sentinel.sentinel_offset} does not include fuse index ${spec.fuseIndex}; that runtime implication is unknown.`,
      );
      continue;
    }
    const unknownReason =
      spec.subject === "embedded_asar_integrity_validation"
        ? embeddedAsarIntegrityUnknownReason(container, sentinel)
        : null;
    if (unknownReason !== null) limitations.push(unknownReason);
    implications.push(
      implicationFor(spec, unknownReason === null ? fuse.state : "unknown", {
        slice_index: sliceIndex,
        sentinel_offset: sentinel.sentinel_offset,
      }),
    );
  }
};

const implicationFor = (
  spec: (typeof FUSE_IMPLICATIONS)[number],
  state: ElectronFuseState,
  location: {
    readonly slice_index: number;
    readonly sentinel_offset: number;
  },
): ElectronFuseImplication => {
  const outcome =
    state === "enabled"
      ? spec.enabled
      : state === "unknown"
        ? "unknown"
        : spec.inactive;
  return {
    relationship: "derivation",
    subject: spec.subject,
    fuse_index: spec.fuseIndex,
    outcome,
    ...location,
  } as ElectronFuseImplication;
};

const validateReportBounds = (
  report: ElectronFuseReport,
  context: z.RefinementCtx,
): void => {
  const size = report.artifact.bytes;
  for (const [sliceIndex, slice] of report.slices.entries()) {
    if (slice.index !== sliceIndex)
      context.addIssue({
        code: "custom",
        path: ["slices", sliceIndex, "index"],
        message: "Slice index does not match its position in the report.",
      });
    if (slice.sentinel_count !== slice.sentinels.length)
      context.addIssue({
        code: "custom",
        path: ["slices", sliceIndex, "sentinel_count"],
        message: "Sentinel count does not match the reported sentinels.",
      });
    if (slice.file_offset > size || slice.size > size - slice.file_offset)
      context.addIssue({
        code: "custom",
        path: ["slices", sliceIndex],
        message: "Slice range extends outside the selected artifact.",
      });
    for (const [sentinelIndex, sentinel] of slice.sentinels.entries())
      validateSentinel(
        slice,
        sentinel,
        size,
        sliceIndex,
        sentinelIndex,
        context,
      );
  }
  const sentinelOffsets = report.slices.map(
    (slice) =>
      new Set(slice.sentinels.map((sentinel) => sentinel.sentinel_offset)),
  );
  const expected = new Set(
    describeElectronFuseFindings(
      report.slices,
      report.artifact.format,
    ).runtime_implications.map(implicationKey),
  );
  for (const [index, implication] of report.runtime_implications.entries()) {
    if (!expected.has(implicationKey(implication)))
      context.addIssue({
        code: "custom",
        path: ["runtime_implications", index],
        message:
          "Runtime implication is not supported by the reported fuse bytes and applicability.",
      });
    if (
      sentinelOffsets[implication.slice_index]?.has(
        implication.sentinel_offset,
      ) !== true
    )
      context.addIssue({
        code: "custom",
        path: ["runtime_implications", index],
        message: "Runtime implication does not reference a reported sentinel.",
      });
  }
};

const implicationKey = (fact: ElectronFuseImplication): string =>
  JSON.stringify([
    fact.slice_index,
    fact.sentinel_offset,
    fact.subject,
    fact.fuse_index,
    fact.outcome,
  ]);

const validateSentinel = (
  slice: ElectronFuseSlice,
  sentinel: ElectronFuseSentinel,
  fileSize: number,
  sliceIndex: number,
  sentinelIndex: number,
  context: z.RefinementCtx,
): void => {
  const sliceEnd = slice.file_offset + slice.size;
  const sentinelEnd = sentinel.sentinel_offset + ELECTRON_FUSE_SENTINEL.length;
  const wireEnd =
    sentinelEnd +
    (sentinel.wire_version === null ? 0 : 1) +
    (sentinel.declared_length === null ? 0 : 1) +
    sentinel.fuses.length;
  const truncatedSentinel =
    sliceEnd === fileSize &&
    sliceEnd - sentinel.sentinel_offset >=
      ELECTRON_FUSE_SENTINEL_PREFIX_MIN_BYTES &&
    !sentinel.complete &&
    sentinel.wire_version === null &&
    sentinel.declared_length === null &&
    sentinel.fuses.length === 0;
  if (wireEnd > sliceEnd && !truncatedSentinel)
    context.addIssue({
      code: "custom",
      path: ["slices", sliceIndex, "sentinels", sentinelIndex],
      message: "Reported wire header or fuse bytes extend outside the slice.",
    });
  if (
    sentinel.sentinel_offset < slice.file_offset ||
    (sentinelEnd > sliceEnd && !truncatedSentinel)
  )
    context.addIssue({
      code: "custom",
      path: [
        "slices",
        sliceIndex,
        "sentinels",
        sentinelIndex,
        "sentinel_offset",
      ],
      message: "Sentinel is outside its slice.",
    });
  if (sentinel.wire_version === null && sentinel.declared_length !== null)
    context.addIssue({
      code: "custom",
      path: [
        "slices",
        sliceIndex,
        "sentinels",
        sentinelIndex,
        "declared_length",
      ],
      message: "A wire without a version byte cannot declare a fuse count.",
    });
  if (
    sentinel.complete &&
    (sentinel.declared_length === null ||
      sentinel.fuses.length !== sentinel.declared_length)
  )
    context.addIssue({
      code: "custom",
      path: ["slices", sliceIndex, "sentinels", sentinelIndex, "complete"],
      message: "A complete wire must contain every declared fuse byte.",
    });
  if (
    !sentinel.complete &&
    sentinel.declared_length !== null &&
    sentinel.fuses.length >= sentinel.declared_length
  )
    context.addIssue({
      code: "custom",
      path: ["slices", sliceIndex, "sentinels", sentinelIndex, "complete"],
      message: "An incomplete wire must omit at least one declared fuse byte.",
    });
  for (const [fuseIndex, fuse] of sentinel.fuses.entries()) {
    if (fuse.index !== fuseIndex)
      context.addIssue({
        code: "custom",
        path: [
          "slices",
          sliceIndex,
          "sentinels",
          sentinelIndex,
          "fuses",
          fuseIndex,
          "index",
        ],
        message: "Fuse index does not match its wire position.",
      });
    if (fuse.state !== electronFuseState(fuse.raw_byte))
      context.addIssue({
        code: "custom",
        path: [
          "slices",
          sliceIndex,
          "sentinels",
          sentinelIndex,
          "fuses",
          fuseIndex,
          "state",
        ],
        message: "Fuse state does not match its raw byte.",
      });
    if (
      sentinel.wire_version !== null &&
      fuse.name !== electronFuseName(sentinel.wire_version, fuse.index)
    )
      context.addIssue({
        code: "custom",
        path: [
          "slices",
          sliceIndex,
          "sentinels",
          sentinelIndex,
          "fuses",
          fuseIndex,
          "name",
        ],
        message: "Fuse name does not match the pinned version-1 table.",
      });
  }
};
