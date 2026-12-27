import { z } from "zod";

export const nativeSymbolMetadataSchema = z.object({
  primary: z.boolean(),
  dynamic: z.boolean(),
  external: z.boolean(),
  type: z.string(),
  source: z.enum(["default", "analysis", "ai", "imported", "user_defined"]),
  loader_role: z
    .literal("entry-point")
    .describe(
      "The provider's loader named this address after its role; the file declares no symbol with that name.",
    )
    .exactOptional(),
});
export type NativeSymbolMetadata = z.infer<typeof nativeSymbolMetadataSchema>;

export const nativeSymbolOrigin = (
  symbol: NativeSymbolMetadata | null | undefined,
): "generated" | "named" | "unknown" =>
  symbol == null
    ? "unknown"
    : symbol.dynamic ||
        symbol.source === "default" ||
        symbol.loader_role !== undefined
      ? "generated"
      : "named";

export const hasStableNativeSymbol = (
  name: string,
  symbol: NativeSymbolMetadata | null | undefined,
): boolean => name.length > 0 && nativeSymbolOrigin(symbol) === "named";
