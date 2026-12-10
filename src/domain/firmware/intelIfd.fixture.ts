import { INTEL_IFD_DESCRIPTOR_BYTES, INTEL_IFD_SIGNATURE } from "./intelIfd.js";

export interface IntelIfdFixtureRegion {
  readonly index: number;
  readonly base: number;
  readonly limit: number;
  readonly bytes?: Uint8Array;
}

export interface IntelIfdFixtureOptions {
  readonly version?: "v1" | "v2";
  readonly signatureAtZero?: boolean;
  readonly componentCount?: number;
  readonly flcomp?: number;
  readonly flill?: number;
  readonly pchStrapCount?: number;
  readonly nm?: number;
  readonly flumap1?: number;
  readonly regions?: readonly IntelIfdFixtureRegion[];
  readonly masters?: readonly number[];
  readonly vscc?: readonly { readonly jid: number; readonly vscc: number }[];
  /** Override total output image size (e.g. 4096 for descriptor-only dump, or larger for trailing bytes). */
  readonly imageSize?: number;
}

/** Build a minimal 16-byte-aligned PI UEFI Firmware Volume (`_FVH`) header block. */
export const buildSyntheticUefiFvPayload = (size = 0x2000): Buffer => {
  const buf = Buffer.alloc(size, 0xff);
  // Zero entire 0x48-byte EFI_FIRMWARE_VOLUME_HEADER (ZeroVector, ExtHeaderOffset, Reserved, block map terminator).
  buf.fill(0, 0, 0x48);
  // FileSystemGuid: EFI_FIRMWARE_FILE_SYSTEM2_GUID (8c8ce578-8a3d-4f1c-9935-896185c32dd3)
  Buffer.from("78e58c8c3d8a1c4f9935896185c32dd3", "hex").copy(buf, 16);
  // FvLength (uint64 LE at 0x20)
  buf.writeBigUInt64LE(BigInt(size), 0x20);
  // Signature "_FVH" at 0x28
  buf.write("_FVH", 0x28, "ascii");
  // Attributes at 0x2c
  buf.writeUInt32LE(0x0004_feff, 0x2c);
  // HeaderLength = 0x48 at 0x30
  buf.writeUInt16LE(0x48, 0x30);
  // Revision = 2 at 0x37
  buf[0x37] = 2;
  // Block map entry 0: numBlocks = size / 0x1000, blockLength = 0x1000 at 0x38
  buf.writeUInt32LE(Math.max(1, Math.floor(size / 0x1000)), 0x38);
  buf.writeUInt32LE(0x1000, 0x3c);
  // Block map terminator (0, 0) at 0x40..0x47
  buf.writeUInt32LE(0, 0x40);
  buf.writeUInt32LE(0, 0x44);
  // Header checksum (uint16 LE at 0x32 so 16-bit sum of header === 0)
  buf.writeUInt16LE(0, 0x32);
  let sum = 0;
  for (let off = 0; off < 0x48; off += 2) {
    sum = (sum + buf.readUInt16LE(off)) & 0xffff;
  }
  buf.writeUInt16LE((0x10000 - sum) & 0xffff, 0x32);
  return buf;
};

/** Build a minimal Intel ME `$FPT` partition header block. */
export const buildSyntheticIntelMePayload = (size = 0x2000): Buffer => {
  const buf = Buffer.alloc(size, 0xff);
  buf.write("$FPT", 0x10, "ascii");
  buf.writeUInt32LE(2, 0x14); // count
  buf[0x18] = 0x20; // header_version
  buf[0x19] = 0x10; // entry_version
  buf[0x1a] = 0x30; // length
  return buf;
};

/** Build a minimal Coreboot FMAP/LARCHIVE BIOS payload stub. */
export const buildSyntheticCorebootBiosPayload = (size = 0x2000): Buffer => {
  const buf = Buffer.alloc(size, 0xff);
  buf.write("__FMAP__", 0x00, "ascii");
  buf[8] = 1;
  buf[9] = 1;
  buf.write("LARCHIVE", 0x100, "ascii");
  return buf;
};

/** Build a synthetic Intel SPI Flash Descriptor (IFD v1 or v2) image. */
export const buildIntelIfdImage = (
  options: IntelIfdFixtureOptions = {},
): Buffer => {
  const version = options.version ?? "v2";
  const sigOff = options.signatureAtZero === true ? 0x00 : 0x10;
  const regions: readonly IntelIfdFixtureRegion[] = options.regions ?? [
    { index: 0, base: 0x0000, limit: 0x0fff },
    {
      index: 2,
      base: 0x1000,
      limit: 0x2fff,
      bytes: buildSyntheticIntelMePayload(0x2000),
    },
    {
      index: 1,
      base: 0x3000,
      limit: 0x4fff,
      bytes: buildSyntheticUefiFvPayload(0x2000),
    },
  ];

  let computedEnd = INTEL_IFD_DESCRIPTOR_BYTES;
  for (const r of regions) {
    if (r.limit >= r.base && r.limit + 1 > computedEnd) {
      computedEnd = r.limit + 1;
    }
  }
  const totalSize = options.imageSize ?? computedEnd;
  const img = Buffer.alloc(totalSize, 0xff);

  // Write FDBAR signature and FLMAP0..2.
  img.writeUInt32LE(INTEL_IFD_SIGNATURE, sigOff);
  const fcba = 0x30;
  const frba = 0x40;
  const fmba = version === "v2" ? 0x80 : 0x60;
  const fpsba = 0x100;
  const fmsba = 0x200;
  const nc = Math.max(1, Math.min(4, options.componentCount ?? 1));
  const nr = version === "v2" ? 0 : 2;
  const psl = options.pchStrapCount ?? (version === "v2" ? 70 : 18);
  const nm = options.nm ?? 2;

  const flmap0 =
    ((fcba >>> 4) & 0xff) |
    (((nc - 1) & 0x3) << 8) |
    (((frba >>> 4) & 0xff) << 16) |
    ((nr & 0x7) << 24);
  const flmap1 =
    ((fmba >>> 4) & 0xff) |
    ((nm & 0x7) << 8) |
    (((fpsba >>> 4) & 0xff) << 16) |
    ((psl & 0xff) << 24);
  const flmap2 = ((fmsba >>> 4) & 0xff) | (0x01 << 8) | (0x21 << 16);

  img.writeUInt32LE(flmap0 >>> 0, sigOff + 4);
  img.writeUInt32LE(flmap1 >>> 0, sigOff + 8);
  img.writeUInt32LE(flmap2 >>> 0, sigOff + 12);

  // FCBA: FLCOMP + FLILL + FLPB
  const defaultFlcomp = version === "v2" ? 0x649c_00f5 : 0x4930_0024;
  img.writeUInt32LE((options.flcomp ?? defaultFlcomp) >>> 0, fcba);
  img.writeUInt32LE((options.flill ?? 0x0000_0000) >>> 0, fcba + 4);
  img.writeUInt32LE(0x0000_0000, fcba + 8);

  // FRBA: fill unused slots, then write declared regions.
  const slotCount = version === "v2" ? 16 : 8;
  const unusedWord = version === "v2" ? 0x0000_7fff : 0x0000_1fff;
  for (let i = 0; i < slotCount; i++) {
    img.writeUInt32LE(unusedWord, frba + i * 4);
  }
  const baseMask = version === "v2" ? 0x7fff : 0x0fff;
  for (const r of regions) {
    const flreg =
      (((r.base >>> 12) & baseMask) | (((r.limit >>> 12) & baseMask) << 16)) >>>
      0;
    img.writeUInt32LE(flreg, frba + r.index * 4);
    if (r.bytes !== undefined && r.base < totalSize) {
      const copyLen = Math.min(r.bytes.length, totalSize - r.base);
      Buffer.from(r.bytes).copy(img, r.base, 0, copyLen);
    }
  }

  // FMBA: default locked Host CPU/BIOS (FLMSTR1), Intel ME (FLMSTR2), GbE (FLMSTR3), EC (FLMSTR5 on v2).
  const defaultMasters =
    version === "v2"
      ? [
          0x0020_0300, // Host/BIOS: wr={bios(1)}, rd={fd(0), bios(1)} -> descriptor locked, ME not host-readable
          0x0040_0500, // Intel ME:  wr={me(2)}, rd={fd(0), me(2)}
          0x0080_0800, // GbE:       wr={gbe(3)}, rd={gbe(3)}
          0xffff_ffff, // DevExp unused
          0x1001_0000, // EC:        wr={ec(8)}, rd={ec(8)}
        ]
      : [
          0x0a0b_0000, // Host/BIOS: wr={bios(1), gbe(3)}, rd={fd(0), bios(1), gbe(3)}, req=0x0000
          0x0c0d_0000, // Intel ME:  wr={me(2), gbe(3)}, rd={fd(0), me(2), gbe(3)}, req=0x0000
          0x0808_0118, // GbE:       wr={gbe(3)}, rd={gbe(3)}, req=0x0118
        ];
  const masters = options.masters ?? defaultMasters;
  for (let i = 0; i < masters.length; i++) {
    img.writeUInt32LE(masters[i]! >>> 0, fmba + i * 4);
  }

  // Optional ME VSCC table + FLUMAP1 at 0xEFC.
  if (
    options.vscc !== undefined &&
    options.vscc.length > 0 &&
    totalSize >= INTEL_IFD_DESCRIPTOR_BYTES
  ) {
    const vtba =
      options.flumap1 !== undefined ? (options.flumap1 & 0xff) << 4 : 0xe80;
    const vtl =
      options.flumap1 !== undefined
        ? (options.flumap1 >>> 8) & 0xff
        : options.vscc.length * 2;
    img.writeUInt32LE(
      (options.flumap1 ?? ((vtba >>> 4) & 0xff) | ((vtl & 0xff) << 8)) >>> 0,
      0xefc,
    );
    for (let i = 0; i < options.vscc.length; i++) {
      const off = vtba + i * 8;
      if (off + 8 > 0xefc) break;
      img.writeUInt32LE(options.vscc[i]!.jid >>> 0, off);
      img.writeUInt32LE(options.vscc[i]!.vscc >>> 0, off + 4);
    }
  } else if (
    options.flumap1 !== undefined &&
    totalSize >= INTEL_IFD_DESCRIPTOR_BYTES
  ) {
    img.writeUInt32LE(options.flumap1 >>> 0, 0xefc);
  }

  return img;
};
