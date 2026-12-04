import { z } from "zod";

import type {
  BinaryArchitecture,
  FamilyRawBinaryLoad,
  HeaderArchitecture,
  ProviderLanguageRawBinaryLoad,
  RawBinaryLoad,
  RawOnlyArchitecture,
} from "./binaryTargetTypes.js";
import type { TargetFormatHint } from "./targetFormats.js";
import type { JsonValue } from "./jsonValue.js";
import {
  ARCHITECTURE_VARIANT_NAMES,
  RAW_ENTRY_BASES,
  RAW_ENTRY_ISA_MODES,
  RAW_ENTRY_ROLES,
  architectureVariantRow,
  architectureVariantSchema,
  type ArchitectureVariant,
} from "./architectureVariant.js";
import {
  providerLanguageIdentity,
  providerLanguageIdentitySchema,
  type ProviderLanguageIdentity,
  type ProviderLanguageSelection,
} from "./providerLanguage.js";
import { BinaryReader } from "./binaryContainer.js";
import { err, ok, type Result } from "./result.js";

/** Caller-visible CPU families admitted for headerless raw binaries. */
export const BINARY_ARCHITECTURES = [
  "x86",
  "x86_64",
  "arm",
  "arm64",
  "6502",
  "m68k",
  "8051",
] as const satisfies readonly BinaryArchitecture[];

/** The admitted families as one refusal phrase, derived so it cannot drift. */
const RAW_BINARY_ARCHITECTURE_LIST = new Intl.ListFormat("en", {
  type: "disjunction",
}).format(BINARY_ARCHITECTURES);

/** Provider-neutral CPU family for a caller-supplied raw-binary load. */
export const binaryArchitectureSchema = z.enum(BINARY_ARCHITECTURES);

/** Caller-supplied hexadecimal address of at most 64 bits, such as 0x08000000. */
export const RAW_BINARY_ENTRY_POINT = /^0x[0-9A-Fa-f]{1,16}$/u;

/** Hexadecimal load and entry address; file offset 0 is mapped here. */
export const rawBinaryEntryPointSchema = z
  .string()
  .regex(RAW_BINARY_ENTRY_POINT, {
    message: "entry_point must be a hexadecimal address of the form 0x…",
  });

/** Hexadecimal address of raw file offset 0 when it differs from the entry. */
export const rawBinaryBaseAddressSchema = z
  .string()
  .regex(RAW_BINARY_ENTRY_POINT, {
    message: "base_address must be a hexadecimal address of the form 0x…",
  });

/** Hexadecimal address of an M-profile vector table inside the mapped image. */
export const rawBinaryVectorTableAddressSchema = z
  .string()
  .regex(RAW_BINARY_ENTRY_POINT, {
    message:
      "vector_table_address must be a hexadecimal address of the form 0x…",
  });

/** Canonicalized caller-supplied raw-binary entry with the original spelling. */
export interface CanonicalRawBinaryEntry {
  readonly source: string;
  readonly canonical: string;
  readonly value: bigint;
}

/** Parse a caller-supplied hex entry while preserving the source spelling. */
export const parseRawBinaryEntryPoint = (
  value: string,
): Result<CanonicalRawBinaryEntry, string> => {
  if (!RAW_BINARY_ENTRY_POINT.test(value))
    return err("entry_point must be a hexadecimal address of the form 0x…");
  const parsed = BigInt(value);
  return ok({
    source: value,
    canonical: `0x${parsed.toString(16)}`,
    value: parsed,
  });
};

/** Reject empty or non-integral file extents for a headerless image. */
const validateRawBinaryLength = (length: number): Result<null, string> =>
  Number.isSafeInteger(length) && length >= 1
    ? ok(null)
    : err("raw-binary requires at least one file byte");

/**
 * Caller-selected interpretation that target headers do not establish. The
 * CLI and MCP boundaries build it once; it reaches target admission unchanged.
 */
export interface NativeLoadSelection {
  readonly format?: TargetFormatHint;
  readonly architecture?: BinaryArchitecture;
  readonly entryPoint?: string;
  readonly baseAddress?: string;
  readonly architectureVariant?: ArchitectureVariant;
  readonly vectorTableAddress?: string;
  readonly providerLanguage?: ProviderLanguageSelection;
}

/**
 * Admitted headerless load identity used by target resolution and profiles.
 * A load decoded by a provider language names no family, and carries the
 * extent its provider checks against the language's width.
 */
export type RawBinaryAdmission =
  | {
      readonly architecture: HeaderArchitecture | RawOnlyArchitecture;
      readonly load: FamilyRawBinaryLoad;
    }
  | {
      readonly architecture: null;
      readonly load: ProviderLanguageRawBinaryLoad;
    };

/** Why a headerless load was refused, with its owning classification. */
export interface RawBinaryAdmissionRejection {
  readonly reason: string;
  /**
   * `load_selection_rejected` names a caller-input selection problem;
   * `file_format_rejected` names a refusal caused by the target file itself.
   */
  readonly constraint: "load_selection_rejected" | "file_format_rejected";
  /** The input to correct, when one input is to blame. */
  readonly field?: LoadSelectionIssue["field"];
  /** Facts a caller can act on, such as the even address of an odd Thumb entry. */
  readonly diagnostics?: Readonly<Record<string, JsonValue>>;
}

/** Admission that must read the first two vector-table words to finish. */
export interface RawBinaryVectorTableRead {
  /** File offset of vector-table word 0. */
  readonly fileOffset: number;
  /** Bytes to read at `fileOffset`: word 0, the initial stack pointer, and word 1, Reset. */
  readonly byteLength: number;
  /** Finish admission from the bytes read at `fileOffset`. */
  readonly admit: (
    words: Uint8Array,
  ) => Result<RawBinaryAdmission, RawBinaryAdmissionRejection>;
}

/**
 * Whether a load is expressible with the inputs that predate base_address,
 * architecture_variant and provider_language: a family decoder, base at a
 * caller-selected entry and no variant. Such a load keeps its earlier
 * identity and Evidence, however its base was spelled.
 */
export const isLegacyRawLoad = (load: RawBinaryLoad): boolean =>
  load.architectureVariant === undefined &&
  load.providerLanguage === undefined &&
  load.entrySource.kind === "caller" &&
  load.baseAddress === load.entryPoint;

/** A caller-named entry: its role and the basis on which admission chose it. */
export const RAW_CALLER_ENTRY = { role: "entry", basis: "caller" } as const;

/** The entry's role and the basis on which admission chose it. */
export const rawEntryRoleAndBasis = (
  load: RawBinaryLoad,
): {
  readonly role: (typeof RAW_ENTRY_ROLES)[number];
  readonly basis: (typeof RAW_ENTRY_BASES)[number];
} =>
  load.entrySource.kind === "vector-table"
    ? { role: "reset", basis: "vector-table" }
    : RAW_CALLER_ENTRY;

/** Version 1, as released: a family decoder or one of its profile variants. */
export const rawLoadIdentityV1Schema = z.strictObject({
  version: z.literal(1),
  base_address: rawBinaryBaseAddressSchema,
  architecture_variant: architectureVariantSchema.exactOptional(),
  vector_table_address: rawBinaryVectorTableAddressSchema.exactOptional(),
  entries: z
    .array(
      z.strictObject({
        address: rawBinaryEntryPointSchema,
        isa_mode: z.enum(RAW_ENTRY_ISA_MODES).exactOptional(),
        role: z.enum(RAW_ENTRY_ROLES),
        basis: z.enum(RAW_ENTRY_BASES),
      }),
    )
    .min(1),
});
/**
 * Version 2: a provider language in place of the family. Admission refuses a
 * variant or vector table beside one, so the caller names the entry.
 */
const rawLoadIdentityV2Schema = z.strictObject({
  version: z.literal(2),
  base_address: rawBinaryBaseAddressSchema,
  provider_language: providerLanguageIdentitySchema,
  entries: z
    .array(
      z.strictObject({
        address: rawBinaryEntryPointSchema,
        role: z.literal(RAW_CALLER_ENTRY.role),
        basis: z.literal(RAW_CALLER_ENTRY.basis),
      }),
    )
    .min(1),
});
/**
 * Session and snapshot identity of a load that is not legacy-equivalent, from
 * canonical resolved values: the base, the variant or provider language, the
 * vector table Reset was read from, and the entry's address, instruction set,
 * role and basis. A provider language is kept as the caller named it; its
 * provider commits what the language resolves to in the analysis profile. Every
 * load fact that summaries and Evidence report is here, provenance included,
 * or follows from it and the file digest that sessions and snapshots also
 * match: the vector words are the file bytes at the table address. So a reused
 * session never reports what the current request did not choose.
 * Spellings are excluded, and no result retains them yet: summaries, Evidence
 * and snapshots report canonical values only. Coordinate identity is narrower
 * and leaves provenance out. Each `version` is one closed shape, and a change
 * of meaning is a new version; readers that know only version 1 refuse 2.
 */
export const rawLoadIdentitySchema = z.discriminatedUnion("version", [
  rawLoadIdentityV1Schema,
  rawLoadIdentityV2Schema,
]);
export type RawLoadIdentity = z.infer<typeof rawLoadIdentitySchema>;

/** The provider language a raw load identity records, if any. */
export const rawLoadProviderLanguage = (
  identity: RawLoadIdentity | undefined,
): ProviderLanguageIdentity | undefined => {
  if (identity === undefined) return undefined;
  switch (identity.version) {
    case 1:
      return undefined;
    case 2:
      return identity.provider_language;
  }
};

export const rawLoadAddressFields = (load: RawBinaryLoad) => ({
  base_address: load.baseAddress,
  ...(load.architectureVariant === undefined
    ? {}
    : { architecture_variant: load.architectureVariant }),
  ...(load.entrySource.kind === "vector-table"
    ? { vector_table_address: load.entrySource.address }
    : {}),
});

/** The versioned identity, or undefined for a legacy-equivalent load, whose identity is unchanged. */
export const rawLoadIdentity = (
  load: RawBinaryLoad,
): RawLoadIdentity | undefined =>
  isLegacyRawLoad(load)
    ? undefined
    : load.providerLanguage === undefined
      ? {
          version: 1,
          ...rawLoadAddressFields(load),
          entries: [
            {
              address: load.entryPoint,
              ...(load.entryIsaMode === undefined
                ? {}
                : { isa_mode: load.entryIsaMode }),
              ...rawEntryRoleAndBasis(load),
            },
          ],
        }
      : {
          version: 2,
          base_address: load.baseAddress,
          provider_language: providerLanguageIdentity(load.providerLanguage),
          entries: [{ address: load.entryPoint, ...RAW_CALLER_ENTRY }],
        };

const addressWidth = (architecture: BinaryArchitecture): bigint =>
  architecture === "6502" || architecture === "8051"
    ? 0xffffn
    : architecture === "x86" ||
        architecture === "arm" ||
        architecture === "m68k"
      ? 0xffffffffn
      : 0xffffffffffffffffn;

const hexAddress = (value: bigint): string => `0x${value.toString(16)}`;
/** Minimum M-profile vector-table alignment: VTOR.TBLOFF is bits 31:7. */
const VECTOR_TABLE_ALIGNMENT = 128n;
/** Admission reads vector-table words 0 and 1. */
const VECTOR_TABLE_READ_BYTES = 8;
const VECTOR_TABLE_READ_LAST = BigInt(VECTOR_TABLE_READ_BYTES - 1);
/** A 32-bit word as read, at full width, unlike a canonical address. */
const hexWord = (value: number): string =>
  `0x${value.toString(16).padStart(8, "0")}`;

/** Name the input to correct, or undefined when no single input is to blame. */
const selectionRejected = (
  reason: string,
  field: LoadSelectionIssue["field"] | undefined,
  diagnostics?: Readonly<Record<string, JsonValue>>,
): Result<never, RawBinaryAdmissionRejection> =>
  err({
    reason,
    constraint: "load_selection_rejected",
    ...(field === undefined ? {} : { field }),
    ...(diagnostics === undefined ? {} : { diagnostics }),
  });

const parseRawBinaryAddress = (
  value: unknown,
  field: "base_address" | "vector_table_address",
): Result<CanonicalRawBinaryEntry, RawBinaryAdmissionRejection> =>
  typeof value === "string" && RAW_BINARY_ENTRY_POINT.test(value)
    ? ok({
        source: value,
        canonical: hexAddress(BigInt(value)),
        value: BigInt(value),
      })
    : selectionRejected(
        `${field} must be a hexadecimal address of the form 0x…`,
        field,
      );

/**
 * An odd 32-bit ARM address is how a Thumb function pointer is spelled, but
 * the raw ARM lane without an architecture variant decodes ARM state only.
 * Name that without assuming the caller's mode or adjusting the entry.
 */
const armThumbEntryNote =
  "; an odd address can be a Thumb function pointer with bit 0 set, but raw-binary arm without architecture_variant decodes ARM state only, so the entry was not adjusted";

/**
 * Validate the selected family, variant, base and entry, and that the mapped
 * image fits the CPU width. Without an entry, an M-profile load asks the
 * caller to read the vector table and finishes from its first two words.
 */
export const admitRawBinary = (input: {
  readonly architecture: unknown;
  readonly entryPoint: unknown;
  readonly baseAddress?: unknown;
  readonly architectureVariant?: unknown;
  readonly vectorTableAddress?: unknown;
  readonly providerLanguage?: ProviderLanguageSelection;
  readonly fileBytes: number;
}): Result<
  RawBinaryAdmission | RawBinaryVectorTableRead,
  RawBinaryAdmissionRejection
> => {
  if (input.providerLanguage !== undefined)
    return admitProviderLanguageLoad({
      ...input,
      providerLanguage: input.providerLanguage,
    });
  const architecture = binaryArchitectureSchema.safeParse(input.architecture);
  if (!architecture.success)
    return selectionRejected(
      `raw-binary format requires architecture (${RAW_BINARY_ARCHITECTURE_LIST})`,
      "architecture",
    );
  const variant = architectureVariantRow(input.architectureVariant);
  if (input.architectureVariant !== undefined && variant === undefined)
    return selectionRejected(
      `architecture_variant must be one of ${ARCHITECTURE_VARIANT_NAMES.join(", ")}`,
      "architecture_variant",
    );
  const issue = rawBinaryVariantSelectionIssue({
    ...input,
    architecture: architecture.data,
  });
  if (issue !== undefined) return selectionRejected(issue.message, issue.field);
  let entry: CanonicalRawBinaryEntry | undefined;
  // Without an entry, the shared rules above guarantee a variant and a base.
  if (input.entryPoint !== undefined || variant === undefined) {
    if (typeof input.entryPoint !== "string")
      return selectionRejected(
        "raw-binary format requires entry_point as a hexadecimal address of the form 0x…",
        "entry_point",
      );
    const parsed = parseRawBinaryEntryPoint(input.entryPoint);
    if (!parsed.ok) return selectionRejected(parsed.error, "entry_point");
    entry = parsed.value;
  }
  let base: CanonicalRawBinaryEntry | undefined;
  if (input.baseAddress !== undefined) {
    const parsed = parseRawBinaryAddress(input.baseAddress, "base_address");
    if (!parsed.ok) return parsed;
    base = parsed.value;
  }
  if (entry !== undefined) {
    if (variant !== undefined) {
      // M-profile code runs in Thumb state; an odd value is an interworking address.
      if (entry.value % 2n !== 0n) {
        const codeAddress = hexAddress(entry.value - 1n);
        return selectionRejected(
          `raw-binary ${variant.name} entry_point ${entry.canonical} is a Thumb interworking address with bit 0 set; its code address is ${codeAddress}`,
          "entry_point",
          {
            entry_point: entry.source,
            code_address: codeAddress,
            isa_mode: variant.isaMode,
            suggestion:
              "Omit entry_point to read Reset from the vector table, or pass code_address as entry_point.",
          },
        );
      }
    } else if (
      (architecture.data === "arm" || architecture.data === "arm64") &&
      entry.value % 4n !== 0n
    )
      return selectionRejected(
        `raw-binary ${architecture.data} entry_point ${entry.canonical} must be 4-byte aligned${
          architecture.data === "arm" && entry.value % 2n === 1n
            ? armThumbEntryNote
            : ""
        }`,
        "entry_point",
        // An odd ARM entry is most often a Cortex-M Reset vector.
        architecture.data === "arm" && entry.value % 2n !== 0n
          ? {
              entry_point: entry.source,
              suggestion:
                "An odd ARM entry is usually a Thumb address. For Cortex-M code, give architecture_variant and base_address, and omit entry_point to read Reset from the vector table.",
            }
          : undefined,
      );
    // 68000-family instruction words are fetched from even addresses.
    else if (architecture.data === "m68k" && entry.value % 2n !== 0n)
      return selectionRejected(
        `raw-binary m68k entry_point ${entry.canonical} must be 2-byte aligned`,
        "entry_point",
      );
  }
  const length = validateRawBinaryLength(input.fileBytes);
  if (!length.ok)
    return err({ reason: length.error, constraint: "file_format_rejected" });
  // A legacy load has no base_address: file offset 0 maps at its entry.
  const start = base ?? entry;
  if (start === undefined)
    throw new Error("raw-binary admission lost both base and entry");
  const last = start.value + BigInt(input.fileBytes) - 1n;
  const max = addressWidth(architecture.data);
  if (start.value > max || last > max)
    return selectionRejected(
      `raw-binary mapping from ${start.canonical} must fit in the ${architecture.data} address width`,
      base === undefined ? "entry_point" : "base_address",
    );
  const mapped = `${start.canonical}..${hexAddress(last)}`;
  const shared = {
    baseAddress: start.canonical,
    ...(variant === undefined
      ? {}
      : { architectureVariant: variant.name, entryIsaMode: variant.isaMode }),
  };
  if (entry !== undefined) {
    if (entry.value < start.value || entry.value > last)
      return selectionRejected(
        `raw-binary entry_point ${entry.canonical} must lie inside the image mapped at ${mapped}`,
        "entry_point",
      );
    return ok({
      architecture: architecture.data,
      load: {
        ...shared,
        entryPoint: entry.canonical,
        entrySource: { kind: "caller" },
      },
    });
  }
  if (variant === undefined)
    throw new Error("raw-binary admission derived an entry without a variant");
  let table = start;
  // The table is at the base unless the caller names it.
  const tableField =
    input.vectorTableAddress === undefined
      ? "base_address"
      : "vector_table_address";
  if (input.vectorTableAddress !== undefined) {
    const parsed = parseRawBinaryAddress(
      input.vectorTableAddress,
      "vector_table_address",
    );
    if (!parsed.ok) return parsed;
    table = parsed.value;
  }
  // VTOR.TBLOFF holds address bits 31:7 wherever VTOR exists (ARMv6-M with
  // VTOR, ARMv7-M, ARMv8-M), so a table is at least 128-byte aligned. Any less
  // would admit a table named at its Reset slot, which reads NMI as Reset.
  if (table.value % VECTOR_TABLE_ALIGNMENT !== 0n)
    return selectionRejected(
      `raw-binary vector table at ${table.canonical} must be ${VECTOR_TABLE_ALIGNMENT}-byte aligned, as VTOR requires${
        input.vectorTableAddress === undefined
          ? "; it is at base_address unless vector_table_address is given"
          : ""
      }`,
      tableField,
    );
  if (table.value < start.value || table.value > last)
    return selectionRejected(
      `raw-binary vector table at ${table.canonical} must lie inside the image mapped at ${mapped}`,
      tableField,
    );
  if (table.value + VECTOR_TABLE_READ_LAST > last)
    return selectionRejected(
      `raw-binary file ends before the Reset vector at ${hexAddress(table.value + 4n)}; the vector table at ${table.canonical} needs ${VECTOR_TABLE_READ_BYTES} bytes`,
      // No base moves a table at file offset 0 further from the end.
      input.vectorTableAddress === undefined ? undefined : tableField,
    );
  return ok({
    fileOffset: Number(table.value - start.value),
    byteLength: VECTOR_TABLE_READ_BYTES,
    admit: (words) => {
      if (words.byteLength !== VECTOR_TABLE_READ_BYTES)
        return err({
          reason: `raw-binary vector table at ${table.canonical} could not be read in full`,
          constraint: "file_format_rejected",
        });
      // M-profile vector-table words are little-endian.
      const reader = new BinaryReader(
        Buffer.from(words.buffer, words.byteOffset, words.byteLength),
        true,
        "raw-binary",
      );
      const stackPointer = hexWord(reader.u32(0));
      const resetWord = reader.u32(4);
      const reset = hexWord(resetWord);
      const observed = {
        vector_table_address: table.canonical,
        initial_stack_pointer: stackPointer,
        reset_vector: reset,
      };
      // A raw dump has no format these words can violate. An even Reset word,
      // or one outside the image or inside the words just read, almost always
      // means the selected base, vector table or variant is wrong, so these
      // refusals are load selections that report the words observed and name
      // no single input.
      if (resetWord % 2 === 0)
        return selectionRejected(
          `raw-binary Reset vector ${reset} at ${hexAddress(table.value + 4n)} is even; an M-profile Reset handler runs in Thumb state, so bit 0 must be set`,
          undefined,
          observed,
        );
      const code = BigInt(resetWord - 1);
      if (code < start.value || code > last)
        return selectionRejected(
          `raw-binary Reset vector ${reset} points to ${hexAddress(code)}, outside the image mapped at ${mapped}`,
          undefined,
          observed,
        );
      if (code >= table.value && code <= table.value + VECTOR_TABLE_READ_LAST)
        return selectionRejected(
          `raw-binary Reset vector ${reset} points to ${hexAddress(code)}, inside the vector-table words read at ${table.canonical}`,
          undefined,
          observed,
        );
      return ok({
        architecture: architecture.data,
        load: {
          ...shared,
          entryPoint: hexAddress(code),
          entrySource: {
            kind: "vector-table",
            address: table.canonical,
            resetVector: reset,
            initialStackPointer: stackPointer,
          },
        },
      });
    },
  });
};

// The widest address REA admits for any family; a language may be narrower.
const MAX_ADDRESS = 0xffffffffffffffffn;

/**
 * Admit a load decoded by a caller-named provider language. The domain cannot
 * know the language's address width or alignment, so it checks the extent
 * against REA's widest address and records the last address for the
 * provider, which checks it against the language before launch.
 */
const admitProviderLanguageLoad = (input: {
  readonly architecture: unknown;
  readonly entryPoint: unknown;
  readonly baseAddress?: unknown;
  readonly architectureVariant?: unknown;
  readonly vectorTableAddress?: unknown;
  readonly providerLanguage: ProviderLanguageSelection;
  readonly fileBytes: number;
}): Result<RawBinaryAdmission, RawBinaryAdmissionRejection> => {
  const issue = rawBinaryVariantSelectionIssue(input);
  if (issue !== undefined) return selectionRejected(issue.message, issue.field);
  if (typeof input.entryPoint !== "string")
    return selectionRejected(
      "raw-binary format requires entry_point as a hexadecimal address of the form 0x…",
      "entry_point",
    );
  const entry = parseRawBinaryEntryPoint(input.entryPoint);
  if (!entry.ok) return selectionRejected(entry.error, "entry_point");
  let start = entry.value;
  if (input.baseAddress !== undefined) {
    const parsed = parseRawBinaryAddress(input.baseAddress, "base_address");
    if (!parsed.ok) return parsed;
    start = parsed.value;
  }
  const length = validateRawBinaryLength(input.fileBytes);
  if (!length.ok)
    return err({ reason: length.error, constraint: "file_format_rejected" });
  const last = start.value + BigInt(input.fileBytes) - 1n;
  if (last > MAX_ADDRESS)
    return selectionRejected(
      `raw-binary mapping from ${start.canonical} must fit in 64-bit addresses`,
      input.baseAddress === undefined ? "entry_point" : "base_address",
    );
  const mapped = `${start.canonical}..${hexAddress(last)}`;
  if (entry.value.value < start.value || entry.value.value > last)
    return selectionRejected(
      `raw-binary entry_point ${entry.value.canonical} must lie inside the image mapped at ${mapped}`,
      "entry_point",
    );
  return ok({
    architecture: null,
    load: {
      baseAddress: start.canonical,
      entryPoint: entry.value.canonical,
      entrySource: { kind: "caller" },
      providerLanguage: input.providerLanguage,
      lastAddress: hexAddress(last),
    },
  });
};

/** A load selection refused before any file is read, naming the input to correct. */
export interface LoadSelectionIssue {
  readonly field:
    | "architecture"
    | "entry_point"
    | "base_address"
    | "architecture_variant"
    | "vector_table_address"
    | "provider_language";
  readonly message: string;
}

const RAW_ONLY_INPUTS =
  "base_address, architecture_variant and vector_table_address apply only with format=raw-binary";

/**
 * Pairing rules of a provider language, which replaces the family. Narrow
 * first: a family or variant beside it is refused rather than overridden, and
 * the caller names the entry, since only a variant reads a vector table. A
 * separate base is admitted; the provider-language lane verifies it.
 */
export const PROVIDER_LANGUAGE_PAIRING = [
  {
    field: "architecture",
    refuses: (input: RawSelectionInput) => input.architecture !== undefined,
    message: "provider_language replaces architecture; omit architecture",
  },
  {
    field: "architecture_variant",
    refuses: (input: RawSelectionInput) =>
      input.architectureVariant !== undefined,
    message:
      "provider_language replaces architecture_variant; omit architecture_variant",
  },
  {
    field: "vector_table_address",
    refuses: (input: RawSelectionInput) =>
      input.vectorTableAddress !== undefined,
    message:
      "vector_table_address applies only with architecture_variant; give entry_point with provider_language",
  },
  {
    field: "entry_point",
    refuses: (input: RawSelectionInput) => input.entryPoint === undefined,
    message: "provider_language requires entry_point",
  },
] as const satisfies readonly {
  readonly field: LoadSelectionIssue["field"];
  readonly refuses: (input: RawSelectionInput) => boolean;
  readonly message: string;
}[];

/** The raw-binary inputs that pairing rules read, before any is parsed. */
interface RawSelectionInput {
  readonly architecture?: unknown;
  readonly entryPoint?: unknown;
  readonly baseAddress?: unknown;
  readonly architectureVariant?: unknown;
  readonly vectorTableAddress?: unknown;
  readonly providerLanguage?: unknown;
}

/**
 * Rules for the variant, base, vector-table and provider-language inputs of a
 * raw-binary selection. The boundary pairing check and admission both apply
 * them, so they refuse the same selections in the same words. Legacy
 * selections pass.
 */
export const rawBinaryVariantSelectionIssue = (
  input: RawSelectionInput,
): LoadSelectionIssue | undefined => {
  if (input.providerLanguage !== undefined) {
    const rule = PROVIDER_LANGUAGE_PAIRING.find((rule) => rule.refuses(input));
    return rule === undefined
      ? undefined
      : { field: rule.field, message: rule.message };
  }
  const variant = architectureVariantRow(input.architectureVariant);
  if (variant !== undefined && variant.architecture !== input.architecture)
    return {
      field: "architecture_variant",
      message: `architecture_variant ${variant.name} requires architecture ${variant.architecture}`,
    };
  // A raw dump records neither its load address nor where Reset is; mapping it
  // at the entry would put a vector table at Reset. A code fragment that does
  // start at its entry passes that address as its base.
  if (
    input.architectureVariant !== undefined &&
    input.baseAddress === undefined
  )
    return {
      field: "base_address",
      message:
        "architecture_variant requires base_address, the address of file offset 0",
    };
  // Narrow first: only the M-profile and provider-language lanes are verified
  // with a separate base; provider-language selections are checked above.
  if (
    input.baseAddress !== undefined &&
    input.architectureVariant === undefined
  )
    return {
      field: "base_address",
      message:
        "base_address applies only with architecture_variant or provider_language",
    };
  if (input.entryPoint !== undefined)
    return input.vectorTableAddress === undefined
      ? undefined
      : {
          field: "vector_table_address",
          message:
            "vector_table_address locates Reset only when entry_point is omitted",
        };
  if (
    input.baseAddress === undefined &&
    input.architectureVariant === undefined &&
    input.vectorTableAddress === undefined
  )
    return undefined;
  return input.architectureVariant !== undefined &&
    input.baseAddress !== undefined
    ? undefined
    : {
        field: "entry_point",
        message:
          "entry_point may be omitted only with architecture_variant and base_address; Reset is then read from the vector table",
      };
};

const PROVIDER_LANGUAGE_RAW_ONLY =
  "provider_language applies only with format=raw-binary";

/** Describe the pairing of the selected load inputs without performing I/O. */
export const rawBinarySelectionError = (
  input: RawSelectionInput & { readonly format?: TargetFormatHint },
): LoadSelectionIssue | undefined => {
  const hasArchitecture = input.architecture !== undefined;
  const hasEntry = input.entryPoint !== undefined;
  const hasBase = input.baseAddress !== undefined;
  const hasVariant = input.architectureVariant !== undefined;
  const hasVectorTable = input.vectorTableAddress !== undefined;
  const hasProviderLanguage = input.providerLanguage !== undefined;
  const rawOnlyField = hasBase
    ? "base_address"
    : hasVariant
      ? "architecture_variant"
      : hasVectorTable
        ? "vector_table_address"
        : undefined;
  if (input.format === "gamecube-dol") {
    // The DOL header fixes architecture; entry_point is checked against it at admission.
    if (hasArchitecture)
      return {
        field: "architecture",
        message:
          "format=gamecube-dol takes its architecture from the DOL header; omit architecture",
      };
    return rawOnlyField === undefined
      ? hasProviderLanguage
        ? { field: "provider_language", message: PROVIDER_LANGUAGE_RAW_ONLY }
        : undefined
      : { field: rawOnlyField, message: RAW_ONLY_INPUTS };
  }
  if (input.format === "raw-binary") {
    // A provider language replaces the family, so its own rules apply.
    if (hasProviderLanguage) return rawBinaryVariantSelectionIssue(input);
    if (!hasArchitecture)
      return {
        field: "architecture",
        message:
          rawOnlyField === undefined
            ? "format=raw-binary requires architecture and entry_point"
            : "format=raw-binary requires architecture",
      };
    const issue = rawBinaryVariantSelectionIssue(input);
    if (issue !== undefined) return issue;
    return hasEntry || rawOnlyField !== undefined
      ? undefined
      : {
          field: "entry_point",
          message: "format=raw-binary requires architecture and entry_point",
        };
  }
  if (hasArchitecture || hasEntry)
    return {
      field: hasArchitecture ? "architecture" : "entry_point",
      message: "architecture and entry_point apply only with format=raw-binary",
    };
  return rawOnlyField === undefined
    ? hasProviderLanguage
      ? { field: "provider_language", message: PROVIDER_LANGUAGE_RAW_ONLY }
      : undefined
    : { field: rawOnlyField, message: RAW_ONLY_INPUTS };
};
