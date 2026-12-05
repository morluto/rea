// Five-state fail-closed recognition outcome for Nuitka structures,
// probed against real PE carriers: "located" carries the unique self-consistent
// bounded head interpretation; "limited"/"unsupported"/"conflict" keep the
// claims confirmed before recognition stopped. The stream and TOC
// interpretations are separate variants and never overwrite each other.

import type {
  NuitkaStreamMember,
  NuitkaArchiveMode,
} from "./NuitkaKaxKayStreamParser.js";
import type { NuitkaNameDialect } from "./NuitkaWireFormat.js";
import type { NuitkaTocEntryFacts } from "./NuitkaTocParser.js";
import type { NuitkaFormatClaim } from "./nuitkaFacts.js";

/**
 * The unique self-consistent bounded head interpretation behind a located
 * verdict for the KAX/KAY stream family. CRC field presence stays "unknown"
 * when both first-record readings parse; the full member list is
 * resolved only by the reader's load phase.
 */
export interface NuitkaLocatedStreamStructure {
  readonly layout: "kax-kay-stream";
  readonly carrier:
    | "pe-section"
    | "pe-resource"
    | "pe-certificate-overlay"
    | "elf-section"
    | "macho-section"
    | "appended-tail";
  readonly resourceId: number | null;
  readonly magic: "KAX" | "KAY";
  readonly payloadOffset: number;
  readonly payloadLength: number;
  /** PE security-directory certificate table location for a signed-image
   * overlay carrier; `null` otherwise. */
  readonly certificateTableOffset: number | null;
  /** Host header machine value (ELF `e_machine`, PE COFF `machine`),
   * recorded only; `null` where the container has no such field. */
  readonly machine: number | null;
  /** Non-fatal carrier boundary facts, e.g. an invalid certificate table
   * that forced the payload end back to the physical file end. */
  readonly carrierLimitations: readonly string[];
  /** Unique name dialect of the bounded head; never guessed from the host. */
  readonly dialect: NuitkaNameDialect;
  readonly archiveMode: NuitkaArchiveMode;
  readonly checksumLayout: "with-crc32" | "without-crc32" | "unknown";
  readonly firstRecord: NuitkaStreamMember;
  /** Fat Mach-O slice name when this structure sits in one slice; `null`
   * for a thin image and non-Mach-O carriers. */
  readonly sliceName: string | null;
  /** Structure bytes read during recognition (`metadata_read_bytes`). */
  readonly metadataBytesUsed: number;
  /** Decompressed bytes spent confirming the first record (KAY global
   * prefix / per-file first frame), charged to the reader's
   * `expanded_bytes` budget before any inventory work. */
  readonly expandedBytesUsed: number;
}

/**
 * The unique self-consistent TOC interpretation behind a located verdict.
 * All offsets are relative to the payload start; the body
 * accounting fixed the payload end exactly during recognition, and the
 * resolved entry list is reused by the reader's load phase.
 */
export interface NuitkaLocatedTocStructure {
  readonly layout: "toc";
  readonly carrier:
    | "pe-section"
    | "pe-resource"
    | "pe-certificate-overlay"
    | "elf-section"
    | "macho-section"
    | "appended-tail";
  readonly resourceId: number | null;
  readonly payloadOffset: number;
  readonly payloadLength: number;
  /** PE security-directory certificate table location for a signed-image
   * overlay carrier; `null` otherwise. */
  readonly certificateTableOffset: number | null;
  /** Host header machine value (ELF `e_machine`, PE COFF `machine`),
   * recorded only; `null` where the container has no such field. */
  readonly machine: number | null;
  /** Non-fatal carrier boundary facts, e.g. an invalid certificate table
   * that forced the payload end back to the physical file end. */
  readonly carrierLimitations: readonly string[];
  /** Fat Mach-O slice name when this structure sits in one slice; `null`
   * for a thin image and non-Mach-O carriers. */
  readonly sliceName: string | null;
  readonly tocOffset: number;
  readonly tocSize: number;
  readonly bodyOffset: number;
  /** Member bytes the body accounts for (uncompressed total or the
   * decompressed frame length). */
  readonly bodySize: number;
  /** Stored body span starting at `bodyOffset`; the stream-level frame
   * length for a zstd body. */
  readonly storedBodySize: number;
  readonly entryLayout: "toc-with-crc32" | "toc-without-crc32";
  readonly compression: "none" | "zstd";
  readonly debugPrefix: boolean;
  readonly entries: readonly NuitkaTocEntryFacts[];
  readonly metadataBytesUsed: number;
  /** Decompressed bytes spent confirming the body accounting, charged to
   * the reader's `expanded_bytes` budget. */
  readonly expandedBytesUsed: number;
}

export type NuitkaLocatedStructure =
  | NuitkaLocatedStreamStructure
  | NuitkaLocatedTocStructure
  | NuitkaLocatedMetadataStructure;

/**
 * A metadata-only module/accelerated verdict: the image carries a
 * verifiable constants blob but no onefile payload. `compileMode` follows the
 * native module shape —
 * shared library → `module`, executable → `accelerated`, unknown shape →
 * `unknown` — and never `onefile`/`standalone`. The blob facts are the
 * identified candidate only; the full chunk/module decode belongs to the
 * reader's load phase.
 */
export interface NuitkaLocatedMetadataStructure {
  readonly layout: "metadata-only";
  readonly nativeFormat: "elf" | "pe" | "mach-o";
  readonly moduleShape: "shared-library" | "executable" | "unknown";
  readonly compileMode: "module" | "accelerated" | "unknown";
  readonly constantsBlobSource: "pe-resource-3" | "headerless-incbin";
  readonly constantsBlobOffset: number;
  readonly constantsBlobSize: number;
  readonly protection: "open-source" | "commercial-data-hiding" | "unknown";
  readonly limitations: readonly string[];
  /** Whole-image metadata read charged to `metadata_read_bytes`. */
  readonly metadataBytesUsed: number;
  /** No decompression happens in the metadata-only recognition. */
  readonly expandedBytesUsed: number;
}

/**
 * Recognition result for one examined artifact. "absent" means examined and
 * found without structural Nuitka evidence, never "not yet checked".
 */
export type NuitkaStructureProbe =
  | { readonly status: "absent" }
  | {
      readonly status: "located";
      readonly structure: NuitkaLocatedStructure;
      /** Every independently admitted fat-slice structure; `undefined` when
       * the container carries a single carrier. */
      readonly slices?: readonly NuitkaLocatedStructure[];
      /** The confirmed carrier claim that established the located verdict. */
      readonly claim: NuitkaFormatClaim;
    }
  | {
      readonly status: "limited";
      /** Reader limit that stopped recognition, e.g. "artifact_limits.nuitka.metadata_read_bytes". */
      readonly limit: string;
      readonly message: string;
      readonly readBytes: number;
      /** Claims confirmed before the budget stopped recognition. */
      readonly claims: readonly NuitkaFormatClaim[];
      /** True when the file size alone decided the verdict: no byte of the
       * image was examined, so the verdict says nothing about how much of
       * the artifact was inventoried. */
      readonly sizeGated?: true;
    }
  | {
      readonly status: "unsupported";
      /** Confirmed Nuitka carrier or module metadata features the layout table cannot decode uniquely. */
      readonly message: string;
      readonly claims: readonly NuitkaFormatClaim[];
    }
  | {
      readonly status: "conflict";
      /** Self-consistent candidates; recognition never picks one by score. */
      readonly candidates: readonly NuitkaFormatClaim[];
      readonly message: string;
    };
