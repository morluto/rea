import type { z } from "zod";
import type { addressedValueSchema } from "./nativeInventory.js";
import { compareUnicodeCodePoints } from "../unicodeCodePointOrder.js";

type NameRow = z.infer<typeof addressedValueSchema>;

export type NativeSymbolMatch = "exact_name" | "import_name" | "import_slot";

export interface NativeSymbolCandidate {
  readonly address: string;
  readonly name: string;
}

export type NativeSymbolSelection =
  | {
      readonly status: "resolved";
      readonly address: string;
      readonly name: string;
      readonly match: NativeSymbolMatch;
    }
  | {
      readonly status: "ambiguous";
      readonly match: NativeSymbolMatch;
      readonly candidates: readonly NativeSymbolCandidate[];
    }
  | {
      readonly status: "unresolved";
      readonly candidates: readonly NativeSymbolCandidate[];
    };

const QUALIFIER = "::";

const libraryQualified = (
  value: string,
): { readonly library: string; readonly name: string } | undefined => {
  const index = value.indexOf(QUALIFIER);
  return index <= 0 || index + QUALIFIER.length >= value.length
    ? undefined
    : {
        library: value.slice(0, index),
        name: value.slice(index + QUALIFIER.length),
      };
};

const select = (
  matches: readonly NameRow[],
  match: NativeSymbolMatch,
): NativeSymbolSelection | undefined => {
  const byAddress = new Map<string, string>();
  const hasSlot = matches.some((row) => row.import_role === "slot");
  for (const row of matches) {
    if (hasSlot && row.import_role === "placeholder") continue;
    if (!byAddress.has(row.address)) byAddress.set(row.address, row.value);
  }
  if (byAddress.size === 0) return undefined;
  const candidates = [...byAddress]
    .map(([address, name]) => ({ address, name }))
    .sort((left, right) =>
      compareUnicodeCodePoints(left.address, right.address),
    );
  return candidates.length === 1
    ? {
        status: "resolved",
        ...candidates[0]!,
        match: hasSlot ? "import_slot" : match,
      }
    : { status: "ambiguous", match, candidates };
};

export const selectNativeSymbol = (
  rows: readonly NameRow[],
  selector: string,
): NativeSymbolSelection => {
  const exact = select(
    rows.filter((row) => row.value === selector),
    "exact_name",
  );
  if (exact !== undefined) return exact;
  const qualified = libraryQualified(selector);
  const imported = select(
    rows.filter((row) => {
      if (row.symbol?.external !== true) return false;
      const reported = libraryQualified(row.value);
      if (reported === undefined) return false;
      return qualified === undefined
        ? reported.name === selector
        : reported.name === qualified.name &&
            reported.library.toUpperCase() === qualified.library.toUpperCase();
    }),
    "import_name",
  );
  if (imported !== undefined) return imported;
  if (qualified === undefined) return { status: "unresolved", candidates: [] };
  const candidates = new Map<string, string>();
  for (const row of rows)
    if (row.value === qualified.name && !candidates.has(row.address))
      candidates.set(row.address, row.value);
  return {
    status: "unresolved",
    candidates: [...candidates]
      .map(([address, name]) => ({ address, name }))
      .sort((left, right) =>
        compareUnicodeCodePoints(left.address, right.address),
      ),
  };
};
