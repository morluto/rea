import { hexLiteral as hexAddress } from "./hexLiteral.js";
import { hexWord } from "../kernel/hexWord.js";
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

export const BINARY_ARCHITECTURES = [
  "x86",
  "x86_64",
  "arm",
  "arm64",
  "6502",
  "m68k",
  "8051",
] as const satisfies readonly BinaryArchitecture[];

const RAW_BINARY_ARCHITECTURE_LIST = new Intl.ListFormat("en", {
  type: "disjunction",
}).format(BINARY_ARCHITECTURES);

export const binaryArchitectureSchema = z.enum(BINARY_ARCHITECTURES);

export const RAW_BINARY_ENTRY_POINT = /^0x[0-9A-Fa-f]{1,16}$/u;

export const rawBinaryEntryPointSchema = z
  .string()
  .regex(RAW_BINARY_ENTRY_POINT, {
    message: "entry_point must be a hexadecimal address of the form 0x…",
  });

export const rawBinaryBaseAddressSchema = z
  .string()
  .regex(RAW_BINARY_ENTRY_POINT, {
    message: "base_address must be a hexadecimal address of the form 0x…",
  });

export const rawBinaryVectorTableAddressSchema = z
  .string()
  .regex(RAW_BINARY_ENTRY_POINT, {
    message:
      "vector_table_address must be a hexadecimal address of the form 0x…",
  });

export interface CanonicalRawBinaryEntry {
  readonly source: string;
  readonly canonical: string;
  readonly value: bigint;
}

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

const validateRawBinaryLength = (length: number): Result<null, string> =>
  Number.isSafeInteger(length) && length >= 1
    ? ok(null)
    : err("raw-binary requires at least one file byte");

export interface NativeLoadSelection {
  readonly format?: TargetFormatHint;
  readonly architecture?: BinaryArchitecture;
  readonly entryPoint?: string;
  readonly baseAddress?: string;
  readonly architectureVariant?: ArchitectureVariant;
  readonly vectorTableAddress?: string;
  readonly providerLanguage?: ProviderLanguageSelection;
}

export type RawBinaryAdmission =
  | {
      readonly architecture: HeaderArchitecture | RawOnlyArchitecture;
      readonly load: FamilyRawBinaryLoad;
    }
  | {
      readonly architecture: null;
      readonly load: ProviderLanguageRawBinaryLoad;
    };

export interface RawBinaryAdmissionRejection {
  readonly reason: string;
  readonly constraint: "load_selection_rejected" | "file_format_rejected";
  readonly field?: LoadSelectionIssue["field"];
  readonly diagnostics?: Readonly<Record<string, JsonValue>>;
}

export interface RawBinaryVectorTableRead {
  readonly fileOffset: number;
  readonly byteLength: number;
  readonly admit: (
    words: Uint8Array,
  ) => Result<RawBinaryAdmission, RawBinaryAdmissionRejection>;
}

export const isLegacyRawLoad = (load: RawBinaryLoad): boolean =>
  load.architectureVariant === undefined &&
  load.providerLanguage === undefined &&
  load.entrySource.kind === "caller" &&
  load.baseAddress === load.entryPoint;

export const RAW_CALLER_ENTRY = { role: "entry", basis: "caller" } as const;

export const rawEntryRoleAndBasis = (
  load: RawBinaryLoad,
): {
  readonly role: (typeof RAW_ENTRY_ROLES)[number];
  readonly basis: (typeof RAW_ENTRY_BASES)[number];
} =>
  load.entrySource.kind === "vector-table"
    ? { role: "reset", basis: "vector-table" }
    : RAW_CALLER_ENTRY;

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
export const rawLoadIdentitySchema = z.discriminatedUnion("version", [
  rawLoadIdentityV1Schema,
  rawLoadIdentityV2Schema,
]);
export type RawLoadIdentity = z.infer<typeof rawLoadIdentitySchema>;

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

const VECTOR_TABLE_ALIGNMENT = 128n;
const VECTOR_TABLE_READ_BYTES = 8;
const VECTOR_TABLE_READ_LAST = BigInt(VECTOR_TABLE_READ_BYTES - 1);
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

const armThumbEntryNote =
  "; an odd address can be a Thumb function pointer with bit 0 set, but raw-binary arm without architecture_variant decodes ARM state only, so the entry was not adjusted";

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
        architecture.data === "arm" && entry.value % 2n !== 0n
          ? {
              entry_point: entry.source,
              suggestion:
                "An odd ARM entry is usually a Thumb address. For Cortex-M code, give architecture_variant and base_address, and omit entry_point to read Reset from the vector table.",
            }
          : undefined,
      );
    else if (architecture.data === "m68k" && entry.value % 2n !== 0n)
      return selectionRejected(
        `raw-binary m68k entry_point ${entry.canonical} must be 2-byte aligned`,
        "entry_point",
      );
  }
  const length = validateRawBinaryLength(input.fileBytes);
  if (!length.ok)
    return err({ reason: length.error, constraint: "file_format_rejected" });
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
      const reader = BinaryReader.fromView(words, true, "raw-binary");
      const stackPointer = hexWord(reader.u32(0));
      const resetWord = reader.u32(4);
      const reset = hexWord(resetWord);
      const observed = {
        vector_table_address: table.canonical,
        initial_stack_pointer: stackPointer,
        reset_vector: reset,
      };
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

const MAX_ADDRESS = 0xffffffffffffffffn;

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

interface RawSelectionInput {
  readonly architecture?: unknown;
  readonly entryPoint?: unknown;
  readonly baseAddress?: unknown;
  readonly architectureVariant?: unknown;
  readonly vectorTableAddress?: unknown;
  readonly providerLanguage?: unknown;
}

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
  if (
    input.architectureVariant !== undefined &&
    input.baseAddress === undefined
  )
    return {
      field: "base_address",
      message:
        "architecture_variant requires base_address, the address of file offset 0",
    };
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
