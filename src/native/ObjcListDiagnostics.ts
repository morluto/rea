import { sha256Hex } from "../kernel/sha256Hex.js";
import { ellipsisExcerpt, quotedExcerpt } from "../domain/excerpt.js";

// Bound diagnostic retention while reading list entries. Symbol identity never
// uses the display excerpt, and diagnostic exhaustion does not stop entry reads.
const DIAGNOSTIC_SOURCE_UNITS = 256;
const LIST_DIAGNOSTIC_UNITS = 8192;

/** File-controlled text cut to the diagnostic display bound. */
export const diagnosticExcerpt = (text: string) =>
  ellipsisExcerpt(text, DIAGNOSTIC_SOURCE_UNITS);

/**
 * Diagnostics of one Objective-C list, bounded in total size. Slots bound to
 * the same symbol share one entry that names the symbol once.
 */
export const createObjcListDiagnostics = (input: {
  readonly bindingLabel: (quotedSymbol: string) => string;
  readonly omitted: string;
}) => {
  type BindingDiagnostic = { label: string; slots: string[] };
  const bindings = new Map<string, BindingDiagnostic>();
  const diagnostics: (string | BindingDiagnostic)[] = [];
  let units = 0;
  let omitted = false;
  const reserve = (length: number): boolean => {
    if (omitted) return false;
    if (units + length > LIST_DIAGNOSTIC_UNITS - input.omitted.length) {
      omitted = true;
      return false;
    }
    units += length;
    return true;
  };
  const separatorLength = () => (diagnostics.length === 0 ? 0 : 2);
  return {
    note(prefix: string, reason: string, suffix = ""): void {
      if (omitted) return;
      const text = prefix + diagnosticExcerpt(reason) + suffix;
      if (reserve(separatorLength() + text.length)) diagnostics.push(text);
    },
    /** `readSymbol` is not called once diagnostics are omitted. */
    noteBinding(slot: bigint, readSymbol: () => string): void {
      if (omitted) return;
      const symbol = readSymbol();
      const key =
        symbol.length <= DIAGNOSTIC_SOURCE_UNITS
          ? `text:${symbol}`
          : `sha256:${sha256Hex(symbol, "utf16le")}`;
      const address = `0x${slot.toString(16)}`;
      const existing = bindings.get(key);
      if (existing !== undefined) {
        if (reserve(2 + address.length)) existing.slots.push(address);
        return;
      }
      const label = input.bindingLabel(
        quotedExcerpt(symbol, DIAGNOSTIC_SOURCE_UNITS),
      );
      if (!reserve(separatorLength() + label.length + address.length)) return;
      const diagnostic = { label, slots: [address] };
      diagnostics.push(diagnostic);
      bindings.set(key, diagnostic);
    },
    /** The joined diagnostics, or null when nothing was noted. */
    text(): string | null {
      if (diagnostics.length === 0 && !omitted) return null;
      return (
        diagnostics
          .map((item) =>
            typeof item === "string"
              ? item
              : item.label + item.slots.join(", "),
          )
          .join("; ") + (omitted ? input.omitted : "")
      );
    },
  };
};
