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
  type FpgaExpansionBudget,
} from "./xilinx7Bitstream.js";

/**
 * Fixed whole-file ceiling (64 MiB), sufficient for large uncompressed 7-Series
 * bitstreams (e.g. Virtex-7 2000T at ~44 MiB) while bounding buffered memory.
 */
export const FPGA_BITSTREAM_MAX_FILE_BYTES = 64 * 1024 * 1024;

export const FPGA_BITSTREAM_INVENTORY_SCOPE =
  "FPGA bitstream inventory decodes Xilinx 7-Series (.bit/.bin) and Lattice iCE40 (.bin) configuration packet streams, security/MultiBoot registers, address-tagged fabric frame sets, and completely observed BRAM regions (RAMB18 de-swizzled data with parity stripped, and iCE40 512-byte EBR blocks). Encrypted bitstreams are reported as opaque encrypted entries and are never decrypted; partial BRAM regions and unrecognized Xilinx device IDs preserve observed raw frames without fabricating unwritten bytes. Gate-level LUT/PIP routing netlists and RAMB36 multi-tile address mapping are not reconstructed.";

/** Complete decoded FPGA bitstream image ready for artifact inventory and extraction. */
export interface FpgaBitstreamImage {
  readonly metadata: FpgaBitstreamMetadata;
  readonly regions: readonly FpgaDecodedRegion[];
  readonly limitations: readonly string[];
  readonly complete: boolean;
}

const CONFIG_JSON_ENVELOPE_RESERVE_BYTES = 512;

const createFpgaExpansionBudget = (
  limit: number,
  vendorLabel: string,
): FpgaExpansionBudget => {
  let used = 0;
  let reservedConfigBytes = 0;
  const charge = (delta: number): Result<void, RegionDecodeFailure> => {
    if (delta <= 0) return ok(undefined);
    const next = used + delta;
    if (next > limit) {
      return err({
        kind: "limit",
        boundary: "memory",
        readerLimit: {
          parameter: "artifact_limits.expanded_bytes",
          effective: limit,
          required: next,
          unit: "bytes",
        },
        message: `decoded ${vendorLabel} regions require ${String(next)} bytes, exceeding artifact_limits.expanded_bytes (${String(limit)})`,
      });
    }
    used = next;
    return ok(undefined);
  };
  return {
    limit,
    get used() {
      return used;
    },
    get reservedConfigBytes() {
      return reservedConfigBytes;
    },
    charge,
    chargeConfig: (delta: number): Result<void, RegionDecodeFailure> => {
      const res = charge(delta);
      if (res.ok && delta > 0) reservedConfigBytes += delta;
      return res;
    },
  };
};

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
  const expansionLimit =
    expandedBytes ?? artifactExpansionBudgetBytes(bytes.length);
  const budget = createFpgaExpansionBudget(
    expansionLimit,
    variant === "lattice-ice40-bin" ? "Lattice iCE40" : "FPGA bitstream",
  );
  const baseReserve = budget.chargeConfig(CONFIG_JSON_ENVELOPE_RESERVE_BYTES);
  if (!baseReserve.ok) return baseReserve;

  const parsed =
    variant === "lattice-ice40-bin"
      ? parseLatticeIce40Bitstream(bytes, budget)
      : parseXilinx7Bitstream(bytes, variant, budget);
  if (!parsed.ok) return parsed;

  // Serialize canonical register/boot/security snapshot (excluding container variant, .bit timestamps, NOPs, and CRC values).
  const configBytes = textEncoder.encode(
    `${canonicalJson(parsed.value.normalizedConfig)}\n`,
  );
  const configDelta = Math.max(
    0,
    configBytes.length - budget.reservedConfigBytes,
  );
  if (configDelta > 0) {
    const extraCharge = budget.charge(configDelta);
    if (!extraCharge.ok) return extraCharge;
  }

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
