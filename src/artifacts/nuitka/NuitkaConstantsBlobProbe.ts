/** Constants blob identification contract. The locator produces these
 * facts; later decode/projection stages consume them. Identification
 * validates the header/anchor and walks the chunk records to fix the
 * blob boundary — the CRC check and the chunk-stream decode belong to
 * the module decoder. A located blob with a non-open-source protection
 * never publishes content and is never decrypted.
 */

export type NuitkaConstantsBlobProtection =
  | "open-source"
  | "commercial-data-hiding"
  | "unknown";

/** One identified constants blob span. Offsets are absolute file offsets;
 * `blobEnd` is the exclusive carve boundary the identification fixed: the
 * resource end for `pe-resource-3`, the end of the last chunk record for
 * headerless incbin, because Nuitka writes no terminator. */
export interface NuitkaLocatedConstantsBlob {
  readonly kind: "located";
  readonly source: "pe-resource-3" | "headerless-incbin";
  /** Legacy `[crc32][size]` header offset; `null` for headerless incbin. */
  readonly headerOffset: number | null;
  /** First chunk record start (the anchor itself for headerless incbin). */
  readonly blobOffset: number;
  readonly blobEnd: number;
  readonly declaredSize: number | null;
  readonly declaredCrc32: number | null;
  /** CRC32 of the actual bounded body vs the declared value; `null` when
   * no header declares one (headerless incbin) or it was not computed. */
  readonly crcMatches: boolean | null;
  /** Declared size vs the owning resource span; only meaningful for
   * `pe-resource-3` (always `false` for headerless incbin). */
  readonly headerLengthMatches: boolean;
  /** First chunk name: `.bytecode` for headerless incbin, the chunk that
   * sorts first; `""` when no valid name can be read. */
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
