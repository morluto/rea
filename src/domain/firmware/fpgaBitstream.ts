import { artifactExpansionBudgetBytes } from "../artifactExpansionBudget.js";
import { canonicalJson } from "../comparisonSemantics.js";
import type { FpgaBitstreamMetadata } from "../formatMetadata/fpgaBitstreamMetadata.js";
import { err, ok, type Result } from "../result.js";
import { recognizeFpgaBitstreamPrefix } from "./fpgaBitstreamRecognition.js";
import { parseLatticeIce40Bitstream } from "./latticeIce40Bitstream.js";
import {
  createBufferedRegionDecoder,
  type RegionDecodeFailure,
  type RegionDecoder,
} from "./regionDecoder.js";
import {
  parseXilinx7Bitstream,
  type FpgaDecodedRegion,
} from "./xilinx7Bitstream.js";

/**
 * Fixed whole-file ceiling (64 MiB), sufficient for large uncompressed 7-Series
 * bitstreams (e.g. Virtex-7 2000T at ~44 MiB) while bounding buffered memory.
 */
export const FPGA_BITSTREAM_MAX_FILE_BYTES = 64 * 1024 * 1024;

export const FPGA_BITSTREAM_INVENTORY_SCOPE =
  "FPGA bitstream inventory decodes Xilinx 7-Series (.bit/.bin) and Lattice iCE40 (.bin) configuration packet streams, security/MultiBoot registers, fabric frame sets, and initialized BRAM regions (RAMB18 de-swizzled data with parity stripped, and iCE40 512-byte EBR blocks). Encrypted bitstreams are reported as opaque encrypted entries and are never decrypted. Gate-level LUT/PIP routing netlists and RAMB36 multi-tile address mapping are not reconstructed.";

/** Complete decoded FPGA bitstream image ready for artifact inventory and extraction. */
export interface FpgaBitstreamImage {
  readonly metadata: FpgaBitstreamMetadata;
  readonly regions: readonly FpgaDecodedRegion[];
  readonly limitations: readonly string[];
  readonly complete: boolean;
}

const textEncoder = new TextEncoder();

/** Parse a complete FPGA bitstream buffer into metadata and extractable semantic regions. */
export const parseFpgaBitstream = (
  bytes: Uint8Array,
  expandedBytes?: number,
): Result<FpgaBitstreamImage, RegionDecodeFailure> => {
  const variant = recognizeFpgaBitstreamPrefix(bytes);
  if (variant === undefined) {
    return err({
      kind: "malformed",
      message:
        "bytes do not match a supported Xilinx 7-Series (.bit/.bin) or Lattice iCE40 (.bin) FPGA bitstream signature",
    });
  }
  const expansionBudget =
    expandedBytes ?? artifactExpansionBudgetBytes(bytes.length);

  const parsed =
    variant === "lattice-ice40-bin"
      ? parseLatticeIce40Bitstream(bytes, expansionBudget)
      : parseXilinx7Bitstream(bytes, variant, expansionBudget);
  if (!parsed.ok) return parsed;

  // Serialize canonical register/boot/security snapshot (excluding .bit timestamps, NOPs, and CRC values).
  const configBytes = textEncoder.encode(
    `${canonicalJson(parsed.value.normalizedConfig)}\n`,
  );
  const configRegion: FpgaDecodedRegion = {
    path: "config/registers.json",
    byteOffset: null,
    declaredSize: configBytes.length,
    encrypted: false,
    limitations: [],
    formatMetadata: {
      kind: "fpga-bitstream-entry",
      role: "config-registers",
      vendor: parsed.value.metadata.vendor,
      bram: null,
      has_parity_bits: false,
      parity_sha256: null,
      overwrite_count: 0,
    },
    bytes: configBytes,
  };

  return ok({
    metadata: parsed.value.metadata,
    regions: [configRegion, ...parsed.value.regions],
    limitations: parsed.value.limitations,
    complete: parsed.value.complete,
  });
};

/** Create a streaming buffered decoder for an admitted FPGA bitstream file. */
export const createFpgaBitstreamDecoder = (
  fileBytes: number,
  expandedBytes?: number,
): Result<RegionDecoder<FpgaBitstreamImage>, RegionDecodeFailure> => {
  if (
    !(
      Number.isSafeInteger(fileBytes) &&
      fileBytes >= 0 &&
      fileBytes <= FPGA_BITSTREAM_MAX_FILE_BYTES
    )
  ) {
    return err({
      kind: "limit",
      boundary: "file-size",
      message: `file is ${String(fileBytes)} bytes, exceeding the fixed ${String(FPGA_BITSTREAM_MAX_FILE_BYTES)}-byte (64 MiB) ceiling`,
    });
  }
  const expansionBudget =
    expandedBytes ?? artifactExpansionBudgetBytes(fileBytes);
  return ok(
    createBufferedRegionDecoder(fileBytes, (bytes) =>
      parseFpgaBitstream(bytes, expansionBudget),
    ),
  );
};
