import { z } from "zod";

export const nativeSymbolMetadataSchema = z.object({
  primary: z.boolean(),
  dynamic: z.boolean(),
  external: z.boolean(),
  type: z.string(),
  source: z.enum(["default", "analysis", "ai", "imported", "user_defined"]),
});
export type NativeSymbolMetadata = z.infer<typeof nativeSymbolMetadataSchema>;

export const nativeSymbolOrigin = (
  symbol: NativeSymbolMetadata | null | undefined,
): "generated" | "named" | "unknown" =>
  symbol == null
    ? "unknown"
    : symbol.dynamic || symbol.source === "default"
      ? "generated"
      : "named";

export const hasStableNativeSymbol = (
  name: string,
  symbol: NativeSymbolMetadata | null | undefined,
): boolean => name.length > 0 && nativeSymbolOrigin(symbol) === "named";
