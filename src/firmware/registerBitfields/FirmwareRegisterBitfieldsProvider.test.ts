import { lstat, open, realpath, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { createTestTempDirectory } from "../../../tests/fixtures/temporaryDirectory.js";
import {
  AnalysisArtifactChangedError,
  AnalysisCancelledError,
  AnalysisInputError,
  AnalysisResourceConstraintError,
} from "../../domain/analysisErrorCore.js";
import { inspectFirmwareRegisterBitfieldsInputSchema } from "../../domain/firmware/firmwareRegisterBitfields.js";
import {
  buildThumbRmwAndPollImage,
  SAMPLE_RCC_SVD_XML,
} from "../../domain/firmware/firmwareRegisterBitfields.fixture.js";
import { FirmwareRegisterBitfieldsProvider } from "./FirmwareRegisterBitfieldsProvider.js";

const handleBackedLstat = async (p: string) => {
  const s = await lstat(p, { bigint: true });
  if (s.isSymbolicLink()) return s;
  const fh = await open(p, "r");
  try {
    return await fh.stat({ bigint: true });
  } finally {
    await fh.close();
  }
};

describe("FirmwareRegisterBitfieldsProvider", () => {
  it("returns typed resource, XML depth, integrity, and cancellation failures", async () => {
    const dir = await createTestTempDirectory("rea-fw-bitfields-prov-");
    const fwPath = join(dir, "stm32.bin");
    const img = buildThumbRmwAndPollImage();
    await writeFile(fwPath, img);

    const provider = new FirmwareRegisterBitfieldsProvider({
      fileSystem: { lstat: handleBackedLstat, realpath, open },
    });

    const okRes = await provider.inspect(
      inspectFirmwareRegisterBitfieldsInputSchema.parse({
        path: fwPath,
        architecture: "arm-thumb",
        base_address: "0x08000000",
        svd_xml: SAMPLE_RCC_SVD_XML,
      }),
    );
    expect(okRes.ok).toBe(true);

    // 1030-deep nested XML must fail closed with AnalysisResourceConstraintError
    const deepXml = `${"<d>".repeat(1030)}${"</d>".repeat(1030)}`;
    const depthRes = await provider.inspect(
      inspectFirmwareRegisterBitfieldsInputSchema.parse({
        path: fwPath,
        architecture: "arm-thumb",
        base_address: "0x08000000",
        svd_xml: deepXml,
      }),
    );
    expect(depthRes.ok).toBe(false);
    if (!depthRes.ok) {
      expect(depthRes.error).toBeInstanceOf(AnalysisResourceConstraintError);
    }

    const hugeDescXml = `<device><name>D</name><description>${"x".repeat(512)}</description><peripherals></peripherals></device>`;
    const xmlBytesRes = await provider.inspect(
      inspectFirmwareRegisterBitfieldsInputSchema.parse({
        path: fwPath,
        architecture: "arm-thumb",
        base_address: "0x08000000",
        svd_xml: hugeDescXml,
        max_svd_xml_bytes: 128,
      }),
    );
    expect(xmlBytesRes.ok).toBe(false);
    if (!xmlBytesRes.ok) {
      expect(xmlBytesRes.error).toBeInstanceOf(AnalysisResourceConstraintError);
      if (xmlBytesRes.error instanceof AnalysisResourceConstraintError) {
        expect(xmlBytesRes.error.limit).toMatchObject({
          parameter: "max_svd_xml_bytes",
          effective_value: 128,
          required_value: Buffer.byteLength(hugeDescXml, "utf8"),
        });
      }
    }

    const sizeRes = await provider.inspect(
      inspectFirmwareRegisterBitfieldsInputSchema.parse({
        path: fwPath,
        architecture: "arm-thumb",
        base_address: "0x08000000",
        max_file_bytes: 8,
      }),
    );
    expect(sizeRes.ok).toBe(false);
    if (
      !sizeRes.ok &&
      sizeRes.error instanceof AnalysisResourceConstraintError
    ) {
      expect(sizeRes.error.limit).toMatchObject({
        parameter: "max_file_bytes",
        effective_value: 8,
        required_value: img.length,
      });
    } else {
      expect.unreachable("Expected AnalysisResourceConstraintError");
    }

    const badAlign = await provider.inspect(
      inspectFirmwareRegisterBitfieldsInputSchema.parse({
        path: fwPath,
        architecture: "arm-a32",
        base_address: "0x00000000",
        scan_offset: 2,
      }),
    );
    expect(badAlign.ok).toBe(false);
    if (!badAlign.ok) {
      expect(badAlign.error).toBeInstanceOf(AnalysisInputError);
    }

    const badThumbBase = await provider.inspect(
      inspectFirmwareRegisterBitfieldsInputSchema.parse({
        path: fwPath,
        architecture: "arm-thumb",
        base_address: "0x08000001",
      }),
    );
    expect(badThumbBase.ok).toBe(false);
    if (!badThumbBase.ok && badThumbBase.error instanceof AnalysisInputError) {
      expect(badThumbBase.error.issues[0]?.path).toEqual(["base_address"]);
    }

    const badA32Base = await provider.inspect(
      inspectFirmwareRegisterBitfieldsInputSchema.parse({
        path: fwPath,
        architecture: "arm-a32",
        base_address: "0x08000002",
      }),
    );
    expect(badA32Base.ok).toBe(false);
    if (!badA32Base.ok && badA32Base.error instanceof AnalysisInputError) {
      expect(badA32Base.error.issues[0]?.path).toEqual(["base_address"]);
    }

    // Overflowing 32-bit address space (0xfffffff0 + 32 > 0x100000000) must fail closed with AnalysisInputError
    const overflowAddr = await provider.inspect(
      inspectFirmwareRegisterBitfieldsInputSchema.parse({
        path: fwPath,
        architecture: "arm-thumb",
        base_address: "0xfffffff0",
      }),
    );
    expect(overflowAddr.ok).toBe(false);
    if (!overflowAddr.ok) {
      expect(overflowAddr.error).toBeInstanceOf(AnalysisInputError);
    }
    await provider.close();
  });
});

describe("FirmwareRegisterBitfieldsProvider coverage, cancellation, and mutation", () => {
  it("reports partial coverage, pre-aborted cancellation, and concurrent file mutation", async () => {
    const dir = await createTestTempDirectory("rea-fw-bitfields-mut-");
    const fwPath = join(dir, "stm32.bin");
    const img = buildThumbRmwAndPollImage();
    await writeFile(fwPath, img);
    const provider = new FirmwareRegisterBitfieldsProvider({
      fileSystem: { lstat: handleBackedLstat, realpath, open },
    });

    // 5-byte arm-a32 file and truncated 32-bit Thumb-2 tail must report coverage.status === "partial"
    const fiveBytePath = join(dir, "five_a32.bin");
    await writeFile(fiveBytePath, Buffer.from([0, 0, 0xa0, 0xe1, 0xff]));
    const fiveRes = await provider.inspect(
      inspectFirmwareRegisterBitfieldsInputSchema.parse({
        path: fiveBytePath,
        architecture: "arm-a32",
        base_address: "0x00000000",
      }),
    );
    expect(fiveRes.ok).toBe(true);
    if (fiveRes.ok) {
      expect(fiveRes.value.coverage).toEqual({
        status: "partial",
        examined_bytes: 4,
        available_from_offset_bytes: 5,
      });
    }

    const controller = new AbortController();
    controller.abort(new Error("stop"));
    const cancelRes = await provider.inspect(
      inspectFirmwareRegisterBitfieldsInputSchema.parse({
        path: fwPath,
        architecture: "arm-thumb",
        base_address: "0x08000000",
      }),
      { signal: controller.signal },
    );
    expect(cancelRes.ok).toBe(false);
    if (!cancelRes.ok) {
      expect(cancelRes.error).toBeInstanceOf(AnalysisCancelledError);
    }

    let mutated = false;
    const mutatingProvider = new FirmwareRegisterBitfieldsProvider({
      fileSystem: {
        lstat: handleBackedLstat,
        realpath,
        open: async (p, flags, mode) => {
          const fh = await open(p, flags, mode);
          const origRead = fh.read.bind(fh);
          return new Proxy(fh, {
            get(target, prop, receiver) {
              if (prop === "read") {
                return async (...args: Parameters<typeof origRead>) => {
                  const res = await origRead(...args);
                  if (!mutated) {
                    mutated = true;
                    await writeFile(p, Buffer.concat([img, Buffer.alloc(16)]));
                  }
                  return res;
                };
              }
              const val = Reflect.get(target, prop, receiver);
              return typeof val === "function" ? val.bind(target) : val;
            },
          });
        },
      },
    });
    const changedRes = await mutatingProvider.inspect(
      inspectFirmwareRegisterBitfieldsInputSchema.parse({
        path: fwPath,
        architecture: "arm-thumb",
        base_address: "0x08000000",
      }),
    );
    expect(changedRes.ok).toBe(false);
    if (!changedRes.ok) {
      expect(changedRes.error).toBeInstanceOf(AnalysisArtifactChangedError);
    }

    await provider.close();
    await mutatingProvider.close();
  });
});

describe("FirmwareRegisterBitfieldsProvider signed loads, wide aliases, and shared enum scaling", () => {
  it("projects signed LB/LDRSB polling into bit 7, preserves 3rd-alias 64-bit byteWidth, and deduplicates shared field enum lookups", async () => {
    const dir = await createTestTempDirectory("rea-fw-bitfields-round5-");
    const provider = new FirmwareRegisterBitfieldsProvider({
      fileSystem: { lstat: handleBackedLstat, realpath, open },
    });

    // 1) Signed LB a1, 0(a0); ANDI a1, a1, 0x100; BEQ a1, x0, loop polls bit 7 (0x80) and warns unbounded_mmio_poll_loop,
    //    whereas unsigned LBU a1, 0(a0); ANDI a1, a1, 0x100; BEQ a1, x0, loop clears all bits and is ignored!
    const lbPollPath = join(dir, "rv_lb_poll.bin");
    const lbPoll = Buffer.alloc(32, 0);
    lbPoll.writeUInt32LE(0x4001_0537, 0x00); // lui a0(x10), 0x40010
    lbPoll.writeUInt32LE(0x0005_0583, 0x04); // lb a1(x11), 0(a0) [signed!]
    lbPoll.writeUInt32LE(0x1005_f593, 0x08); // andi a1, a1, 0x100 [tests sign-extended bit 7!]
    lbPoll.writeUInt32LE(0xfe05_8ce3, 0x0c); // beq a1, x0, 0x04 (-8)
    lbPoll.writeUInt32LE(0x0005_4603, 0x10); // lbu a2(x12), 0(a0) [unsigned!]
    lbPoll.writeUInt32LE(0x1006_7613, 0x14); // andi a2, a2, 0x100 [always 0!]
    lbPoll.writeUInt32LE(0xfe06_0ce3, 0x18); // beq a2, x0, 0x10 (-8)
    await writeFile(lbPollPath, lbPoll);

    const srSvd = `<device><name>D</name><peripherals><peripheral><name>UART</name><baseAddress>0x40010000</baseAddress><registers><register><name>SR</name><addressOffset>0</addressOffset><size>8</size><fields><field><name>TXRDY</name><bitOffset>7</bitOffset><bitWidth>1</bitWidth><enumeratedValues><name>RDY_E</name><enumeratedValue><name>READY</name><value>1</value></enumeratedValue></enumeratedValues></field></fields></register></registers></peripheral></peripherals></device>`;
    const lbRes = await provider.inspect(
      inspectFirmwareRegisterBitfieldsInputSchema.parse({
        path: lbPollPath,
        architecture: "riscv32",
        base_address: "0x80000000",
        svd_xml: srSvd,
      }),
    );
    expect(lbRes.ok).toBe(true);
    if (lbRes.ok) {
      expect(lbRes.value.operations).toHaveLength(1);
      expect(lbRes.value.operations[0]).toMatchObject({
        kind: "status_poll_loop",
        polled_mask: "0x80",
        has_timeout_guard: false,
        decoded_fields: [
          {
            field_name: "TXRDY",
            bit_range: "[7:7]",
            enumerated_name: "READY",
          },
        ],
      });
      expect(lbRes.value.anomalies.map((a) => a.code)).toContain(
        "unbounded_mmio_poll_loop",
      );
    }

    // 2) Two 8-bit aliases followed by a 3rd 64-bit alias at 0x30000000 preserve byteWidth = 8 so a write at 0x30000004 is retained & flagged ambiguous,
    //    AND 256 shared enum fields across 256 derived registers reuse field summaries in O(1) without O(N*M) lookup explosion!
    const aliasHiPath = join(dir, "alias_hi.bin");
    const aliasHi = Buffer.alloc(12, 0);
    aliasHi.writeUInt32LE(0x3000_0537, 0); // lui a0, 0x30000
    aliasHi.writeUInt32LE(0x0070_0593, 4); // addi a1, x0, 7
    aliasHi.writeUInt32LE(0x00b5_2223, 8); // sw a1, 4(a0) -> 0x30000004 (outside built-in MMIO!)
    await writeFile(aliasHiPath, aliasHi);

    const sharedEnumFields = Array.from(
      { length: 256 },
      (_, i) =>
        `<field><name>F${String(i)}</name><bitOffset>${String(i % 32)}</bitOffset><bitWidth>1</bitWidth><enumeratedValues><name>E${String(i)}</name><enumeratedValue><name>ON</name><value>1</value></enumeratedValue></enumeratedValues></field>`,
    ).join("");
    const wideAliasAndSharedEnumSvd = `<device><name>D</name><peripherals><peripheral><name>P</name><baseAddress>0x30000000</baseAddress><registers><register><name>A8</name><addressOffset>0</addressOffset><size>8</size></register><register><name>B8</name><addressOffset>0</addressOffset><size>8</size></register><register><name>C64</name><addressOffset>0</addressOffset><size>64</size></register><register><name>BASE</name><addressOffset>0x10</addressOffset><size>32</size><fields>${sharedEnumFields}</fields></register><register derivedFrom="BASE"><name>ARR%s</name><dim>256</dim><dimIncrement>4</dimIncrement><addressOffset>0x100</addressOffset></register><register><name>REF</name><addressOffset>0x800</addressOffset><size>32</size><fields><field><name>USE0</name><bitOffset>0</bitOffset><bitWidth>1</bitWidth><enumeratedValues derivedFrom="P.BASE.F0.E0"/></field></fields></register></registers></peripheral></peripherals></device>`;
    const wideRes = await provider.inspect(
      inspectFirmwareRegisterBitfieldsInputSchema.parse({
        path: aliasHiPath,
        architecture: "riscv32",
        base_address: "0x80000000",
        svd_xml: wideAliasAndSharedEnumSvd,
      }),
    );
    expect(wideRes.ok).toBe(true);
    if (wideRes.ok) {
      expect(wideRes.value.operations).toHaveLength(1);
      expect(wideRes.value.operations[0]?.target_address).toBe("0x30000004");
      expect(wideRes.value.anomalies.map((a) => a.code)).toContain(
        "ambiguous_svd_register_address",
      );
    }

    await provider.close();
  });
});

describe("FirmwareRegisterBitfieldsProvider field derivedFrom and indexed enum lookup", () => {
  it("inherits field width, access, and enums on <field derivedFrom> and resolves thousands of same-field enum refs in O(1)", async () => {
    const dir = await createTestTempDirectory("rea-fw-bitfields-v6-field-");
    const provider = new FirmwareRegisterBitfieldsProvider({
      fileSystem: { lstat: handleBackedLstat, realpath, open },
    });

    // Write 0x30 (bits [5:4] = 3) to 0x40000000 and 0x300 (bits [9:8] = 3) to 0x40000004
    const fwPath = join(dir, "field_inherit.bin");
    const fw = Buffer.alloc(20, 0);
    fw.writeUInt32LE(0x4000_0537, 0); // lui a0, 0x40000
    fw.writeUInt32LE(0x0300_0593, 4); // addi a1, x0, 0x30
    fw.writeUInt32LE(0x00b5_2023, 8); // sw a1, 0(a0) -> SR (0x40000000)
    fw.writeUInt32LE(0x3000_0613, 12); // addi a2, x0, 0x300
    fw.writeUInt32LE(0x00c5_2223, 16); // sw a2, 4(a0) -> CR (0x40000004)
    await writeFile(fwPath, fw);

    const repeatedRefs = Array.from(
      { length: 5000 },
      () => `<enumeratedValues derivedFrom="E"/>`,
    ).join("");
    const svd = `<device><name>D</name><peripherals><peripheral><name>P</name><baseAddress>0x40000000</baseAddress><registers><register><name>SR</name><addressOffset>0</addressOffset><size>32</size><access>read-write</access><fields><field><name>SRC</name><bitOffset>0</bitOffset><bitWidth>2</bitWidth><access>read-only</access><enumeratedValues><name>E</name><enumeratedValue><name>IDLE</name><value>0</value></enumeratedValue><enumeratedValue><name>BUSY</name><value>3</value></enumeratedValue></enumeratedValues>${repeatedRefs}</field><field derivedFrom="SRC"><name>DST</name><bitOffset>4</bitOffset></field><field derivedFrom="NO_SUCH"><name>BAD</name><bitOffset>16</bitOffset></field></fields></register><register><name>CR</name><addressOffset>4</addressOffset><size>32</size><access>read-write</access><fields><field derivedFrom="SR.SRC"><name>MIRROR</name><bitOffset>8</bitOffset></field></fields></register></registers></peripheral></peripherals></device>`;

    const res = await provider.inspect(
      inspectFirmwareRegisterBitfieldsInputSchema.parse({
        path: fwPath,
        architecture: "riscv32",
        base_address: "0x80000000",
        svd_xml: svd,
      }),
    );
    expect(res.ok).toBe(true);
    if (res.ok) {
      expect(res.value.operations[0]).toMatchObject({
        register_name: "SR",
        decoded_fields: [
          {
            field_name: "SRC",
            bit_range: "[1:0]",
            numeric_value: "0x0",
            enumerated_name: "IDLE",
          },
          {
            field_name: "DST",
            bit_range: "[5:4]",
            numeric_value: "0x3",
            enumerated_name: "BUSY",
          },
        ],
      });
      expect(res.value.operations[1]).toMatchObject({
        register_name: "CR",
        decoded_fields: [
          {
            field_name: "MIRROR",
            bit_range: "[9:8]",
            numeric_value: "0x3",
            enumerated_name: "BUSY",
          },
        ],
      });
      expect(res.value.anomalies).toEqual([
        expect.objectContaining({
          code: "write_to_read_only_bitfield",
          detail: expect.stringContaining("P.SR.SRC"),
        }),
        expect.objectContaining({
          code: "write_to_read_only_bitfield",
          detail: expect.stringContaining("P.SR.DST"),
        }),
        expect.objectContaining({
          code: "write_to_read_only_bitfield",
          detail: expect.stringContaining("P.CR.MIRROR"),
        }),
      ]);
      expect(res.value.limitations).toContain(
        "Skipped 1 unresolved or cyclic CMSIS-SVD derivedFrom reference(s): P.SR.BAD->NO_SUCH.",
      );
    }

    await provider.close();
  });

  it("keeps cluster path lookup identity separate from underscore display names", async () => {
    const dir = await createTestTempDirectory("rea-fw-bitfields-v7-cluster-");
    const provider = new FirmwareRegisterBitfieldsProvider({
      fileSystem: { lstat: handleBackedLstat, realpath, open },
    });

    // Write 0x3 to 0x40000000 (top-level C_R), 0x40000010 (cluster C -> R), and 0x40000020 (co-located D_R & cluster D -> R)
    const fwPath = join(dir, "cluster_id.bin");
    const fw = Buffer.alloc(20, 0);
    fw.writeUInt32LE(0x4000_0537, 0); // lui a0, 0x40000
    fw.writeUInt32LE(0x0030_0593, 4); // addi a1, x0, 3
    fw.writeUInt32LE(0x00b5_2023, 8); // sw a1, 0(a0) -> 0x40000000
    fw.writeUInt32LE(0x00b5_2823, 12); // sw a1, 0x10(a0) -> 0x40000010
    fw.writeUInt32LE(0x02b5_2023, 16); // sw a1, 0x20(a0) -> 0x40000020
    await writeFile(fwPath, fw);

    const missing3PartFields = Array.from(
      { length: 500 },
      (_, i) =>
        `<field><name>MF${String(i)}</name><bitOffset>${String(i % 32)}</bitOffset><bitWidth>1</bitWidth><enumeratedValues derivedFrom="NO_SUCH_REG.F.E"/></field>`,
    ).join("");
    const manyPeriphs = Array.from(
      { length: 500 },
      (_, i) =>
        `<peripheral><name>Q${String(i)}</name><baseAddress>0x${(0x5000_0000 + i * 0x100).toString(16)}</baseAddress><registers><register><name>DUMMY</name><addressOffset>0</addressOffset><size>32</size></register></registers></peripheral>`,
    ).join("");
    const svd = `<device><name>D</name><peripherals><peripheral><name>P</name><baseAddress>0x40000000</baseAddress><registers><register><name>C_R</name><addressOffset>0x0</addressOffset><size>32</size><access>read-only</access><fields><field><name>TOP_F</name><bitOffset>0</bitOffset><bitWidth>1</bitWidth></field></fields></register><cluster><name>C</name><addressOffset>0x10</addressOffset><register><name>R</name><addressOffset>0x0</addressOffset><size>32</size><access>read-only</access><fields><field><name>CLUST_F</name><bitOffset>1</bitOffset><bitWidth>1</bitWidth></field></fields></register></cluster><register><name>D_R</name><addressOffset>0x20</addressOffset><size>32</size></register><cluster><name>D</name><addressOffset>0x20</addressOffset><register><name>R</name><addressOffset>0x0</addressOffset><size>32</size></register></cluster><register><name>MISS3</name><addressOffset>0x30</addressOffset><size>32</size><fields>${missing3PartFields}</fields></register></registers></peripheral>${manyPeriphs}</peripherals></device>`;

    const res = await provider.inspect(
      inspectFirmwareRegisterBitfieldsInputSchema.parse({
        path: fwPath,
        architecture: "riscv32",
        base_address: "0x80000000",
        svd_xml: svd,
      }),
    );
    expect(res.ok).toBe(true);
    if (res.ok) {
      expect(res.value.operations[0]?.decoded_fields).toEqual([
        expect.objectContaining({ field_name: "TOP_F", bit_range: "[0:0]" }),
      ]);
      expect(res.value.operations[1]?.decoded_fields).toEqual([
        expect.objectContaining({ field_name: "CLUST_F", bit_range: "[1:1]" }),
      ]);
      const details = res.value.anomalies.map((a) => a.detail);
      expect(details.some((d) => d.includes("TOP_F"))).toBe(true);
      expect(details.some((d) => d.includes("CLUST_F"))).toBe(true);
      expect(
        details.some((d) => d.includes("P.D.R") && d.includes("P.D_R")),
      ).toBe(true);
    }

    await provider.close();
  });
});

describe("FirmwareRegisterBitfieldsProvider budget required_value semantics", () => {
  it("omits required_value on early-stop budgets while preserving exact required_value on complete measurements", async () => {
    const dir = await createTestTempDirectory("rea-fw-bitfields-reqval-");
    const fwPath = join(dir, "stm32.bin");
    await writeFile(fwPath, buildThumbRmwAndPollImage());
    const provider = new FirmwareRegisterBitfieldsProvider({
      fileSystem: { lstat: handleBackedLstat, realpath, open },
    });

    const expRes = await provider.inspect(
      inspectFirmwareRegisterBitfieldsInputSchema.parse({
        path: fwPath,
        architecture: "arm-thumb",
        base_address: "0x08000000",
        svd_xml: SAMPLE_RCC_SVD_XML,
        max_svd_expanded_chars: 256,
      }),
    );
    expect(expRes.ok).toBe(false);
    if (!expRes.ok && expRes.error instanceof AnalysisResourceConstraintError) {
      expect(expRes.error.limit).toMatchObject({
        control_kind: "parameter",
        parameter: "max_svd_expanded_chars",
      });
      expect("required_value" in (expRes.error.limit ?? {})).toBe(false);
    }

    const earlyRepRes = await provider.inspect(
      inspectFirmwareRegisterBitfieldsInputSchema.parse({
        path: fwPath,
        architecture: "arm-thumb",
        base_address: "0x08000000",
        svd_xml: SAMPLE_RCC_SVD_XML,
        max_representation_bytes: 1024,
      }),
    );
    expect(earlyRepRes.ok).toBe(false);
    if (
      !earlyRepRes.ok &&
      earlyRepRes.error instanceof AnalysisResourceConstraintError
    ) {
      expect(earlyRepRes.error.limit).toMatchObject({
        control_kind: "parameter",
        parameter: "max_representation_bytes",
      });
      expect("required_value" in (earlyRepRes.error.limit ?? {})).toBe(false);
    }

    const nopPath = join(dir, "nop.bin");
    await writeFile(nopPath, Buffer.alloc(4, 0));
    const longUnresSvd = `<device><peripherals><peripheral><name>${"P".repeat(120)}</name><baseAddress>0x40000000</baseAddress><registers>${Array.from({ length: 8 }, (_, i) => `<register derivedFrom="${"MISSING_".repeat(10)}${String(i)}"><name>R${String(i)}</name><addressOffset>${String(i * 4)}</addressOffset></register>`).join("")}</registers></peripheral></peripherals></device>`;
    const fullRepRes = await provider.inspect(
      inspectFirmwareRegisterBitfieldsInputSchema.parse({
        path: nopPath,
        architecture: "riscv32",
        base_address: "0x80000000",
        svd_xml: longUnresSvd,
        max_representation_bytes: 1024,
      }),
    );
    expect(fullRepRes.ok).toBe(false);
    if (
      !fullRepRes.ok &&
      fullRepRes.error instanceof AnalysisResourceConstraintError
    ) {
      expect(fullRepRes.error.limit).toMatchObject({
        parameter: "max_representation_bytes",
        required_value: expect.any(Number),
      });
    } else {
      expect.unreachable("Expected parameter AnalysisResourceConstraintError");
    }

    await provider.close();
  });
});

describe("FirmwareRegisterBitfieldsProvider derived peripheral read-only override", () => {
  it("flags write_to_read_only_bitfield when a derived peripheral overrides <access> to read-only without restating registers", async () => {
    const dir = await createTestTempDirectory("rea-fw-bitfields-periph-ro-");
    const fwPath = join(dir, "ro_periph.bin");
    const fw = Buffer.alloc(12, 0);
    fw.writeUInt32LE(0x4001_0537, 0); // lui a0, 0x40010
    fw.writeUInt32LE(0x0010_0593, 4); // addi a1, x0, 1
    fw.writeUInt32LE(0x00b5_2023, 8); // sw a1, 0(a0) -> Q.R (0x40010000)
    await writeFile(fwPath, fw);

    const svd = `<device><size>32</size><access>read-write</access><peripherals><peripheral><name>P</name><baseAddress>0x40000000</baseAddress><registers><register><name>R</name><addressOffset>0</addressOffset><fields><field><name>EN</name><bitOffset>0</bitOffset><bitWidth>1</bitWidth></field></fields></register></registers></peripheral><peripheral derivedFrom="P"><name>Q</name><baseAddress>0x40010000</baseAddress><access>read-only</access></peripheral></peripherals></device>`;
    const provider = new FirmwareRegisterBitfieldsProvider({
      fileSystem: { lstat: handleBackedLstat, realpath, open },
    });
    const res = await provider.inspect(
      inspectFirmwareRegisterBitfieldsInputSchema.parse({
        path: fwPath,
        architecture: "riscv32",
        base_address: "0x80000000",
        svd_xml: svd,
      }),
    );
    expect(res.ok).toBe(true);
    if (res.ok) {
      expect(res.value.anomalies).toEqual([
        expect.objectContaining({
          code: "write_to_read_only_bitfield",
          detail: expect.stringContaining("Q.R.EN"),
        }),
      ]);
    }
    await provider.close();
  });
});
