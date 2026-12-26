import { hexLiteral as hexAddress } from "./hexLiteral.js";
import { hexWord } from "../kernel/hexWord.js";
import { z } from "zod";

import type {
  BinaryArchitecture,
  HeaderArchitecture,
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
  ARM_M_PROFILE_VECTOR_PREFIX_BYTES,
  armMProfileThumbCodeAddress,
  decodeArmMProfileVectorWords,
} from "./firmware/armMProfileVectorWords.js";
import { ARM_M_PROFILE_TABLE_ALIGNMENT_BYTES } from "./firmware/firmwareArmExceptions.js";
import type { IntelHexSelection } from "./firmware/intelHexProgram.js";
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
}

export interface RawBinaryAdmission {
  readonly architecture: HeaderArchitecture | RawOnlyArchitecture;
  readonly load: RawBinaryLoad;
}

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
  load.entrySource.kind === "caller" &&
  load.baseAddress === load.entryPoint;

export const rawEntryRoleAndBasis = (
  load: RawBinaryLoad,
): {
  readonly role: (typeof RAW_ENTRY_ROLES)[number];
  readonly basis: (typeof RAW_ENTRY_BASES)[number];
} =>
  load.entrySource.kind === "vector-table"
    ? { role: "reset", basis: "vector-table" }
    : { role: "entry", basis: "caller" };

export const rawLoadIdentitySchema = z.strictObject({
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
export type RawLoadIdentity = z.infer<typeof rawLoadIdentitySchema>;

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
    : {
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
      };

const addressWidth = (architecture: BinaryArchitecture): bigint =>
  architecture === "6502" || architecture === "8051"
    ? 0xffffn
    : architecture === "x86" ||
        architecture === "arm" ||
        architecture === "m68k"
      ? 0xffffffffn
      : 0xffffffffffffffffn;

export const VECTOR_TABLE_ALIGNMENT = BigInt(
  ARM_M_PROFILE_TABLE_ALIGNMENT_BYTES,
);
const VECTOR_TABLE_READ_LAST = BigInt(ARM_M_PROFILE_VECTOR_PREFIX_BYTES - 1);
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
): Result<CanonicalRawBinaryEntry, RawBinaryAdmissionRejection> => {
  if (typeof value === "string") {
    const parsed = parseRawBinaryEntryPoint(value);
    if (parsed.ok) return parsed;
  }
  return selectionRejected(
    `${field} must be a hexadecimal address of the form 0x…`,
    field,
  );
};

const armThumbEntryNote =
  "; an odd address can be a Thumb function pointer with bit 0 set, but raw-binary arm without architecture_variant decodes ARM state only, so the entry was not adjusted";

export const admitRawBinary = (input: {
  readonly architecture: unknown;
  readonly entryPoint: unknown;
  readonly baseAddress?: unknown;
  readonly architectureVariant?: unknown;
  readonly vectorTableAddress?: unknown;
  readonly fileBytes: number;
}): Result<
  RawBinaryAdmission | RawBinaryVectorTableRead,
  RawBinaryAdmissionRejection
> => {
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
      `raw-binary file ends before the Reset vector at ${hexAddress(table.value + 4n)}; the vector table at ${table.canonical} needs ${ARM_M_PROFILE_VECTOR_PREFIX_BYTES} bytes`,
      input.vectorTableAddress === undefined ? undefined : tableField,
    );
  return ok({
    fileOffset: Number(table.value - start.value),
    byteLength: ARM_M_PROFILE_VECTOR_PREFIX_BYTES,
    admit: (words) => {
      if (words.byteLength !== ARM_M_PROFILE_VECTOR_PREFIX_BYTES)
        return err({
          reason: `raw-binary vector table at ${table.canonical} could not be read in full`,
          constraint: "file_format_rejected",
        });
      const [initialSpWord, resetWord] = decodeArmMProfileVectorWords(words);
      const stackPointer = hexWord(initialSpWord);
      const reset = hexWord(resetWord);
      const observed = {
        vector_table_address: table.canonical,
        initial_stack_pointer: stackPointer,
        reset_vector: reset,
      };
      const codeAddress = armMProfileThumbCodeAddress(resetWord);
      if (codeAddress === null)
        return selectionRejected(
          `raw-binary Reset vector ${reset} at ${hexAddress(table.value + 4n)} is even; an M-profile Reset handler runs in Thumb state, so bit 0 must be set`,
          undefined,
          observed,
        );
      const code = BigInt(codeAddress);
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

export interface LoadSelectionIssue {
  readonly field:
    | "architecture"
    | "entry_point"
    | "base_address"
    | "architecture_variant"
    | "vector_table_address";
  readonly message: string;
}

type LoadSelectionInputs = {
  readonly format?: TargetFormatHint;
  readonly architecture?: unknown;
  readonly entryPoint?: unknown;
  readonly baseAddress?: unknown;
  readonly architectureVariant?: unknown;
  readonly vectorTableAddress?: unknown;
};

export const parseIntelHexProgramSelection = (
  input: Omit<LoadSelectionInputs, "format">,
): Result<IntelHexSelection, LoadSelectionIssue> => {
  if (input.architecture !== "arm")
    return err({
      field: "architecture",
      message: "format=intel-hex-program requires architecture=arm",
    });
  const variant = architectureVariantRow(input.architectureVariant);
  if (variant?.architecture !== "arm")
    return err({
      field: "architecture_variant",
      message:
        "format=intel-hex-program requires an ARM M-profile architecture_variant",
    });
  if (input.baseAddress !== undefined)
    return err({
      field: "base_address",
      message:
        "Omit base_address with format=intel-hex-program. Intel HEX records supply the load addresses.",
    });
  if (input.entryPoint !== undefined)
    return err({
      field: "entry_point",
      message:
        "Omit entry_point with format=intel-hex-program. Reset is read from the selected vector table.",
    });
  if (input.vectorTableAddress === undefined)
    return err({
      field: "vector_table_address",
      message:
        "format=intel-hex-program requires the address of the vector table in vector_table_address",
    });
  const table = parseRawBinaryAddress(
    input.vectorTableAddress,
    "vector_table_address",
  );
  if (!table.ok)
    return err({
      field: "vector_table_address",
      message: table.error.reason,
    });
  if (
    table.value.value > 0xffff_ffffn ||
    table.value.value % VECTOR_TABLE_ALIGNMENT !== 0n
  )
    return err({
      field: "vector_table_address",
      message: `vector_table_address must be a 32-bit address aligned to ${ARM_M_PROFILE_TABLE_ALIGNMENT_BYTES} bytes`,
    });
  return ok({
    variant: variant.name,
    vectorAddress: Number(table.value.value),
  });
};

export const rawBinaryVariantSelectionIssue = (input: {
  readonly architecture?: unknown;
  readonly entryPoint?: unknown;
  readonly baseAddress?: unknown;
  readonly architectureVariant?: unknown;
  readonly vectorTableAddress?: unknown;
}): LoadSelectionIssue | undefined => {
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
      message: "base_address applies only with architecture_variant",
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

export const rawBinarySelectionError = (
  input: LoadSelectionInputs,
): LoadSelectionIssue | undefined => {
  if (input.format === "intel-hex-program") {
    const selection = parseIntelHexProgramSelection(input);
    return selection.ok ? undefined : selection.error;
  }
  const hasArchitecture = input.architecture !== undefined;
  const hasEntry = input.entryPoint !== undefined;
  const hasBase = input.baseAddress !== undefined;
  const hasVariant = input.architectureVariant !== undefined;
  const hasVectorTable = input.vectorTableAddress !== undefined;
  const variantOrAddressField = hasBase
    ? "base_address"
    : hasVariant
      ? "architecture_variant"
      : hasVectorTable
        ? "vector_table_address"
        : undefined;
  if (input.format === "raw-binary") {
    if (!hasArchitecture)
      return {
        field: "architecture",
        message:
          variantOrAddressField === undefined
            ? "format=raw-binary requires architecture and entry_point"
            : "format=raw-binary requires architecture",
      };
    const issue = rawBinaryVariantSelectionIssue(input);
    if (issue !== undefined) return issue;
    return hasEntry || variantOrAddressField !== undefined
      ? undefined
      : {
          field: "entry_point",
          message: "format=raw-binary requires architecture and entry_point",
        };
  }
  if (input.format === "gamecube-dol" && hasArchitecture)
    return {
      field: "architecture",
      message:
        "format=gamecube-dol takes its architecture from the DOL header; omit architecture",
    };
  if (input.format !== "gamecube-dol" && (hasArchitecture || hasEntry))
    return {
      field: hasArchitecture ? "architecture" : "entry_point",
      message:
        !hasEntry && input.architecture === "arm"
          ? "architecture applies only with format=raw-binary or format=intel-hex-program"
          : "architecture and entry_point apply only with format=raw-binary",
    };
  return variantOrAddressField === undefined
    ? undefined
    : {
        field: variantOrAddressField,
        message: `${variantOrAddressField} applies only with format=raw-binary${hasBase ? "" : " or format=intel-hex-program"}`,
      };
};
