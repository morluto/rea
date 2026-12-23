import type { AbcCursor } from "./swfAbcCursor.js";
import type { AbcPools } from "./swfAbc.js";
import { ScriptStop, stringValue } from "./swfActionSource.js";

export const abcDefaultValue = (
  input: AbcCursor,
  index: number,
  pools: AbcPools,
  reserve: (size: number) => void,
) => {
  const kind = input.byte();
  reserve(72);
  const entry = <T>(values: readonly T[]): T => {
    const value = values[index];
    if (value === undefined) throw new ScriptStop("malformed", input.offset);
    return value;
  };
  let source: string | null = null;
  if (index !== 0) {
    switch (kind) {
      case 1: {
        const text = entry(pools.strings);
        const bytes = Buffer.byteLength(text);
        reserve(bytes);
        source = stringValue(text).text;
        reserve(Buffer.byteLength(source) - bytes);
        break;
      }
      case 3:
      case 4:
      case 6: {
        const number = entry(
          kind === 3
            ? pools.integers
            : kind === 4
              ? pools.unsigned
              : pools.doubles,
        );
        source = Object.is(number, -0) ? "-0" : String(number);
        break;
      }
      case 10:
        source = "false";
        break;
      case 11:
        source = "true";
        break;
      case 12:
        source = "null";
        break;
      default:
        if ([5, 8, 22, 23, 24, 25, 26].includes(kind))
          entry(pools.namespaces ?? [null]);
    }
  }
  return { kind, index, source };
};
