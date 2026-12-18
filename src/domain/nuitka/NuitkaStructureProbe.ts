import type {
  NuitkaStreamMember,
  NuitkaArchiveMode,
} from "./NuitkaKaxKayStreamParser.js";
import type { NuitkaNameDialect } from "./NuitkaWireFormat.js";
import type { NuitkaTocEntryFacts } from "./NuitkaTocParser.js";
import type { NuitkaFormatClaim } from "./nuitkaFacts.js";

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
  readonly certificateTableOffset: number | null;
  readonly machine: number | null;
  readonly carrierLimitations: readonly string[];
  readonly dialect: NuitkaNameDialect;
  readonly archiveMode: NuitkaArchiveMode;
  readonly checksumLayout: "with-crc32" | "without-crc32" | "unknown";
  readonly firstRecord: NuitkaStreamMember;
  readonly sliceName: string | null;
  readonly metadataBytesUsed: number;
  readonly expandedBytesUsed: number;
}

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
  readonly certificateTableOffset: number | null;
  readonly machine: number | null;
  readonly carrierLimitations: readonly string[];
  readonly sliceName: string | null;
  readonly tocOffset: number;
  readonly tocSize: number;
  readonly bodyOffset: number;
  readonly bodySize: number;
  readonly storedBodySize: number;
  readonly entryLayout: "toc-with-crc32" | "toc-without-crc32";
  readonly compression: "none" | "zstd";
  readonly debugPrefix: boolean;
  readonly entries: readonly NuitkaTocEntryFacts[];
  readonly metadataBytesUsed: number;
  readonly expandedBytesUsed: number;
}

export type NuitkaLocatedStructure =
  | NuitkaLocatedStreamStructure
  | NuitkaLocatedTocStructure
  | NuitkaLocatedMetadataStructure;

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
  readonly metadataBytesUsed: number;
  readonly expandedBytesUsed: number;
}

export type NuitkaStructureProbe =
  | { readonly status: "absent" }
  | {
      readonly status: "located";
      readonly structure: NuitkaLocatedStructure;
      readonly slices?: readonly NuitkaLocatedStructure[];
      readonly claim: NuitkaFormatClaim;
    }
  | {
      readonly status: "limited";
      readonly limit: string;
      readonly message: string;
      readonly readBytes: number;
      readonly claims: readonly NuitkaFormatClaim[];
      readonly sizeGated?: true;
    }
  | {
      readonly status: "unsupported";
      readonly message: string;
      readonly claims: readonly NuitkaFormatClaim[];
    }
  | {
      readonly status: "conflict";
      readonly candidates: readonly NuitkaFormatClaim[];
      readonly message: string;
    };
