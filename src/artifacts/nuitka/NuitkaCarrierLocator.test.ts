import { describe, expect, it } from "vitest";

import {
  appendedTailCarrier,
  bareMagicPayload,
  carrierRegionBytes,
  elfRoDataCarrier,
  fatMachoCarrier,
  kaxPayload,
  kayGlobalPayload,
  kayPerFilePayload,
  machoConstCarrier,
  multiCandidatePayload,
  peCertificateCarrier,
  peRdataCarrier,
  peResource27Carrier,
  peWithoutResources,
  tocPayload,
} from "./Nuitka.fixture.js";
import {
  locateNuitkaCarriers,
  type NuitkaCarrierCandidate,
  type NuitkaCarrierLocation,
  type NuitkaCarrierLocatorOptions,
} from "./NuitkaCarrierLocator.js";

const posix = (members: readonly { name: string; content: Buffer }[]) => ({
  dialect: "posix" as const,
  members,
});

const validKax = () =>
  kaxPayload(
    posix([dataMember("hello.bin", "bytes"), dataMember("lib", "so")]),
  );

const dataMember = (name: string, content: string) => ({
  name,
  flags: 0,
  content: Buffer.from(content, "utf8"),
});

const file = (name: string, content: string) => ({
  name,
  content: Buffer.from(content, "utf8"),
});

describe("nuitka PE carrier locator", () => {
  it("recognizes a caching KAX archive with a large member under the default allowance", async () => {
    const content = Buffer.alloc(40 * 1024 * 1024, 0x41);
    const { bytes } = peRdataCarrier(
      kaxPayload({
        dialect: "posix",
        checksums: true,
        members: [{ name: "big.bin", flags: 0, content }],
      }),
    );

    const result = await locateNuitkaCarriers(bytes);

    expect(result.status).toBe("located");
    if (result.status !== "located") return;
    expect(result.candidates).toHaveLength(1);
    expect(result.candidates[0]?.layout).toBe("kax-kay-stream");
  });

  it("does not charge incidental KAX text against member_count", async () => {
    const payload = kaxPayload({
      dialect: "posix",
      members: [
        { name: "member.bin", flags: 0, content: Buffer.from("KAX", "latin1") },
      ],
    });
    const { bytes } = peRdataCarrier(payload);

    const result = await locateNuitkaCarriers(bytes, { memberCount: 1 });

    expect(result.status).toBe("located");
    if (result.status !== "located") return;
    expect(result.candidates).toHaveLength(1);
  });

  it("bounds name scans across repeated rejected KAX sites", async () => {
    const region = Buffer.alloc(512, 0x41);
    for (let at = 0; at + 3 <= region.length; at += 4)
      region.write("KAX", at, "latin1");
    const { bytes } = peRdataCarrier(region);

    const result = await locateNuitkaCarriers(bytes, {
      metadataReadBytes: 4096,
    });

    expect(result.status).toBe("limited");
    if (result.status !== "limited") return;
    expect(result.parameter).toBe("artifact_limits.nuitka.metadata_read_bytes");
  });

  it("charges rejected TOC record walks to the shared work allowance", async () => {
    const record = Buffer.alloc(20);
    record.writeBigUInt64LE(2048n, 4);
    record.fill(0x01, 12, 19);
    const region = Buffer.alloc(record.length * 819);
    for (let at = 0; at + record.length <= region.length; at += record.length)
      record.copy(region, at);
    const { bytes } = peRdataCarrier(region);

    const result = await locateNuitkaCarriers(bytes, {
      metadataReadBytes: 20_000,
    });

    expect(result.status).toBe("limited");
    if (result.status !== "limited") return;
    expect(result.parameter).toBe("artifact_limits.nuitka.metadata_read_bytes");
  });

  it("locates a PE whose SizeOfHeaders ends before the section table", async () => {
    const { bytes, payloadOffset } = peRdataCarrier(
      validKax(),
      {},
      {
        sizeOfHeaders: 0x1af,
      },
    );

    const result = await locateNuitkaCarriers(bytes);

    expect(result.status).toBe("located");
    if (result.status !== "located") return;
    expect(result.candidates).toHaveLength(1);
    expect(result.candidates[0]?.payloadOffset).toBe(payloadOffset);
  });

  it("locates the payload inside .rdata behind other section constants", async () => {
    const leading = Buffer.alloc(64, 0xab);
    const { bytes, payloadOffset } = peRdataCarrier(validKax(), {
      before: leading,
    });

    const result = await locateNuitkaCarriers(bytes);

    expect(result.status).toBe("located");
    if (result.status !== "located") return;
    expect(result.candidates).toHaveLength(1);
    const candidate = result.candidates[0];
    expect(candidate?.carrier).toBe("pe-section");
    expect(candidate?.magic).toBe("KAX");
    expect(candidate?.payloadOffset).toBe(payloadOffset);
    expect(candidate?.resourceId).toBeNull();
  });

  it("locates the resource 27 closed carrier when the directory declares it", async () => {
    const payload = kayGlobalPayload(posix([dataMember("hello.bin", "kay")]));
    const image = peResource27Carrier(payload);

    const result = await locateNuitkaCarriers(image);

    expect(result.status).toBe("located");
    if (result.status !== "located") return;
    const candidate = result.candidates[0];
    expect(candidate?.carrier).toBe("pe-resource");
    expect(candidate?.resourceId).toBe(27);
    expect(candidate?.magic).toBe("KAY");
  });

  it("falls back to the section candidate when no type 10 resource exists", async () => {
    const native = peWithoutResources();
    const withPayload = peRdataCarrier(validKax());

    for (const image of [native, withPayload.bytes]) {
      const result = await locateNuitkaCarriers(image);
      if (image === native) {
        expect(result.status).toBe("absent");
        continue;
      }
      expect(result.status).toBe("located");
      if (result.status === "located") {
        expect(result.candidates[0]?.carrier).toBe("pe-section");
      }
    }
  });

  it("rejects a bare magic whose field stream is not self-consistent", async () => {
    const { bytes } = peRdataCarrier(bareMagicPayload(), {
      before: Buffer.alloc(32, 1),
    });

    const result = await locateNuitkaCarriers(bytes);

    expect(result.status).toBe("absent");
  });

  it("reports a conflict instead of scoring when two candidates self-consist", async () => {
    const first = validKax();
    const second = kaxPayload(posix([dataMember("other.bin", "zzz")]));
    const { bytes } = peRdataCarrier(
      carrierRegionBytes(second, {
        before: Buffer.concat([first, Buffer.alloc(8, 0xcd)]),
      }),
    );

    const result = await locateNuitkaCarriers(bytes);

    expect(result.status).toBe("conflict");
    if (result.status !== "conflict") return;
    expect(result.candidates).toHaveLength(2);
  });

  const sequentialPayloads = () => {
    const payload = (name: string) =>
      kaxPayload(posix([dataMember(name, name)]));
    return carrierRegionBytes(payload("two.bin"), {
      before: payload("one.bin"),
      after: payload("three.bin"),
    });
  };

  it("stops admitting at the second self-consistent candidate", async () => {
    const { bytes } = elfRoDataCarrier(sequentialPayloads());

    const result = await locateNuitkaCarriers(bytes);

    expect(result.status).toBe("conflict");
    if (result.status !== "conflict") return;
    expect(result.candidates).toHaveLength(2);
    expect(result.stoppedEarly).toBe(true);
    expect(result.limitations?.join(" ")).toMatch(/not examined/);
  });

  it("reports the stopped admission on a PE section carrier", async () => {
    const { bytes } = peRdataCarrier(sequentialPayloads());

    const result = await locateNuitkaCarriers(bytes);

    expect(result.status).toBe("conflict");
    if (result.status !== "conflict") return;
    expect(result.candidates).toHaveLength(2);
    expect(result.stoppedEarly).toBe(true);
    expect(result.limitations?.join(" ")).toMatch(/not examined/);
  });

  it("treats a stream inside an admitted payload as member content, not a second carrier", async () => {
    const inner = kaxPayload(posix([dataMember("inner.bin", "inner")]));
    const outer = kaxPayload(posix([{ name: "nested.bin", content: inner }]));
    const { bytes, payloadOffset } = elfRoDataCarrier(outer);

    const result = await locateNuitkaCarriers(bytes);

    expect(result.status).toBe("located");
    if (result.status !== "located") return;
    expect(result.candidates).toHaveLength(1);
    expect(result.candidates[0]?.payloadOffset).toBe(payloadOffset);
  });

  it("keeps one candidate when every member name repeats the magic", async () => {
    const record = Buffer.concat([
      Buffer.from("KAXx\0", "latin1"),
      Buffer.alloc(1),
      Buffer.alloc(8),
    ]);
    const { bytes, payloadOffset } = elfRoDataCarrier(
      Buffer.concat([...Array(5).fill(record), Buffer.alloc(1)]),
    );

    const result = await locateNuitkaCarriers(bytes);

    expect(result.status).toBe("located");
    if (result.status !== "located") return;
    expect(result.candidates).toHaveLength(1);
    expect(result.candidates[0]?.payloadOffset).toBe(payloadOffset);
  });

  it("binds recognition decompression by the caller's expanded bytes", async () => {
    const payload = kayGlobalPayload(
      posix([dataMember("hello.bin", "\0".repeat(64 * 1024))]),
    );
    const { bytes } = peRdataCarrier(payload);

    const admitted = await locateNuitkaCarriers(bytes);
    expect(admitted.status).toBe("located");

    const limited = await locateNuitkaCarriers(bytes, {
      expandedBytes: 1024,
    });
    expect(limited.status).toBe("limited");
    if (limited.status !== "limited") return;
    expect(limited.parameter).toBe("artifact_limits.nuitka.expanded_bytes");
  });

  it("stops a TOC with more members than the admitted member count", async () => {
    const toc = tocPayload({
      entries: [file("a", "x"), file("b", "y"), file("c", "z")],
    });
    const { bytes } = appendedTailCarrier(toc);

    const admitted = await locateNuitkaCarriers(bytes);
    expect(admitted.status).toBe("located");

    const limited = await locateNuitkaCarriers(bytes, { memberCount: 2 });
    expect(limited.status).toBe("limited");
    if (limited.status !== "limited") return;
    expect(limited.parameter).toBe("artifact_limits.nuitka.member_count");
  });

  it("keeps the sole self-consistent candidate next to a bare magic site", async () => {
    const { bytes } = peRdataCarrier(
      multiCandidatePayload(posix([dataMember("only.bin", "payload")])),
    );

    const result = await locateNuitkaCarriers(bytes);

    expect(result.status).toBe("located");
    if (result.status !== "located") return;
    expect(result.candidates).toHaveLength(1);
    expect(result.candidates[0]?.magic).toBe("KAX");
  });

  it("returns limited when the section scan budget is exhausted", async () => {
    const { bytes } = peRdataCarrier(validKax(), {
      before: Buffer.alloc(4096, 0x11),
      after: Buffer.alloc(4096, 0x22),
    });

    const result = await locateNuitkaCarriers(bytes, { metadataReadBytes: 64 });

    expect(result.status).toBe("limited");
    if (result.status !== "limited") return;
    expect(result.parameter).toBe("artifact_limits.nuitka.metadata_read_bytes");
    expect(result.readBytes).toBeGreaterThan(0);
  });

  it("ignores bare KAY bytes in non-payload resources without failing", async () => {
    const image = peResource27Carrier(
      Buffer.concat([Buffer.from("KAY", "latin1"), Buffer.alloc(16, 0x5a)]),
    );

    const result = await locateNuitkaCarriers(image);

    expect(result.status).toBe("absent");
  });

  it("admits a KAY per-file payload whose declared sizes exceed the carrier remainder", async () => {
    const { bytes } = peRdataCarrier(
      kayPerFilePayload({
        dialect: "windows",
        members: [
          { name: "hello.dll", content: Buffer.alloc(5 * 1024 * 1024) },
        ],
      }),
    );

    const result = await locateNuitkaCarriers(bytes);

    expect(result.status).toBe("located");
    if (result.status !== "located") return;
    expect(result.candidates).toHaveLength(1);
    expect(result.candidates[0]?.magic).toBe("KAY");
  });

  it("admits a KAY per-file payload carrying a POSIX symlink record", async () => {
    const payload = kayPerFilePayload({
      dialect: "posix",
      members: [
        { name: "link", flags: 0b10, linkTarget: "target.bin" },
        { name: "real.bin", content: Buffer.from("data", "utf8") },
      ],
    });
    const { bytes } = peRdataCarrier(payload);

    const result = await locateNuitkaCarriers(bytes);

    expect(result.status).toBe("located");
    if (result.status !== "located") return;
    expect(result.candidates[0]?.magic).toBe("KAY");
  });

  it("conflicts when the resource 27 candidate and a section candidate both self-consist", async () => {
    const withSection = (image: Buffer, region: Buffer): Buffer => {
      const optionalAt = 0x80 + 24;
      const sectionAt = optionalAt + 224;
      const secondAt = sectionAt + 40;
      const sectionRva = image.length;
      const bytes = Buffer.concat([image, region]);
      bytes.writeUInt16LE(2, 0x80 + 6);
      bytes.write(".rdata", secondAt, "ascii");
      bytes.writeUInt32LE(region.length, secondAt + 8);
      bytes.writeUInt32LE(sectionRva, secondAt + 12);
      bytes.writeUInt32LE(region.length, secondAt + 16);
      bytes.writeUInt32LE(sectionRva, secondAt + 20);
      return bytes;
    };
    const resourceImage = peResource27Carrier(validKax());
    const sectionPayload = kaxPayload(posix([dataMember("other.bin", "zzz")]));
    const image = withSection(
      resourceImage,
      Buffer.concat([Buffer.alloc(64, 0xab), sectionPayload]),
    );

    const result = await locateNuitkaCarriers(image);

    expect(result.status).toBe("conflict");
    if (result.status !== "conflict") return;
    expect(result.candidates).toHaveLength(2);
    expect(result.candidates.map((c) => c.carrier).sort()).toEqual([
      "pe-resource",
      "pe-section",
    ]);
  });
});

describe("carrier trailing boundaries", () => {
  it("rejects nonzero trailing bytes inside the resource 27 closed carrier", async () => {
    const image = peResource27Carrier(
      Buffer.concat([
        kaxPayload(posix([dataMember("hello.bin", "bytes")])),
        Buffer.alloc(8, 0x77),
      ]),
    );

    const result = await locateNuitkaCarriers(image);

    expect(result.status).toBe("absent");
  });

  it("keeps an open section candidate with nonzero carrier constants after the stream", async () => {
    const { bytes, payloadOffset } = peRdataCarrier(validKax(), {
      after: Buffer.alloc(32, 0xee),
    });

    const result = await locateNuitkaCarriers(bytes);

    expect(result.status).toBe("located");
    if (result.status !== "located") return;
    expect(result.candidates[0]?.payloadOffset).toBe(payloadOffset);
  });
});

describe("PE certificate and compression boundaries", () => {
  it("rejects a security directory whose address is not 8-byte aligned", async () => {
    const certificateOffset = peRdataCarrier(validKax()).bytes.length;
    const { bytes } = peCertificateCarrier(validKax(), {
      securityOffsetOverride: certificateOffset + 4,
    });

    const result = await locateNuitkaCarriers(bytes);

    expect(result.status).toBe("located");
    if (result.status !== "located") return;
    expect(result.limitations?.join(" ")).toMatch(/certificate table/i);
  });

  it("rejects a security directory whose declared size overruns the file", async () => {
    const { bytes } = peCertificateCarrier(validKax(), {
      certificateLengthOverride: 0xffffff,
    });

    const result = await locateNuitkaCarriers(bytes);

    expect(result.status).toBe("located");
    if (result.status !== "located") return;
    expect(result.limitations?.join(" ")).toMatch(/certificate table/i);
    const candidate = result.candidates[0];
    expect(
      (candidate?.payloadOffset ?? 0) + (candidate?.payloadLength ?? 0),
    ).toBeLessThanOrEqual(bytes.length);
  });

  it("ignores residual security-directory bytes when NumberOfRvaAndSizes declares fewer directories", async () => {
    const payload = validKax();
    const base = peRdataCarrier(payload);
    const residual = Buffer.alloc(16, 0x99);
    const bytes = Buffer.concat([base.bytes, residual]);
    const securityAt = 0x80 + 4 + 20 + 112 + 4 * 8;
    bytes.writeUInt32LE(4, securityAt - 32);
    bytes.writeUInt32LE(base.bytes.length, securityAt);
    bytes.writeUInt32LE(residual.length, securityAt + 4);

    const candidate = await locatedCandidate(bytes);

    expect(candidate?.carrier).toBe("pe-section");
    expect(candidate?.payloadOffset).toBe(base.payloadOffset);
    expect(candidate?.payloadLength).toBe(payload.length);
  });

  it("stays absent when the KAY global frame window exceeds the decoder allowance", async () => {
    const frame = Buffer.concat([
      Buffer.from([0x28, 0xb5, 0x2f, 0xfd, 0x00, 0xa8]),
      Buffer.from("payload", "latin1"),
    ]);
    const { bytes } = peRdataCarrier(
      Buffer.concat([Buffer.from("KAY", "latin1"), frame]),
    );

    const result = await locateNuitkaCarriers(bytes);

    expect(result.status).toBe("absent");
  });
});

describe("closed-carrier boundaries", () => {
  it("rejects nonzero trailing bytes inside a closed tail carrier", async () => {
    const payload = validKax();
    const trailing = Buffer.alloc(8, 0x5a);
    const trailer = Buffer.alloc(8);
    trailer.writeBigUInt64LE(BigInt(payload.length + trailing.length));
    const bytes = Buffer.concat([
      Buffer.alloc(64, 0x90),
      payload,
      trailing,
      trailer,
    ]);

    const result = await locateNuitkaCarriers(bytes);

    expect(result.status).not.toBe("located");
  });

  it("admits zero padding after the terminator inside a closed tail carrier", async () => {
    const { bytes, payloadOffset } = appendedTailCarrier(
      kaxPayload({
        dialect: "posix",
        members: [dataMember("hello.bin", "bytes")],
        innerZeroPadding: 8,
      }),
    );

    const candidate = await locatedCandidate(bytes);

    expect(candidate?.carrier).toBe("appended-tail");
    expect(candidate?.payloadOffset).toBe(payloadOffset);
  });

  it("finds a payload appended behind a recognized native image", async () => {
    const tail = kaxPayload(posix([dataMember("tail.bin", "tail")]));
    const host = elfRoDataCarrier(Buffer.alloc(1));
    const trailer = Buffer.alloc(8);
    trailer.writeBigUInt64LE(BigInt(tail.length));
    const bytes = Buffer.concat([host.bytes, tail, trailer]);

    const candidate = await locatedCandidate(bytes);

    expect(candidate?.carrier).toBe("appended-tail");
    expect(candidate?.payloadOffset).toBe(host.bytes.length);
  });

  it("reports a conflict when another payload is appended behind a section carrier", async () => {
    const host = elfRoDataCarrier(validKax());
    const tail = kaxPayload(posix([dataMember("tail.bin", "tail")]));
    const trailer = Buffer.alloc(8);
    trailer.writeBigUInt64LE(BigInt(tail.length));
    const bytes = Buffer.concat([host.bytes, tail, trailer]);

    const result = await locateNuitkaCarriers(bytes);

    expect(result.status).toBe("conflict");
    if (result.status !== "conflict") return;
    expect(result.candidates.map((c) => c.carrier).sort()).toEqual([
      "appended-tail",
      "elf-section",
    ]);
    expect(result.limitations?.join(" ")).toMatch(/appended tail/);
  });

  it("rejects an appended tail whose trailer overshoots the TOC payload end (5.1.3.1)", async () => {
    const toc = tocPayload({ entries: [file("a", "x")] });
    const trailer = Buffer.alloc(8);
    trailer.writeBigUInt64LE(BigInt(toc.length + 8));
    const bytes = Buffer.concat([
      Buffer.alloc(64, 0x90),
      toc,
      Buffer.alloc(8, 0x5a),
      trailer,
    ]);

    const result = await locateNuitkaCarriers(bytes);

    expect(result.status).not.toBe("located");
  });

  it("rejects a resource 27 TOC payload whose body accounting ends before the resource", async () => {
    const image = peResource27Carrier(
      Buffer.concat([
        tocPayload({ entries: [file("a", "x")] }),
        Buffer.alloc(8, 0x55),
      ]),
    );

    const result = await locateNuitkaCarriers(image);

    expect(result.status).toBe("absent");
  });

  it("stays absent when a KAY per-file record ends inside its with-CRC frame length", async () => {
    const record = Buffer.concat([
      Buffer.from("KAY", "latin1"),
      Buffer.from("a\0", "utf16le"),
      Buffer.alloc(8),
      Buffer.alloc(4),
    ]);
    const { bytes } = peRdataCarrier(record, {
      before: Buffer.alloc(512 - record.length, 0xab),
    });

    const result = await locateNuitkaCarriers(bytes);

    expect(result.status).toBe("absent");
  });
});

describe("caller cancellation", () => {
  it("reports a caller's cancellation as the typed reader cancellation", async () => {
    const { bytes } = peRdataCarrier(
      kayGlobalPayload({
        dialect: "posix",
        members: [{ name: "hello", flags: 1, content: Buffer.from("print") }],
      }),
    );
    const controller = new AbortController();
    controller.abort(new Error("caller stopped"));

    await expect(
      locateNuitkaCarriers(bytes, {}, controller.signal),
    ).rejects.toMatchObject({ reason: "cancelled" });
  });
});

const locatedCandidate = async (
  bytes: Buffer,
): Promise<NuitkaCarrierCandidate | undefined> => {
  const result = await locateNuitkaCarriers(bytes);
  expect(result.status).toBe("located");
  if (result.status !== "located") return undefined;
  return result.candidates[0];
};

describe("elf/macho section carriers", () => {
  it("locates the payload inside the ELF .rodata section behind its prefix", async () => {
    const { bytes, payloadOffset } = elfRoDataCarrier(validKax(), "arm64");

    const candidate = await locatedCandidate(bytes);

    expect(candidate?.carrier).toBe("elf-section");
    expect(candidate?.payloadOffset).toBe(payloadOffset);
    expect(candidate?.magic).toBe("KAX");
    expect(candidate?.machine).toBe(0xb7);
  });

  it("skips the extra alignment pad on x64 where the payload starts at section+16", async () => {
    const { bytes, payloadOffset } = elfRoDataCarrier(validKax(), "x64");

    const candidate = await locatedCandidate(bytes);

    expect(candidate?.carrier).toBe("elf-section");
    expect(candidate?.payloadOffset).toBe(payloadOffset);
    expect(candidate?.machine).toBe(0x3e);
  });

  it("locates the payload inside the Mach-O __const section without a trailer", async () => {
    const { bytes, payloadOffset } = machoConstCarrier(validKax());

    const candidate = await locatedCandidate(bytes);

    expect(candidate?.carrier).toBe("macho-section");
    expect(candidate?.payloadOffset).toBe(payloadOffset);
  });
});

describe("fat/certificate/tail carriers", () => {
  it("admits each fat Mach-O slice independently", async () => {
    const x64 = machoConstCarrier(validKax(), 0x1000007);
    const arm64 = machoConstCarrier(
      kaxPayload(posix([dataMember("arm.bin", "a")])),
      0x100000c,
    );
    const { bytes, sliceOffsets } = fatMachoCarrier([
      { cpuType: 0x1000007, image: x64.bytes },
      { cpuType: 0x100000c, image: arm64.bytes },
    ]);

    const result = await locateNuitkaCarriers(bytes);

    expect(result.status).toBe("located");
    if (result.status !== "located") return;
    const candidates = result.candidates as readonly NuitkaCarrierCandidate[];
    expect(candidates).toHaveLength(2);
    expect(candidates[0]?.carrier).toBe("macho-section");
    expect(candidates[1]?.carrier).toBe("macho-section");
    expect(candidates[0]?.payloadOffset).toBe(
      (sliceOffsets[0] ?? 0) + x64.payloadOffset,
    );
    expect(candidates[1]?.payloadOffset).toBe(
      (sliceOffsets[1] ?? 0) + arm64.payloadOffset,
    );
  });

  it("names an arm64e slice apart from the arm64 slice of one container", async () => {
    const arm64 = machoConstCarrier(
      kaxPayload(posix([dataMember("arm.bin", "a")])),
      0x100000c,
    );
    const arm64e = machoConstCarrier(
      kaxPayload(posix([dataMember("e.bin", "e")])),
      0x100000c,
    );
    arm64e.bytes.writeUInt32LE(2, 8);
    const { bytes } = fatMachoCarrier([
      { cpuType: 0x100000c, image: arm64.bytes },
      { cpuType: 0x100000c, image: arm64e.bytes },
    ]);

    const result = await locateNuitkaCarriers(bytes);

    expect(result.status).toBe("located");
    if (result.status !== "located") return;
    expect(result.candidates.map((candidate) => candidate.sliceName)).toEqual([
      "arm64",
      "arm64e",
    ]);
  });

  it("admits a single fat slice candidate when the other slice carries no payload", async () => {
    const x64 = machoConstCarrier(validKax(), 0x1000007);
    const { bytes, sliceOffsets } = fatMachoCarrier([
      { cpuType: 0x1000007, image: x64.bytes },
      {
        cpuType: 0x100000c,
        image: machoConstCarrier(Buffer.alloc(16), 0x100000c).bytes,
      },
    ]);

    const result = await locateNuitkaCarriers(bytes);

    expect(result.status).toBe("located");
    if (result.status !== "located") return;
    expect(result.candidates).toHaveLength(1);
    expect(result.candidates[0]?.payloadOffset).toBe(
      (sliceOffsets[0] ?? 0) + x64.payloadOffset,
    );
  });

  it("does not let a non-Mach-O slice or a bare magic in one slice pollute the others", async () => {
    const arm = machoConstCarrier(
      kaxPayload(posix([dataMember("arm.bin", "a")])),
      0x100000c,
    );
    const { bytes, sliceOffsets } = fatMachoCarrier([
      { cpuType: 0x1000007, image: Buffer.alloc(256, 0x11) },
      {
        cpuType: 0x1000007,
        image: machoConstCarrier(bareMagicPayload(), 0x1000007).bytes,
      },
      { cpuType: 0x100000c, image: arm.bytes },
    ]);

    const result = await locateNuitkaCarriers(bytes);

    expect(result.status).toBe("located");
    if (result.status !== "located") return;
    expect(result.candidates).toHaveLength(1);
    expect(result.candidates[0]?.payloadOffset).toBe(
      (sliceOffsets[2] ?? 0) + arm.payloadOffset,
    );
  });

  it("reports a signed PE payload ahead of the certificate table", async () => {
    const { bytes, payloadOffset, certificateOffset } =
      peCertificateCarrier(validKax());

    const candidate = await locatedCandidate(bytes);

    expect(candidate?.carrier).toBe("pe-certificate-overlay");
    expect(candidate?.payloadOffset).toBe(payloadOffset);
    expect(payloadOffset + validKax().length).toBeLessThan(certificateOffset);
  });

  it("falls back to the physical file end when the security directory is invalid", async () => {
    const { bytes, payloadOffset } = peCertificateCarrier(validKax(), {
      securityOffsetOverride: 0xffffffff,
    });

    const candidate = await locatedCandidate(bytes);

    expect(candidate?.payloadOffset).toBe(payloadOffset);
    expect(
      (candidate?.payloadOffset ?? 0) + (candidate?.payloadLength ?? 0),
    ).toBeLessThanOrEqual(bytes.length);
  });

  it("locates a tail-appended payload via its self-describing u64 trailer", async () => {
    const { bytes, payloadOffset } = appendedTailCarrier(validKax());

    const candidate = await locatedCandidate(bytes);

    expect(candidate?.carrier).toBe("appended-tail");
    expect(candidate?.payloadOffset).toBe(payloadOffset);
    expect(candidate?.payloadLength).toBe(validKax().length);
  });

  it("rejects a tail trailer that overruns the file", async () => {
    const payload = validKax();
    const { bytes } = appendedTailCarrier(
      payload,
      BigInt(bytesOverrunFor(payload)),
    );

    const result = await locateNuitkaCarriers(bytes);

    expect(result.status).not.toBe("located");
  });
});

const bytesOverrunFor = (payload: Buffer): number =>
  64 + payload.length + 8 + 128;
