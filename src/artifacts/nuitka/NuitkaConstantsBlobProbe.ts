export type NuitkaConstantsBlobProtection =
  | "open-source"
  | "commercial-data-hiding"
  | "unknown";

export interface NuitkaLocatedConstantsBlob {
  readonly kind: "located";
  readonly source: "pe-resource-3" | "headerless-incbin";
  readonly headerOffset: number | null;
  readonly blobOffset: number;
  readonly blobEnd: number;
  readonly declaredSize: number | null;
  readonly declaredCrc32: number | null;
  readonly crcMatches: boolean | null;
  readonly headerLengthMatches: boolean;
  readonly firstChunkName: string;
  readonly protection: NuitkaConstantsBlobProtection;
  readonly limitations: readonly string[];
}

export type NuitkaConstantsBlobLocation =
  | NuitkaLocatedConstantsBlob
  | { readonly kind: "absent" }
  | {
      readonly kind: "unknown";
      readonly limitations: readonly string[];
    }
  | {
      readonly kind: "format-failure";
      readonly reason: string;
      readonly limitations: readonly string[];
    };
