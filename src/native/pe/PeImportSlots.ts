import {
  BinaryFormatFailure,
  BinaryResourceFailure,
} from "../../domain/binaryContainer.js";
import type { PrefixedByteSource } from "../../domain/byteSource.js";
import { hexLiteral as hex } from "../../domain/hexLiteral.js";
import type { PeImportTarget } from "../../domain/native/mfcClasses.js";
import {
  inspectPeImportsInputSchema,
  PE_IMPORT_BUDGETS,
  type PeImports,
} from "../../domain/native/peImports.js";
import { parsePeImportsFromHandle } from "./PeImportParser.js";
import { fitsPeRvaSpan } from "./PeRvaSpans.js";

type ImportedFunction = Omit<PeImportTarget, "kind" | "iat_rva">;

export interface PeImportSlots {
  readonly complete: boolean;
  readonly slots: ReadonlyMap<number, ImportedFunction>;
}

export const NO_PE_IMPORTS: PeImportSlots = {
  complete: true,
  slots: new Map(),
};

export const isPeImportSlot = (
  { complete, slots }: PeImportSlots,
  rva: number,
): boolean => slots.has(rva) || (!complete && fitsPeRvaSpan(rva, 1));

export const peImportTarget = (
  { slots }: PeImportSlots,
  iatRva: number,
): PeImportTarget => ({
  kind: "import",
  iat_rva: hex(iatRva),
  ...(slots.get(iatRva) ?? { module: null, name: null, ordinal: null }),
});

export const readPeImportSlots = async (
  source: PrefixedByteSource,
  artifact: PeImports["artifact"],
  signal: AbortSignal | undefined,
): Promise<PeImportSlots> => {
  const slots = new Map<number, ImportedFunction>();
  try {
    const report = await parsePeImportsFromHandle(
      source,
      artifact,
      inspectPeImportsInputSchema.parse({
        path: artifact.path,
        max_dlls: PE_IMPORT_BUDGETS.max_dlls.maximum,
        max_functions: PE_IMPORT_BUDGETS.max_functions.maximum,
      }),
      signal,
    );
    for (const { name: module, functions } of [
      ...report.imports,
      ...report.delay_imports,
    ])
      for (const { iat_rva: iatRva, name, ordinal } of functions)
        slots.set(iatRva, { module, name, ordinal });
    return { complete: report.coverage.status === "complete", slots };
  } catch (cause) {
    if (
      cause instanceof BinaryFormatFailure ||
      cause instanceof BinaryResourceFailure
    )
      return { complete: false, slots };
    throw cause;
  }
};
