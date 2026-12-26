import type { GatedFeature } from "../domain/wasm/wasmComponent.js";
import type { TypeScope } from "../domain/wasm/wasmComponentTypes.js";
import type { WasmComponentReader } from "./WasmComponentReader.js";

export const MAX_TYPE_SCOPE_DEPTH = 32;

export interface TypeDecodeContext {
  readonly scopes: TypeScope[];
  readonly features: Set<GatedFeature>;
  readonly depth: number;
}

export const optional = <T>(
  reader: WasmComponentReader,
  context: string,
  decode: () => T,
): T | null => {
  const at = reader.offset;
  const present = reader.byte(context);
  if (present === 0x00) return null;
  if (present === 0x01) return decode();
  throw reader.malformed(`Invalid optional marker in ${context}`, at);
};

export const vector = <T>(
  reader: WasmComponentReader,
  context: string,
  decode: () => T,
): T[] => {
  const count = reader.count(context);
  const values: T[] = [];
  for (let index = 0; index < count; index += 1) values.push(decode());
  return values;
};

export const decodeTypeAtomically = <T>(
  context: TypeDecodeContext,
  decode: () => T,
): T => {
  const registered = context.scopes.length;
  try {
    return decode();
  } catch (cause: unknown) {
    context.scopes.length = registered;
    throw cause;
  }
};

export const openScope = (
  reader: WasmComponentReader,
  context: TypeDecodeContext,
  kind: TypeScope["kind"],
  start: number,
): { scope: TypeScope; nested: TypeDecodeContext } => {
  if (context.depth >= MAX_TYPE_SCOPE_DEPTH)
    throw reader.unsupported(
      `Type nesting exceeds ${String(MAX_TYPE_SCOPE_DEPTH)} scopes`,
      start,
    );
  const scope: TypeScope = {
    scope: context.scopes.length,
    kind,
    range: { start, end: start },
    declarations: [],
  };
  context.scopes.push(scope);
  return { scope, nested: { ...context, depth: context.depth + 1 } };
};
