import { describe, expect, it } from "vitest";
import {
  INTEL_IFD_DESCRIPTOR_BYTES,
  buildIntelIfdMetadata,
  hasIntelIfdSignature,
  hasIntelMeFptSignature,
  parseIntelIfd,
  probeIntelIfdBiosPayloadHint,
} from "./intelIfd.js";
import {
  buildIntelIfdImage,
  buildSyntheticCorebootBiosPayload,
  buildSyntheticIntelMePayload,
  buildSyntheticUefiFvPayload,
} from "./intelIfd.fixture.js";

describe("Intel SPI Flash Descriptor (IFD) parser", () => {
  it("recognizes ICH8+/PCH (offset 0x10) and ICH7 (offset 0x00) descriptors and rejects unrelated bytes", () => {
    expect(hasIntelIfdSignature(buildIntelIfdImage({ version: "v2" }))).toBe(
      true,
    );
    expect(
      hasIntelIfdSignature(
        buildIntelIfdImage({ version: "v1", signatureAtZero: true }),
      ),
    ).toBe(true);
    expect(hasIntelIfdSignature(Buffer.from("\x7fELF\x02\x01\x01\x00"))).toBe(
      false,
    );
    // Bare 0x0FF0A55A at offset 0 without plausible FLMAP0 pointers is rejected.
    const stray = Buffer.alloc(64, 0x00);
    stray.writeUInt32LE(0x0ff0a55a, 0);
    expect(hasIntelIfdSignature(stray)).toBe(false);
  });

  it("decodes IFD v2 regions, 15-bit large addresses, FLCOMP densities, FLMSTR permissions, and VSCC entries", () => {
    const img = buildIntelIfdImage({
      version: "v2",
      flcomp: 0x649c_00f6, // 32 MiB chip 1, unused chip 2
      masters: [
        0x0020_0300, // Host/BIOS: wr={bios}, rd={fd, bios}
        0x0040_0588, // Intel ME:  wr={me, ptt}, rd={fd, me, ptt} (ext bits 3+7!)
        0x0080_0800, // GbE:       wr={gbe}, rd={gbe}
        0xffff_ffff,
        0x1001_0000, // EC:        wr={ec}, rd={ec}
      ],
      regions: [
        { index: 0, base: 0x0000, limit: 0x0fff },
        { index: 2, base: 0x1000, limit: 0x2fff },
        { index: 1, base: 0x3000, limit: 0x4fff },
        { index: 8, base: 0x5000, limit: 0x5fff },
        { index: 15, base: 0x6000, limit: 0x6fff },
      ],
      vscc: [{ jid: 0x0018_40ef, vscc: 0x2005_2005 }],
    });

    const parsed = parseIntelIfd(
      img.subarray(0, INTEL_IFD_DESCRIPTOR_BYTES),
      img.length,
    );
    expect(parsed.ok).toBe(true);
    if (!parsed.ok) return;

    expect(parsed.value.ifdVersion).toBe("v2");
    expect(parsed.value.regionSlotCount).toBe(16);
    expect(parsed.value.componentDensitiesBytes).toEqual([32 * 1024 * 1024]);
    expect(parsed.value.regions.map((r) => r.regionType)).toEqual([
      "flash-descriptor",
      "bios",
      "intel-me",
      "ec",
      "ptt",
    ]);
    expect(parsed.value.vsccEntries).toEqual([
      {
        jid_raw: 0x0018_40ef,
        vscc_raw: 0x2005_2005,
        vendor_id: "0xef",
        device_id: "0x1840",
      },
    ]);

    const meMaster = parsed.value.masters.find((m) => m.role === "intel-me");
    expect(meMaster?.read_regions).toEqual([
      "flash-descriptor",
      "intel-me",
      "ptt",
    ]);
    expect(meMaster?.write_regions).toEqual(["intel-me", "ptt"]);

    const meta = buildIntelIfdMetadata(parsed.value, "uefi", true);
    expect(meta.security).toEqual({
      descriptor_locked: true,
      me_region_host_readable: false,
      me_region_host_writable: false,
      me_can_write_bios: false,
      bios_region_payload_hint: "uefi",
      me_fpt_signature_present: true,
    });
  });

  it("decodes IFD v1 (8-region, 8-bit FLMSTR + Requester ID, unlocked descriptor detection)", () => {
    const img = buildIntelIfdImage({
      version: "v1",
      componentCount: 2,
      flcomp: 0x4930_0024, // 8 MiB + 8 MiB
      masters: [
        0xffff_0000, // Host/BIOS completely unlocked!
        0x0e0f_0000, // ME can write BIOS + ME + GbE!
        0x0808_0118, // GbE req=0x0118
      ],
    });
    const parsed = parseIntelIfd(
      img.subarray(0, INTEL_IFD_DESCRIPTOR_BYTES),
      img.length,
    );
    expect(parsed.ok).toBe(true);
    if (!parsed.ok) return;

    expect(parsed.value.ifdVersion).toBe("v1");
    expect(parsed.value.regionSlotCount).toBe(8);
    expect(parsed.value.componentDensitiesBytes).toEqual([
      8 * 1024 * 1024,
      8 * 1024 * 1024,
    ]);
    const gbeMaster = parsed.value.masters.find((m) => m.role === "gbe");
    expect(gbeMaster?.requester_id).toBe(0x0118);

    const meta = buildIntelIfdMetadata(parsed.value, "coreboot-cbfs", false);
    expect(meta.security.descriptor_locked).toBe(false);
    expect(meta.security.me_region_host_readable).toBe(true);
    expect(meta.security.me_region_host_writable).toBe(true);
    expect(meta.security.me_can_write_bios).toBe(true);
  });

  it("does not misclassify a padded IFD v1 descriptor (FRBA=0x40, FMBA=0x80) as locked v2", () => {
    // v1 descriptor with 64-byte gap between FRBA=0x40 and FMBA=0x80 (16 inferred slots,
    // slots 5..15 filled with 0xFFFFFFFF padding) and unlocked Host FLMSTR1 = 0x01010000.
    const img = buildIntelIfdImage({
      version: "v1",
      componentCount: 1,
      flcomp: 0x0000_0004, // v1 8 MiB chip 1, bits [7:4] = 0
      masters: [
        0x0101_0000, // v1 Host: rd={fd}, wr={fd} (descriptor writable / unlocked!)
        0x0405_0000, // v1 ME:   rd={fd, me}, wr={me}
        0x0808_0118, // v1 GbE
      ],
    });
    // Relocate FMBA from 0x60 -> 0x80 and copy the 3 v1 FLMSTR dwords, leaving 0xFF padding in 0x54..0x7F.
    const flmap1 = img.readUInt32LE(0x18);
    img.writeUInt32LE((flmap1 & 0xffff_ff00) | 0x08, 0x18); // FMBA = 0x80
    img.copy(img, 0x80, 0x60, 0x6c);
    img.fill(0xff, 0x54, 0x80);

    const parsed = parseIntelIfd(
      img.subarray(0, INTEL_IFD_DESCRIPTOR_BYTES),
      img.length,
    );
    expect(parsed.ok).toBe(true);
    if (!parsed.ok) return;
    expect(parsed.value.ifdVersion).toBe("v1");
    const meta = buildIntelIfdMetadata(parsed.value, "unknown", false);
    expect(meta.security.descriptor_locked).toBe(false);
  });

  it("retains partial facts with unknown coverage for descriptor-only dumps, overlaps, and trailing bytes", () => {
    const descOnly = buildIntelIfdImage({
      version: "v2",
      imageSize: INTEL_IFD_DESCRIPTOR_BYTES,
    });
    const parsedDesc = parseIntelIfd(descOnly, descOnly.length);
    expect(parsedDesc.ok).toBe(true);
    if (!parsedDesc.ok) return;
    expect(parsedDesc.value.coverageUnknown).toBe(true);
    expect(
      parsedDesc.value.regions
        .filter((r) => r.presentInFile)
        .map((r) => r.regionType),
    ).toEqual(["flash-descriptor"]);
    expect(
      parsedDesc.value.regions.filter((r) => !r.presentInFile).length,
    ).toBe(2);

    const overlapping = buildIntelIfdImage({
      version: "v2",
      regions: [
        { index: 0, base: 0x0000, limit: 0x0fff },
        { index: 1, base: 0x1000, limit: 0x3fff },
        { index: 2, base: 0x2000, limit: 0x4fff },
      ],
      imageSize: 0x6000, // also has trailing bytes past 0x4fff
    });
    const parsedOverlap = parseIntelIfd(
      overlapping.subarray(0, INTEL_IFD_DESCRIPTOR_BYTES),
      overlapping.length,
    );
    expect(parsedOverlap.ok).toBe(true);
    if (!parsedOverlap.ok) return;
    expect(parsedOverlap.value.overlappingRegionPairs).toBe(1);
    expect(parsedOverlap.value.coverageUnknown).toBe(true);
  });

  it("decodes 0xffffffff (fully unlocked) and 0x00000000 (no grants) FLMSTR registers on supported masters without dropping them", () => {
    const img = buildIntelIfdImage({
      version: "v2",
      nm: 6,
      masters: [
        0xffff_ffff, // Host/BIOS: fully unlocked (all 16 regions R/W, e.g. ifdtool -u)
        0x0000_0000, // Intel ME: all grants revoked
        0x0080_0800, // GbE
        0xffff_ffff, // DevExp (declared by nm=6)
        0x0000_0000, // EC: all grants revoked
        0x4004_0000, // IE (declared by nm=6)
      ],
    });
    const parsed = parseIntelIfd(
      img.subarray(0, INTEL_IFD_DESCRIPTOR_BYTES),
      img.length,
    );
    expect(parsed.ok).toBe(true);
    if (!parsed.ok) return;

    expect(parsed.value.masters).toHaveLength(6);
    const host = parsed.value.masters.find((m) => m.role === "host-bios");
    const me = parsed.value.masters.find((m) => m.role === "intel-me");
    const ec = parsed.value.masters.find((m) => m.role === "ec");
    expect(host?.flmstr_raw).toBe(0xffff_ffff);
    expect(host?.read_regions).toHaveLength(16);
    expect(host?.write_regions).toHaveLength(16);
    expect(me?.flmstr_raw).toBe(0x0000_0000);
    expect(me?.read_regions).toEqual([]);
    expect(me?.write_regions).toEqual([]);
    expect(ec?.flmstr_raw).toBe(0x0000_0000);

    const meta = buildIntelIfdMetadata(parsed.value, "unknown", false);
    expect(meta.security.descriptor_locked).toBe(false);
    expect(meta.security.me_region_host_readable).toBe(true);
    expect(meta.security.me_region_host_writable).toBe(true);
    expect(meta.security.me_can_write_bios).toBe(false);
  });

  it("preserves already-read VSCC entries and marks coverage unknown when FLUMAP1 declarations cannot be fully read", () => {
    // VTBA = 0xef0, VTL = 4 (2 entries): entry 0 at 0xef0..0xef7 fits; entry 1 crosses 0xefc.
    const crossing = buildIntelIfdImage({
      version: "v2",
      flumap1: 0x0000_04ef,
      vscc: [{ jid: 0x0018_40ef, vscc: 0x2005_2005 }],
    });
    const parsedCrossing = parseIntelIfd(
      crossing.subarray(0, INTEL_IFD_DESCRIPTOR_BYTES),
      crossing.length,
    );
    expect(parsedCrossing.ok).toBe(true);
    if (!parsedCrossing.ok) return;
    expect(parsedCrossing.value.vsccEntries).toHaveLength(1);
    expect(parsedCrossing.value.omittedVsccEntries).toBe(1);
    expect(parsedCrossing.value.coverageUnknown).toBe(true);
    expect(
      parsedCrossing.value.limitations.some((l) =>
        l.includes("extend past 0xefc"),
      ),
    ).toBe(true);

    // Out-of-bounds VTBA = 0xf00 with VTL = 4 (2 entries).
    const oob = buildIntelIfdImage({
      version: "v2",
      flumap1: 0x0000_04f0,
    });
    const parsedOob = parseIntelIfd(
      oob.subarray(0, INTEL_IFD_DESCRIPTOR_BYTES),
      oob.length,
    );
    expect(parsedOob.ok).toBe(true);
    if (!parsedOob.ok) return;
    expect(parsedOob.value.vsccEntries).toEqual([]);
    expect(parsedOob.value.omittedVsccEntries).toBe(2);
    expect(parsedOob.value.coverageUnknown).toBe(true);
    expect(
      parsedOob.value.limitations.some((l) => l.includes("out-of-bounds VTBA")),
    ).toBe(true);

    // Odd VTL = 3 at valid VTBA = 0xe80 (1 complete entry + 1 dangling dword).
    const oddVtl = buildIntelIfdImage({
      version: "v2",
      flumap1: 0x0000_03e8,
      vscc: [{ jid: 0x0018_40ef, vscc: 0x2005_2005 }],
    });
    const parsedOdd = parseIntelIfd(
      oddVtl.subarray(0, INTEL_IFD_DESCRIPTOR_BYTES),
      oddVtl.length,
    );
    expect(parsedOdd.ok).toBe(true);
    if (!parsedOdd.ok) return;
    expect(parsedOdd.value.vsccEntries).toHaveLength(1);
    expect(parsedOdd.value.coverageUnknown).toBe(true);
    expect(
      parsedOdd.value.limitations.some((l) => l.includes("odd VTL=3")),
    ).toBe(true);
  });

  it("classifies Coreboot, erased, delegated UEFI, and Intel ME $FPT payload probes and refuses malformed/truncated descriptors", () => {
    expect(
      probeIntelIfdBiosPayloadHint(buildSyntheticUefiFvPayload(0x2000), {
        uefiAdmitted: true,
      }),
    ).toBe("uefi");
    expect(
      probeIntelIfdBiosPayloadHint(buildSyntheticUefiFvPayload(0x2000)),
    ).toBe("unknown");
    expect(
      probeIntelIfdBiosPayloadHint(buildSyntheticCorebootBiosPayload(0x2000)),
    ).toBe("coreboot-cbfs");
    expect(probeIntelIfdBiosPayloadHint(Buffer.alloc(0x1000, 0xff))).toBe(
      "empty-erased",
    );
    expect(hasIntelMeFptSignature(buildSyntheticIntelMePayload(64))).toBe(true);
    expect(hasIntelMeFptSignature(Buffer.alloc(64, 0xff))).toBe(false);

    // Truncated descriptor header.
    const full = buildIntelIfdImage();
    const trunc = parseIntelIfd(full.subarray(0, 0x34), 0x34);
    expect(trunc.ok).toBe(false);
    if (!trunc.ok) expect(trunc.error.kind).toBe("truncated");

    // Malformed FLMAP0 pointing FCBA into the FDBAR header (0x10 < 0x20).
    const bad = Buffer.from(full);
    bad.writeUInt32LE(0x0004_0001, 0x14);
    const malformed = parseIntelIfd(bad.subarray(0, 4096), bad.length);
    expect(malformed.ok).toBe(false);
    if (!malformed.ok) expect(malformed.error.kind).toBe("malformed");
  });
});
