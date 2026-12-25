import {
  readUniversalMachoImage,
  readUniversalMachoImageFromReader,
  readUniversalMachoSlice,
  validateUniversalMachoSliceFromReader,
  type MachoImageSelectionFailure,
} from "./machoImageSelection.js";
import {
  readMachoHeaderPrefixFacts,
  type FatSliceDeclaration,
} from "./machoContainer.js";
import {
  MACHO_CPU_TYPES,
  machoSliceFamily,
  machoSliceNamesSubtypeOnly,
  machoSliceSubtypeSelector,
  type MachoSliceArchitecture,
  type MachoTargetSelection,
} from "./machoTargetSelection.js";
import {
  AnalysisInputError,
  AnalysisTargetFailureError,
} from "../analysisErrorCore.js";
import type { AnalysisError } from "../analysisErrorBase.js";
import { err, ok, type Result } from "../result.js";
import { MACHO_ARCHITECTURE_POLICIES } from "./machoArchitectureSelection.js";
import { sha256Hex } from "../../kernel/sha256Hex.js";
import type { ByteSource } from "../byteSource.js";

const cpuName = (cpuType: number, cpuSubtype: number): string => {
  const name = Object.entries(MACHO_CPU_TYPES).find(
    ([, type]) => type === cpuType,
  )?.[0];
  const subtype = `0x${cpuSubtype.toString(16)}`;
  return name === undefined
    ? `cpu type 0x${cpuType.toString(16)} subtype ${subtype}`
    : `${name} (subtype ${subtype})`;
};

export interface SelectedNativeImage {
  readonly bytes: Buffer;
  readonly fileOffset: number;
  readonly selection: MachoTargetSelection | null;
  readonly limitations: readonly string[];
}

export interface SliceSelectionInput {
  readonly architectureField: string;
  readonly spelling: Readonly<Partial<Record<MachoSliceArchitecture, string>>>;
}

export const SHARED_SLICE_SELECTION_INPUT: SliceSelectionInput = {
  architectureField: "architecture",
  spelling: {
    x86: "x86",
    x86_64: "x86_64",
    arm: "arm",
    arm64: "arm64",
    arm64e: "arm64e",
    "arm64e.x1": "arm64e.x1",
  },
};

/** File range target admission chose. Readers must not rank slices again. */
export interface AdmittedMachoSlice {
  readonly offset: number;
  readonly size: number;
}

export type MachoSliceRequest =
  | {
      readonly mode: "admitted";
      readonly architecture: string;
      readonly slice: AdmittedMachoSlice | undefined;
    }
  | {
      readonly mode: "architecture";
      readonly architecture: MachoSliceArchitecture | undefined;
      readonly input?: SliceSelectionInput;
    };

export interface MachoSliceSelectionRefusal {
  readonly kind:
    | "architecture_not_present"
    | "ambiguous_architecture"
    | "admitted_slice_mismatch";
  readonly message: string;
}

export type MachoSliceSelectionFailure =
  | MachoSliceSelectionRefusal
  | MachoImageSelectionFailure;

const selectionError = (
  operation: string,
  path: string,
  failure: MachoSliceSelectionFailure,
  input: SliceSelectionInput,
): AnalysisError => {
  if (failure.kind !== "target")
    return new AnalysisInputError(
      operation,
      {
        userMessage: failure.message,
        remediationAction:
          failure.kind === "ambiguous_architecture"
            ? `Retry with ${input.architectureField} set to one of the architectures this file lists.`
            : `Retry with ${input.architectureField} naming a slice this file contains, or omit it for a file that is not a universal Mach-O.`,
        conformsToInputContract: true,
      },
      [
        {
          path: [input.architectureField],
          reason: "invalid_value",
          message: failure.message,
        },
      ],
    );
  return new AnalysisTargetFailureError(operation, path, failure.failure);
};

interface FatSlice {
  readonly cpuType: number;
  readonly cpuSubtype: number;
  readonly offset: number;
}

const namesSubtype = (architecture: MachoSliceArchitecture): boolean =>
  architecture === "arm64" ||
  architecture === "x86_64" ||
  machoSliceNamesSubtypeOnly(architecture);

const familyValues = (
  architecture: MachoSliceArchitecture,
): readonly MachoSliceArchitecture[] =>
  machoSliceFamily(architecture) === "arm64"
    ? ["arm64", "arm64e", "arm64e.x1"]
    : [architecture];

const addressedSlices = <Slice extends FatSlice>(
  family: readonly Slice[],
  architecture: MachoSliceArchitecture,
): readonly Slice[] =>
  !machoSliceNamesSubtypeOnly(architecture) && family.length === 1
    ? family
    : family.filter(
        (slice) =>
          machoSliceSubtypeSelector(slice.cpuType, slice.cpuSubtype) ===
          architecture,
      );

type UniversalMachoHeader = NonNullable<
  Extract<ReturnType<typeof readUniversalMachoImage>, { ok: true }>["value"]
>;

export const selectMachoSlice = (
  bytes: Buffer,
  request: MachoSliceRequest,
): Result<SelectedNativeImage, MachoSliceSelectionFailure> => {
  const container = readUniversalMachoImage(bytes);
  if (!container.ok) return container;
  return request.mode === "admitted"
    ? selectAdmittedSlice(bytes, container.value, request)
    : selectArchitectureSlice(
        bytes,
        container.value,
        request.architecture,
        request.input ?? SHARED_SLICE_SELECTION_INPUT,
      );
};

const selectAdmittedSlice = (
  bytes: Buffer,
  fat: UniversalMachoHeader | null,
  {
    architecture,
    slice: admitted,
  }: Extract<MachoSliceRequest, { mode: "admitted" }>,
): Result<SelectedNativeImage, MachoSliceSelectionFailure> => {
  const cpuType = MACHO_ARCHITECTURE_POLICIES[architecture]?.cpuType;
  if (fat === null && admitted !== undefined)
    return err({
      kind: "admitted_slice_mismatch",
      message:
        "Admission bound a universal slice, but the file is not a universal Mach-O",
    });
  if (fat === null) {
    const { identity, format } = readMachoHeaderPrefixFacts(bytes);
    if (
      identity !== null &&
      format !== null &&
      bytes.length >= format.headerSize &&
      !(format.wide && !format.littleEndian) &&
      identity.cpuType !== cpuType
    )
      return err({
        kind: "architecture_not_present",
        message: `Mach-O CPU type does not match requested architecture ${architecture}`,
      });
    return ok({ bytes, fileOffset: 0, selection: null, limitations: [] });
  }
  if (cpuType === undefined)
    return err({
      kind: "architecture_not_present",
      message: `Universal Mach-O metadata does not read architecture ${architecture}`,
    });
  if (admitted === undefined)
    return err({
      kind: "admitted_slice_mismatch",
      message: "Universal Mach-O metadata needs the admitted slice",
    });
  const declared = fat.slices.find(
    ({ offset, size }) => offset === admitted.offset && size === admitted.size,
  );
  if (declared === undefined)
    return err({
      kind: "admitted_slice_mismatch",
      message: "Admitted FAT slice is not declared",
    });
  if (declared.cpuType !== cpuType)
    return err({
      kind: "admitted_slice_mismatch",
      message: "Admitted FAT slice does not match the requested architecture",
    });
  return selectedFatImage(bytes, fat, declared, []);
};

const fatSliceIdentity = (
  slice: FatSliceDeclaration,
  tableBytes: Uint8Array,
): MachoTargetSelection => ({
  kind: "macho-selected-image-v1",
  container: "fat",
  offset: slice.offset,
  byte_length: slice.size,
  cpu_type: slice.cpuType,
  cpu_subtype: slice.cpuSubtype,
  container_table_sha256: sha256Hex(tableBytes),
});

const selectedFatImage = (
  bytes: Buffer,
  fat: UniversalMachoHeader,
  slice: FatSliceDeclaration,
  limitations: readonly string[],
): Result<SelectedNativeImage, MachoSliceSelectionFailure> => {
  const selected = readUniversalMachoSlice(bytes, fat, slice);
  if (!selected.ok) return selected;
  return ok({
    bytes: selected.value,
    fileOffset: slice.offset,
    selection: fatSliceIdentity(slice, bytes.subarray(0, fat.tableEnd)),
    limitations,
  });
};

function* selectArchitectureSliceSteps(
  fat: UniversalMachoHeader | null,
  architecture: MachoSliceArchitecture | undefined,
  input: SliceSelectionInput,
): Generator<
  FatSliceDeclaration,
  Result<
    {
      readonly slice: FatSliceDeclaration | null;
      readonly limitations: readonly string[];
    },
    MachoSliceSelectionFailure
  >,
  Result<unknown, { readonly message: string }>
> {
  const field = input.architectureField;
  const spelled = (value: MachoSliceArchitecture): string =>
    input.spelling[value] ?? value;
  if (fat === null)
    return architecture === undefined
      ? ok({ slice: null, limitations: [] })
      : err({
          kind: "architecture_not_present",
          message: `${field} ${spelled(architecture)} was selected, but the file is not a universal Mach-O; omit ${field}.`,
        });
  const available = () =>
    fat.slices
      .map(({ cpuType, cpuSubtype }) => cpuName(cpuType, cpuSubtype))
      .join(", ");
  if (architecture === undefined)
    return err({
      kind: "ambiguous_architecture",
      message: `Universal Mach-O holds ${available()}; select one architecture.`,
    });
  const sameFamily = fat.slices.filter(
    ({ cpuType }) =>
      cpuType === MACHO_CPU_TYPES[machoSliceFamily(architecture)],
  );
  const matches = addressedSlices(sameFamily, architecture);
  const [slice] = matches;
  const alternatives = familyValues(architecture).flatMap((value) => {
    if (value === architecture || input.spelling[value] === undefined)
      return [];
    const [declared, competing] = addressedSlices(sameFamily, value);
    return declared === undefined || competing !== undefined
      ? []
      : [{ value, declared }];
  });
  if (slice === undefined || matches.length > 1) {
    const choices: MachoSliceArchitecture[] = [];
    for (const { value, declared } of alternatives)
      if ((yield declared).ok) choices.push(value);
    const select =
      choices.length === 0
        ? ""
        : ` Select ${field} ${choices.map(spelled).join(" or ")}.`;
    return err({
      kind:
        matches.length > 1
          ? "ambiguous_architecture"
          : "architecture_not_present",
      message:
        sameFamily.length === 0
          ? `Universal Mach-O holds ${available()}, not ${spelled(architecture)}.${select}`
          : matches.length === 0 && namesSubtype(architecture)
            ? `Universal Mach-O holds ${available()}; no slice has the ${spelled(architecture)} subtype.${select}`
            : `Universal Mach-O holds several ${spelled(architecture)} slices (${available()}); no slice was selected.${select}`,
    });
  }
  const unread: string[] = [];
  for (const other of sameFamily) {
    if (other === slice) continue;
    const place = `${cpuName(other.cpuType, other.cpuSubtype)} at file offset ${String(other.offset)}`;
    const read = yield other;
    if (!read.ok) {
      unread.push(
        `${place} (unverified: ${read.error.message}; no ${field} value reads it)`,
      );
      continue;
    }
    const selector = alternatives.find(
      ({ declared }) => declared === other,
    )?.value;
    unread.push(
      `${place} (${selector === undefined ? `no ${field} value selects it` : `${field} ${spelled(selector)} selects it`})`,
    );
  }
  return ok({
    slice,
    limitations:
      unread.length === 0
        ? []
        : [
            `Only the selected ${spelled(architecture)} slice (${cpuName(slice.cpuType, slice.cpuSubtype)} at file offset ${String(slice.offset)}) was read; this universal Mach-O also holds ${unread.join(", ")}.`,
          ],
  });
}

const selectArchitectureSlice = (
  bytes: Buffer,
  fat: UniversalMachoHeader | null,
  architecture: MachoSliceArchitecture | undefined,
  input: SliceSelectionInput,
): Result<SelectedNativeImage, MachoSliceSelectionFailure> => {
  const steps = selectArchitectureSliceSteps(fat, architecture, input);
  let next = steps.next();
  while (!next.done)
    next = steps.next(readUniversalMachoSlice(bytes, fat!, next.value));
  if (!next.value.ok) return next.value;
  const { slice, limitations } = next.value.value;
  return slice === null
    ? ok({ bytes, fileOffset: 0, selection: null, limitations })
    : selectedFatImage(bytes, fat!, slice, limitations);
};

export interface SelectedNativeImageSource {
  readonly source: ByteSource;
  readonly fileOffset: number;
  readonly selection: MachoTargetSelection | null;
  readonly limitations: readonly string[];
}

const sliceByteSource = (
  source: ByteSource,
  sliceOffset: number,
  sliceSize: number,
): ByteSource => ({
  size: sliceSize,
  ...(source.prefix !== undefined && sliceOffset < source.prefix.length
    ? {
        prefix: source.prefix.subarray(
          sliceOffset,
          Math.min(source.prefix.length, sliceOffset + sliceSize),
        ),
      }
    : {}),
  readRange: (offset, length) => {
    if (offset < 0 || length <= 0 || offset >= sliceSize)
      return Promise.resolve(Buffer.alloc(0));
    const clamped = Math.min(length, sliceSize - offset);
    return source.readRange(sliceOffset + offset, clamped);
  },
});

export const requireSelectedNativeImageFromReader = async (
  operation: string,
  path: string,
  source: ByteSource,
  architecture: MachoSliceArchitecture | undefined,
  input: SliceSelectionInput = SHARED_SLICE_SELECTION_INPUT,
): Promise<SelectedNativeImageSource> => {
  const failSelection = (failure: MachoSliceSelectionFailure): never => {
    throw selectionError(operation, path, failure, input);
  };
  const container = await readUniversalMachoImageFromReader(source);
  if (!container.ok) return failSelection(container.error);
  const parsed = container.value;
  const steps = selectArchitectureSliceSteps(
    parsed?.header ?? null,
    architecture,
    input,
  );
  let next = steps.next();
  while (!next.done)
    next = steps.next(
      await validateUniversalMachoSliceFromReader(
        source,
        parsed!.header,
        next.value,
      ),
    );
  if (!next.value.ok) return failSelection(next.value.error);
  const { slice, limitations } = next.value.value;
  if (slice === null || parsed === null)
    return { source, fileOffset: 0, selection: null, limitations };
  const { header: fat, tableBytes } = parsed;
  const validated = await validateUniversalMachoSliceFromReader(
    source,
    fat,
    slice,
  );
  if (!validated.ok) return failSelection(validated.error);
  return {
    source: sliceByteSource(source, slice.offset, slice.size),
    fileOffset: slice.offset,
    selection: fatSliceIdentity(slice, tableBytes),
    limitations,
  };
};

export const requireSelectedNativeImage = (
  operation: string,
  path: string,
  bytes: Buffer,
  architecture: MachoSliceArchitecture | undefined,
  input: SliceSelectionInput = SHARED_SLICE_SELECTION_INPUT,
): SelectedNativeImage => {
  const selected = selectMachoSlice(bytes, {
    mode: "architecture",
    architecture,
    input,
  });
  if (selected.ok) return selected.value;
  throw selectionError(operation, path, selected.error, input);
};
