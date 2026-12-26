import { describe, expect, it } from "vitest";
import { admittedRawLoad } from "../rawBinary.fixture.js";
import {
  parseSvdInterruptMap,
  type SvdInterruptMap,
} from "./firmwareSvdInterrupts.js";
import {
  firmwareVectorTableSchema,
  vectorTableCountsMatch,
} from "./firmwareVectorTable.js";
import { parseFirmwareVectorTable } from "./firmwareVectorTableParser.js";

const noSvdInput = () => ({
  svdSupplied: false,
  svdMap: new Map(),
  svdSkipped: [],
});

const SAMPLE_SVD = `<?xml version="1.0" encoding="utf-8"?>
<device>
  <name>STM32F405</name>
  <peripherals>
    <peripheral>
      <name>TIM2</name>
      <interrupt><name>TIM2_IRQ</name><value>28</value></interrupt>
    </peripheral>
    <peripheral>
      <name>TIM1</name>
      <interrupt><name>TIM1_BRK_TIM9</name><value>24</value></interrupt>
    </peripheral>
    <peripheral>
      <name>TIM9</name>
      <interrupt><name>TIM1_BRK_TIM9</name><value>24</value></interrupt>
    </peripheral>
    <peripheral>
      <name>CAN1</name>
      <interrupt><name>CAN1_SCE</name><value>22</value></interrupt>
    </peripheral>
    <peripheral>
      <name>USB_LP</name>
      <interrupt><name>USB_LP_CAN1_RX0</name><value>20</value></interrupt>
    </peripheral>
    <peripheral>
      <name>CAN1_DUP</name>
      <interrupt><name>CAN1_RX0_ALIAS</name><value>20</value></interrupt>
    </peripheral>
  </peripherals>
</device>`;

describe("parseFirmwareVectorTable ARM M-profile", () => {
  it.each([
    [0xffff_fffd, "0xfffffffc", "active", true, "0xfffffffc"],
    [0xffff_ffff, "0xfffffffe", "erased_entry", null, null],
  ] as const)(
    "preserves the raw and diagnostic interpretations of Reset word %i",
    (reset, rawEntry, status, thumbBit, diagnosticEntry) => {
      const table = Buffer.alloc(0x84).subarray(4);
      table.writeUInt32LE(0x2000_8000, 0);
      table.writeUInt32LE(reset, 4);
      const baseAddress = "0xffffff80";
      const load = admittedRawLoad(
        {
          architecture: "arm",
          architectureVariant: "armv7-m",
          entryPoint: undefined,
          baseAddress,
          fileBytes: table.length,
        },
        table.subarray(0, 8),
      );
      expect(load.entryPoint).toBe(rawEntry);
      expect(load.entrySource).toMatchObject({
        kind: "vector-table",
        address: baseAddress,
        initialStackPointer: "0x20008000",
        resetVector: `0x${reset.toString(16)}`,
      });
      const parsed = parseFirmwareVectorTable({
        artifact: {
          path: "/tmp/fw.bin",
          sha256: "a".repeat(64),
          bytes: table.length,
        },
        architecture: "armv7-m",
        baseAddressHex: baseAddress,
        vectorTableOffset: 0,
        maxEntries: 32,
        tableBytes: table,
        ...noSvdInput(),
      });
      if (!parsed.ok) throw new Error(parsed.error.message);
      expect(parsed.value.initial_stack_pointer).toBe("0x20008000");
      expect(parsed.value.reset_code_address).toBe(diagnosticEntry);
      expect(parsed.value.arm_entries[1]).toMatchObject({
        raw_word: `0x${reset.toString(16)}`,
        target_code_address: diagnosticEntry,
        thumb_bit_set: thumbBit,
        status,
      });
    },
  );

  it.each([
    [8, 1],
    [7, 2],
  ])(
    "keeps InitialSP when only one slot is examined (%i bytes, max_entries %i)",
    (prefixBytes, maxEntries) => {
      const table = Buffer.alloc(8);
      table.writeUInt32LE(0x2000_8002, 0);
      table.writeUInt32LE(0x0800_0201, 4);
      const parsed = parseFirmwareVectorTable({
        artifact: {
          path: "/tmp/fw.bin",
          sha256: "a".repeat(64),
          bytes: table.length,
        },
        architecture: "armv7-m",
        baseAddressHex: "0x08000000",
        vectorTableOffset: 0,
        maxEntries,
        tableBytes: table.subarray(0, prefixBytes),
        ...noSvdInput(),
      });
      if (!parsed.ok) throw new Error(parsed.error.message);
      expect(parsed.value.initial_stack_pointer).toBe("0x20008002");
      expect(parsed.value.reset_code_address).toBeNull();
      expect(parsed.value.arm_entries).toHaveLength(1);
      expect(parsed.value.arm_entries[0]).toMatchObject({
        status: "stack_pointer",
        raw_word: "0x20008002",
      });
      expect(parsed.value.coverage).toMatchObject({
        status: "partial",
        examined_bytes: 4,
      });
      expect(parsed.value.anomalies.join("\n")).toContain("not word-aligned");
    },
  );

  it("decodes ARMv8-M Mainline exceptions, Thumb bit-0 violations, shared stubs, and CMSIS-SVD IRQs", () => {
    const svd = parseSvdInterruptMap(SAMPLE_SVD);
    expect(svd.ok).toBe(true);
    if (!svd.ok) return;

    const buf = Buffer.alloc(48 * 4, 0);
    buf.writeUInt32LE(0x20020000, 0);
    buf.writeUInt32LE(0x08000201, 4);
    buf.writeUInt32LE(0x08000301, 8); // NMI -> Default_Handler
    buf.writeUInt32LE(0x08000301, 12);
    buf.writeUInt32LE(0x08000401, 28);
    buf.writeUInt32LE(0xdeadbeef, 32);
    buf.writeUInt32LE(0x08000500, 15 * 4);
    buf.writeUInt32LE(0x08000601, (16 + 28) * 4); // IRQ 28 -> TIM2_IRQ
    buf.writeUInt32LE(0x08000801, (16 + 24) * 4);
    buf.writeUInt32LE(0x08000701, (16 + 20) * 4); // IRQ 20 -> ambiguous in SVD
    buf.writeUInt32LE(0x08000301, (16 + 5) * 4); // IRQ 5 -> unmapped, shares Default_Handler

    const parsed = parseFirmwareVectorTable({
      artifact: {
        path: "/tmp/fw.bin",
        sha256: "a".repeat(64),
        bytes: buf.length,
      },
      architecture: "armv8-m.main",
      baseAddressHex: "0x08000000",
      vectorTableOffset: 0,
      maxEntries: 64,
      tableBytes: buf,
      svdSupplied: true,
      svdMap: svd.value.byIrq,
      svdSkipped: svd.value.skipped,
    });

    expect(parsed.ok).toBe(true);
    if (!parsed.ok) return;
    const report = parsed.value;
    expect(firmwareVectorTableSchema.safeParse(report).success).toBe(true);
    expect(report.initial_stack_pointer).toBe("0x20020000");
    expect(report.reset_code_address).toBe("0x8000200");
    expect(report.trap_entry_address).toBeNull();
    expect(report.vtor_aligned).toBe(true);

    expect(report.arm_entries[7]).toMatchObject({
      kind: "system_exception",
      name: "SecureFault",
      name_basis: "architecture_manual",
      target_code_address: "0x8000400",
      status: "active",
    });
    expect(report.arm_entries[8]?.status).toBe("nonzero_reserved");
    expect(report.arm_entries[15]).toMatchObject({
      name: "SysTick",
      thumb_bit_set: false,
      status: "invalid_even_thumb_address",
    });
    expect(report.arm_entries[16 + 28]).toMatchObject({
      kind: "external_irq",
      irq_number: 28,
      name: "TIM2_IRQ",
      name_basis: "explicit_profile",
      peripheral_name: "TIM2",
      target_code_address: "0x8000600",
    });
    expect(report.arm_entries[16 + 24]).toMatchObject({
      irq_number: 24,
      name: "TIM1_BRK_TIM9",
      name_basis: "explicit_profile",
      peripheral_name: null,
      ambiguous_profile_names: [],
    });
    expect(report.arm_entries[16 + 20]).toMatchObject({
      irq_number: 20,
      name: null,
      name_basis: "observed_slot",
      ambiguous_profile_names: [
        "USB_LP:USB_LP_CAN1_RX0",
        "CAN1_DUP:CAN1_RX0_ALIAS",
      ],
    });
    expect(report.shared_handler_groups[0]).toEqual({
      target_code_address: "0x8000300",
      slot_count: 3,
      slot_indices: [2, 3, 21],
    });
    expect(report.svd_interrupts).toEqual({
      supplied: true,
      mapped_irq_count: 2,
      ambiguous_irq_count: 1,
      unmapped_active_irq_count: 1,
    });
  });

  it("treats slots 4, 5, 6, and 12 as architecturally reserved on armv6-m", () => {
    const buf = Buffer.alloc(16 * 4, 0);
    buf.writeUInt32LE(0x20004000, 0);
    buf.writeUInt32LE(0x08000101, 1 * 4);
    buf.writeUInt32LE(0x08000201, 4 * 4);
    buf.writeUInt32LE(0x08000201, 5 * 4);
    buf.writeUInt32LE(0x08000201, 6 * 4);
    buf.writeUInt32LE(0x08000301, 11 * 4);
    buf.writeUInt32LE(0x08000201, 12 * 4);
    buf.writeUInt32LE(0x08000401, 14 * 4);
    buf.writeUInt32LE(0x08000501, 15 * 4);

    const parsed = parseFirmwareVectorTable({
      artifact: {
        path: "/tmp/cortex-m0.bin",
        sha256: "d".repeat(64),
        bytes: buf.length,
      },
      architecture: "armv6-m",
      baseAddressHex: "0x08000000",
      vectorTableOffset: 0,
      maxEntries: 16,
      tableBytes: buf,
      ...noSvdInput(),
    });
    expect(parsed.ok).toBe(true);
    if (!parsed.ok) return;
    const report = parsed.value;
    for (const reservedSlot of [4, 5, 6, 12]) {
      expect(report.arm_entries[reservedSlot]).toMatchObject({
        kind: "reserved",
        name: null,
        name_basis: "architecture_manual",
        target_code_address: null,
        status: "nonzero_reserved",
      });
      expect(
        report.anomalies.some((a) =>
          a.includes(
            `Architecturally reserved slot ${String(reservedSlot)} is non-zero`,
          ),
        ),
      ).toBe(true);
    }
    expect(report.arm_entries[11]).toMatchObject({
      kind: "system_exception",
      name: "SVCall",
      status: "active",
    });
  });

  it("refuses DOCTYPE in svd_xml and flags unaligned VTOR offsets", () => {
    const doctypeSvd = `<!DOCTYPE device SYSTEM "x.dtd"><device><peripherals/></device>`;
    expect(parseSvdInterruptMap(doctypeSvd).ok).toBe(false);

    const buf = Buffer.alloc(64, 0);
    buf.writeUInt32LE(0x20010000, 0x20);
    buf.writeUInt32LE(0x08000101, 0x24);
    const parsed = parseFirmwareVectorTable({
      artifact: { path: "/tmp/u.bin", sha256: "b".repeat(64), bytes: 64 },
      architecture: "armv7-m",
      baseAddressHex: "0x08000000",
      vectorTableOffset: 0x20,
      maxEntries: 8,
      tableBytes: buf.subarray(0x20),
      ...noSvdInput(),
    });
    expect(parsed.ok).toBe(true);
    if (!parsed.ok) return;
    expect(parsed.value.vtor_aligned).toBe(false);
    expect(
      parsed.value.anomalies.some((a) => a.includes("not 128-byte aligned")),
    ).toBe(true);
  });

  it("deduplicates conflicting SVD IRQ declarations in linear time and bounds expanded SVD names", () => {
    const interruptsXml = Array.from(
      { length: 2500 },
      (_, idx) =>
        `<interrupt><name>IRQ0_ALT_${String(idx % 1250)}</name><value>0</value></interrupt>`,
    ).join("");
    const manyConflictsSvd = `<device><peripherals><peripheral><name>MUX</name>${interruptsXml}</peripheral></peripherals></device>`;
    const deduped = parseSvdInterruptMap(manyConflictsSvd);
    expect(deduped.ok).toBe(true);
    if (!deduped.ok) return;
    const irq0 = deduped.value.byIrq.get(0);
    expect(irq0?.primaryName).toBeNull();
    expect(irq0?.ambiguousNames).toHaveLength(1250);
    expect(irq0?.ambiguousNames[0]).toBe("MUX:IRQ0_ALT_0");

    const longPeriph = "P".repeat(4096);
    const repeatedIrqs = Array.from(
      { length: 64 },
      (_, idx) =>
        `<interrupt><name>I${String(idx)}</name><value>${String(idx)}</value></interrupt>`,
    ).join("");
    const expansionSvd = `<device><peripherals><peripheral><name>${longPeriph}</name>${repeatedIrqs}</peripheral></peripherals></device>`;
    const refusedSvd = parseSvdInterruptMap(expansionSvd, {
      maxExpandedChars: 16_384,
    });
    expect(refusedSvd.ok).toBe(false);
    if (!refusedSvd.ok && refusedSvd.error.failure.kind === "limit") {
      expect(refusedSvd.error.failure.limit.name).toBe(
        "max_svd_expanded_chars",
      );
    }

    const nodeRefused = parseSvdInterruptMap(SAMPLE_SVD, { maxXmlNodes: 5 });
    expect(nodeRefused.ok).toBe(false);
    if (!nodeRefused.ok && nodeRefused.error.failure.kind === "limit") {
      expect(nodeRefused.error.failure.limit).toEqual({
        name: "max_svd_xml_nodes",
        maximum: 5,
      });
    }

    const invalidIrqs = Array.from(
      { length: 32 },
      () => `<interrupt><value>5</value></interrupt>`,
    ).join("");
    const rejectedExpansionSvd = `<device><peripherals><peripheral><name>${longPeriph}</name>${invalidIrqs}</peripheral></peripherals></device>`;
    const rejectedRefused = parseSvdInterruptMap(rejectedExpansionSvd, {
      maxExpandedChars: 16_384,
    });
    expect(rejectedRefused.ok).toBe(false);
    if (!rejectedRefused.ok && rejectedRefused.error.failure.kind === "limit") {
      expect(rejectedRefused.error.failure.limit.name).toBe(
        "max_svd_expanded_chars",
      );
    }

    const namelessPeriphRefused = parseSvdInterruptMap(
      `<device><peripherals><peripheral><interrupt><name>X</name><value>0</value></interrupt></peripheral></peripherals></device>`,
      { maxExpandedChars: 32 },
    );
    expect(namelessPeriphRefused.ok).toBe(false);
    if (
      !namelessPeriphRefused.ok &&
      namelessPeriphRefused.error.failure.kind === "limit"
    ) {
      expect(namelessPeriphRefused.error.failure.limit.name).toBe(
        "max_svd_expanded_chars",
      );
    }
  });
});

describe("parseFirmwareVectorTable RISC-V mtvec", () => {
  it("decodes JAL, C.J, and odd-immediate AUIPC+JALR slots while keeping reset_code_address null", () => {
    const buf = Buffer.alloc(20 * 4, 0);
    buf.writeUInt32LE(0x2000006f, 0);
    buf.writeUInt32LE(0x3000006f, 3 * 4);
    buf.writeUInt32LE(0x4000006f, 7 * 4);
    buf.writeUInt16LE(0xa801, 11 * 4);
    buf.writeUInt32LE(0x00001297, 16 * 4);
    buf.writeUInt32LE((0x101 << 20) | (5 << 15) | 0x67, 17 * 4);

    const parsed = parseFirmwareVectorTable({
      artifact: {
        path: "/tmp/rv.bin",
        sha256: "c".repeat(64),
        bytes: buf.length,
      },
      architecture: "riscv",
      baseAddressHex: "0x80000000",
      vectorTableOffset: 0,
      maxEntries: 20,
      tableBytes: buf,
      ...noSvdInput(),
    });
    expect(parsed.ok).toBe(true);
    if (!parsed.ok) return;
    const report = parsed.value;
    expect(firmwareVectorTableSchema.safeParse(report).success).toBe(true);
    expect(report.riscv_table_shape).toBe("vectored_jumps");
    expect(report.reset_code_address).toBeNull();
    expect(report.trap_entry_address).toBe("0x80000200");
    expect(report.riscv_slots[3]).toMatchObject({
      cause_code: 3,
      name: "MachineSoftwareInterrupt",
      name_basis: "architecture_manual",
      encoding: "jal",
      target_code_address: "0x8000030c",
    });
    expect(report.riscv_slots[7]).toMatchObject({
      cause_code: 7,
      name: "MachineTimerInterrupt",
      target_code_address: "0x8000041c",
    });
    expect(report.riscv_slots[11]).toMatchObject({
      cause_code: 11,
      name: "MachineExternalInterrupt",
      encoding: "c_j",
      target_code_address: "0x8000003c",
    });
    expect(report.riscv_slots[16]).toMatchObject({
      cause_code: 16,
      encoding: "auipc_jalr",
      target_code_address: "0x80001140",
    });
    expect(report.svd_interrupts.unmapped_active_irq_count).toBe(1);
  });

  it("pairs AUIPC+JALR up to 0xfffffff8..0xffffffff and refuses pairs that cross 0xffffffff", () => {
    const auipcX5 = 0x0000_0297;
    const jalrX0X5 = (0x10 << 20) | (5 << 15) | 0x67;

    const fitsBuf = Buffer.alloc(16, 0);
    fitsBuf.writeUInt32LE(auipcX5, 0);
    fitsBuf.writeUInt32LE(jalrX0X5, 4);
    const fits = parseFirmwareVectorTable({
      artifact: {
        path: "/tmp/rv-top-fits.bin",
        sha256: "f".repeat(64),
        bytes: fitsBuf.length,
      },
      architecture: "riscv",
      baseAddressHex: "0xfffffff8",
      vectorTableOffset: 0,
      maxEntries: 8,
      tableBytes: fitsBuf,
      ...noSvdInput(),
    });
    expect(fits.ok).toBe(true);
    if (!fits.ok) return;
    expect(fits.value.examined_entries).toBe(2);
    expect(fits.value.riscv_slots[0]).toMatchObject({
      slot_address: "0xfffffff8",
      encoding: "auipc_jalr",
      raw_words: ["0x297", "0x1028067"],
      target_code_address: "0x8",
    });
    expect(fits.value.riscv_table_shape).toBe("single_entry_or_inline");

    const wrapsBuf = Buffer.alloc(16, 0);
    wrapsBuf.writeUInt32LE(auipcX5, 0);
    wrapsBuf.writeUInt32LE(jalrX0X5, 4);
    const wraps = parseFirmwareVectorTable({
      artifact: {
        path: "/tmp/rv-top-wraps.bin",
        sha256: "e".repeat(64),
        bytes: wrapsBuf.length,
      },
      architecture: "riscv",
      baseAddressHex: "0xfffffffc",
      vectorTableOffset: 0,
      maxEntries: 8,
      tableBytes: wrapsBuf,
      ...noSvdInput(),
    });
    expect(wraps.ok).toBe(true);
    if (!wraps.ok) return;
    expect(wraps.value.examined_entries).toBe(1);
    expect(wraps.value.riscv_slots[0]).toMatchObject({
      slot_address: "0xfffffffc",
      encoding: "unrecognized",
      raw_words: ["0x297"],
      decoded_mnemonic: null,
      target_code_address: null,
    });
    expect(wraps.value.riscv_table_shape).toBe("empty_or_unrecognized");
  });
});

describe("parseFirmwareVectorTable variant rules", () => {
  const parse = (
    tableBytes: Buffer,
    architecture: Parameters<
      typeof parseFirmwareVectorTable
    >[0]["architecture"],
    baseAddressHex = "0x08000000",
    svd?: SvdInterruptMap,
  ) => {
    const parsed = parseFirmwareVectorTable({
      artifact: {
        path: "/tmp/fw.bin",
        sha256: "b".repeat(64),
        bytes: tableBytes.length,
      },
      architecture,
      baseAddressHex,
      vectorTableOffset: 0,
      maxEntries: 256,
      tableBytes,
      svdSupplied: svd !== undefined,
      svdMap: svd?.byIrq ?? new Map(),
      svdSkipped: svd?.skipped ?? [],
    });
    if (!parsed.ok) throw new Error(parsed.error.message);
    expect(firmwareVectorTableSchema.safeParse(parsed.value).success).toBe(
      true,
    );
    return parsed.value;
  };

  it("names only ARMv6-M's exceptions on ARMv8-M Baseline", () => {
    const table = Buffer.alloc(16 * 4);
    table.writeUInt32LE(0x2000_8000, 0);
    const report = parse(table, "armv8-m.base");
    expect(
      [4, 5, 6, 7, 12].map((slot) => report.arm_entries[slot]?.kind),
    ).toEqual(["reserved", "reserved", "reserved", "reserved", "reserved"]);
    const mainline = parse(table, "armv8-m.main");
    expect(
      [4, 5, 6, 7, 12].map((slot) => mainline.arm_entries[slot]?.name),
    ).toEqual([
      "MemManage",
      "BusFault",
      "UsageFault",
      "SecureFault",
      "DebugMonitor",
    ]);
  });

  it("reports ARMv6-M VTOR alignment as unknown and checks the 128-byte minimum elsewhere", () => {
    const table = Buffer.alloc(16 * 4);
    table.writeUInt32LE(0x2000_8000, 0);
    expect(parse(table, "armv6-m", "0x08000040").vtor_aligned).toBeNull();
    expect(parse(table, "armv7-m", "0x08000040").vtor_aligned).toBe(false);
    expect(parse(table, "armv7-m", "0x08000080").vtor_aligned).toBe(true);
  });

  it("stops at the end of the 32-bit address space instead of wrapping slot addresses", () => {
    const table = Buffer.alloc(256 * 4);
    table.writeUInt32LE(0x2000_8000, 0);
    const report = parse(table, "armv7-m", "0xffffff00");
    expect(report.examined_entries).toBe(64);
    expect(report.arm_entries.at(-1)?.slot_address).toBe("0xfffffffc");
    expect(report.coverage.status).toBe("partial");
    expect(report.limitations.join("\n")).toContain(
      "past the end of the 32-bit address space",
    );
  });

  it("flags an initial stack pointer whose low two bits the processor ignores", () => {
    const table = Buffer.alloc(16 * 4);
    table.writeUInt32LE(0x2000_8002, 0);
    expect(parse(table, "armv7-m").anomalies.join("\n")).toContain(
      "not word-aligned",
    );
  });

  it("reports CMSIS-SVD interrupts it cannot bind instead of dropping them", () => {
    const svd = parseSvdInterruptMap(`<device><peripherals>
      <peripheral><name>UART0</name>
        <interrupt><name>UART0_IRQ</name><value>0X1F</value></interrupt>
        <interrupt><name>UART0_ERR</name><value>-3</value></interrupt>
        <interrupt><name>UART0_WAKE</name></interrupt>
        <interrupt><value>5</value></interrupt>
        <interrupt><value>-9</value></interrupt>
        <interrupt></interrupt>
      </peripheral>
      <peripheral><interrupt><name>ORPHAN</name><value>4</value></interrupt></peripheral>
    </peripherals></device>`);
    if (!svd.ok) throw new Error(svd.error.message);
    expect([...svd.value.byIrq.keys()]).toEqual([31]);
    expect(svd.value.skipped).toEqual([
      'CMSIS-SVD interrupt UART0_ERR of peripheral UART0 has value "-3", which is not a non-negative integer; it was not bound.',
      "CMSIS-SVD interrupt UART0_WAKE of peripheral UART0 has no <value>; it was not bound.",
      'CMSIS-SVD interrupt with <value> "5" of peripheral UART0 has no <name>; it was not bound.',
      'CMSIS-SVD interrupt of peripheral UART0 has no <name> and value "-9", which is not a non-negative integer; it was not bound.',
      "CMSIS-SVD interrupt of peripheral UART0 has no <name> and no <value>; it was not bound.",
      "CMSIS-SVD peripheral 1 has no <name>; its 1 interrupt declaration(s) were not bound.",
    ]);
    const table = Buffer.alloc(48 * 4);
    table.writeUInt32LE(0x2000_8000, 0);
    const report = parse(table, "armv7-m", "0x08000000", svd.value);
    expect(
      report.anomalies.filter(
        (item) =>
          item.includes("was not bound") || item.includes("were not bound"),
      ),
    ).toHaveLength(6);
  });

  it("states RISC-V dispatch, CLIC and SVD numbering assumptions", () => {
    const table = Buffer.alloc(32 * 4);
    const limitations = parse(table, "riscv", "0x40000000", {
      byIrq: new Map(),
      skipped: [],
    }).limitations.join("\n");
    expect(limitations).toContain(
      "slot 0 also receives every synchronous exception",
    );
    expect(limitations).toContain("CLIC table");
    expect(limitations).toContain("mcause codes 16 and up");
  });
});

describe("vector table size and SVD duplicate rules", () => {
  it("decodes a single-instruction RISC-V table and still requires InitialSP and Reset on ARM", () => {
    const jal = Buffer.alloc(4);
    jal.writeUInt32LE(0x0080_006f, 0);
    const options = {
      artifact: { path: "/tmp/one.bin", sha256: "c".repeat(64), bytes: 4 },
      baseAddressHex: "0x40000000",
      vectorTableOffset: 0,
      maxEntries: 1,
      tableBytes: jal,
      ...noSvdInput(),
    } as const;
    const riscv = parseFirmwareVectorTable({
      ...options,
      architecture: "riscv",
    });
    expect(riscv.ok && riscv.value.trap_entry_address).toBe("0x40000008");
    const arm = parseFirmwareVectorTable({
      ...options,
      architecture: "armv7-m",
    });
    expect(arm.ok).toBe(false);
    if (!arm.ok) expect(arm.error.message).toContain("fewer than 8 bytes");
  });

  it("records the full 8-byte AUIPC+JALR extent in table_file_range and coverage when max_entries is 1", () => {
    const pair = Buffer.alloc(16);
    pair.writeUInt32LE(0x0000_1297, 4);
    pair.writeUInt32LE((0x20 << 20) | (5 << 15) | 0x67, 8);
    const parsed = parseFirmwareVectorTable({
      artifact: { path: "/tmp/pair.bin", sha256: "d".repeat(64), bytes: 12 },
      architecture: "riscv",
      baseAddressHex: "0x80000000",
      vectorTableOffset: 4,
      maxEntries: 1,
      tableBytes: pair.subarray(4, 12),
      ...noSvdInput(),
    });
    expect(parsed.ok).toBe(true);
    if (!parsed.ok) return;
    expect(parsed.value.examined_entries).toBe(1);
    expect(parsed.value.table_file_range).toEqual({ start: 4, end: 12 });
    expect(parsed.value.coverage).toEqual({
      status: "complete",
      examined_bytes: 8,
      available_from_offset_bytes: 8,
    });
    expect(parsed.value.trap_entry_address).toBe("0x80001024");
  });

  it("binds repeated declarations once, including across <peripheral> elements with one name", () => {
    const repeats =
      "<interrupt><name>IRQ</name><value>3</value></interrupt>".repeat(3);
    const svd = `<device><peripherals>
      <peripheral><name>UART</name>${repeats}</peripheral>
      <peripheral><name>UART</name>${repeats}<interrupt><name>ERR</name><value>3</value></interrupt></peripheral>
    </peripherals></device>`;
    const parsed = parseSvdInterruptMap(svd);
    if (!parsed.ok) throw new Error(parsed.error.message);
    expect(parsed.value.byIrq.get(3)?.ambiguousNames).toEqual([
      "UART:IRQ",
      "UART:ERR",
    ]);
  });
});

describe("stored vector-table slot counts", () => {
  const report = (architecture: "armv7-m" | "riscv", tableBytes: Buffer) => {
    const parsed = parseFirmwareVectorTable({
      artifact: {
        path: "/tmp/counts.bin",
        sha256: "e".repeat(64),
        bytes: tableBytes.length,
      },
      architecture,
      baseAddressHex: "0x08000000",
      vectorTableOffset: 0,
      maxEntries: 64,
      tableBytes,
      ...noSvdInput(),
    });
    if (!parsed.ok) throw new Error(parsed.error.message);
    return parsed.value;
  };

  it("counts active ARM entries and recognized RISC-V slots once, matching the slots", () => {
    const arm = Buffer.alloc(20 * 4);
    arm.writeUInt32LE(0x2000_8000, 0);
    arm.writeUInt32LE(0x0800_0201, 4);
    arm.writeUInt32LE(0x0800_0300, 8);
    arm.writeUInt32LE(0x0800_0301, 12);
    arm.writeUInt32LE(0xffff_ffff, 16 * 4); // IRQ 0, erased
    arm.writeUInt32LE(0x0800_0401, 17 * 4); // IRQ 1, active
    const armReport = report("armv7-m", arm);
    expect(armReport.active_arm_entry_count).toBe(3);
    expect(armReport.recognized_riscv_slot_count).toBe(0);
    expect(vectorTableCountsMatch(armReport)).toBe(true);

    const riscv = Buffer.alloc(4 * 4);
    riscv.writeUInt32LE(0x0080_006f, 0);
    riscv.writeUInt32LE(0x1234_5678, 4);
    riscv.writeUInt32LE(0x0040_006f, 8);
    const riscvReport = report("riscv", riscv);
    expect(riscvReport.recognized_riscv_slot_count).toBe(2);
    expect(riscvReport.active_arm_entry_count).toBe(0);
    expect(vectorTableCountsMatch(riscvReport)).toBe(true);

    expect(
      vectorTableCountsMatch({ ...armReport, active_arm_entry_count: 2 }),
    ).toBe(false);
  });
});

describe("parseFirmwareVectorTable ARM A/R, AVR, and M68000", () => {
  it("disassembles classic ARM A/R B, LDR pc literal-pool loads (including Thumb interworking), self-loops, and exception returns", () => {
    const buf = Buffer.alloc(64, 0);
    buf.writeUInt32LE(0xea00_003e, 0);
    buf.writeUInt32LE(0xeaff_fffe, 4);
    buf.writeUInt32LE(0xe59f_f018, 8);
    buf.writeUInt32LE(0xe59f_f018, 12);
    buf.writeUInt32LE(0xe59f_f014, 16);
    buf.writeUInt32LE(0x0000_0000, 20);
    buf.writeUInt32LE(0xe25e_f004, 24);
    buf.writeUInt32LE(0xe3a0_fb01, 28);
    buf.writeUInt32LE(0x0040_0201, 0x28);
    buf.writeUInt32LE(0x0040_0300, 0x2c);

    const parsed = parseFirmwareVectorTable({
      artifact: {
        path: "/tmp/arm9.bin",
        sha256: "b".repeat(64),
        bytes: buf.length,
      },
      architecture: "arm-a-r",
      baseAddressHex: "0x00000000",
      vectorTableOffset: 0,
      maxEntries: 16,
      tableBytes: buf,
      ...noSvdInput(),
    });

    expect(parsed.ok).toBe(true);
    if (!parsed.ok) return;
    const r = parsed.value;
    expect(firmwareVectorTableSchema.safeParse(r).success).toBe(true);
    expect(vectorTableCountsMatch(r)).toBe(true);
    expect(r.vtor_aligned).toBe(true);
    expect(r.examined_entries).toBe(8);
    expect(r.reset_code_address).toBe("0x100");
    expect(r.recognized_arm_ar_slot_count).toBe(5);
    expect(r.table_file_range).toEqual({ start: 0, end: 0x30 });
    expect(r.arm_ar_slots[1]).toMatchObject({
      name: "UndefinedInstruction",
      encoding: "b",
      self_loop: true,
      target_code_address: "0x4",
    });
    expect(r.arm_ar_slots[2]).toMatchObject({
      name: "SupervisorCall",
      encoding: "ldr_pc_literal",
      literal_pool_address: "0x28",
      literal_word: "0x400201",
      thumb_interworking: null,
      target_code_address: null,
    });
    expect(r.arm_ar_slots[6]).toMatchObject({
      name: "IRQ",
      encoding: "exception_return",
      decoded_mnemonic: "subs pc, lr, #0x4",
      target_code_address: null,
    });
    expect(r.arm_ar_slots[7]).toMatchObject({
      name: "FIQ",
      encoding: "mov_pc_imm",
      target_code_address: "0x400",
    });
    expect(r.shared_handler_groups).toEqual([
      {
        target_code_address: "0x400300",
        slot_count: 2,
        slot_indices: [3, 4],
      },
    ]);
  });

  it.each([
    ["ffcf", "0x7ffffe", 2, 1, 2, "0x7ffffe"],
    ["ffcfffff0c940000", "0x7ffffe", 2, 1, 2, "0x7ffffe"],
    ["ffcfffff0c940000", "0x7ffffc", null, 1, 4, "0x7ffffc"],
    ["ffcfffff0c940000", "0x7ffff8", 4, 2, 8, "0x7ffff8"],
    ["ffcfffff1234", "0x7fffff", null, 0, 0, null],
  ] as const)(
    "bounds AVR slot detection for %s at %s",
    (hex, baseAddressHex, width, count, examined, reset) => {
      const tableBytes = Buffer.from(hex, "hex");
      const parsed = parseFirmwareVectorTable({
        artifact: {
          path: "/tmp/top.bin",
          sha256: "e".repeat(64),
          bytes: tableBytes.length + 2,
        },
        architecture: "avr",
        baseAddressHex: "0x" + (Number(baseAddressHex) - 2).toString(16),
        vectorTableOffset: 2,
        maxEntries: 4,
        tableBytes,
        ...noSvdInput(),
      });
      if (!parsed.ok) throw parsed.error;
      expect(parsed.value).toMatchObject({
        avr_slot_bytes: width,
        examined_entries: count,
        reset_code_address: reset,
        table_file_range: { start: 2, end: 2 + examined },
        coverage: {
          status: examined === tableBytes.length ? "complete" : "partial",
          examined_bytes: examined,
          available_from_offset_bytes: tableBytes.length,
        },
      });
    },
  );

  it.each([
    ["0xffffffe0", 32, "0x1000"],
    ["0xffffffe2", 28, null],
  ] as const)(
    "bounds ARM A/R vector literal reads at %s",
    (baseAddressHex, examined, target) => {
      const tableBytes = Buffer.alloc(32);
      tableBytes.writeUInt32LE(0xe59f_f014, 0);
      tableBytes.writeUInt32LE(0x1000, 28);
      const parsed = parseFirmwareVectorTable({
        artifact: {
          path: "/tmp/literal.bin",
          sha256: "a".repeat(64),
          bytes: tableBytes.length,
        },
        architecture: "arm-a-r",
        baseAddressHex,
        vectorTableOffset: 0,
        maxEntries: 16,
        tableBytes,
        ...noSvdInput(),
      });
      if (!parsed.ok) throw parsed.error;
      expect(parsed.value.reset_code_address).toBe(target);
      expect(parsed.value.arm_ar_slots[0]?.literal_word).toBe(target);
      expect(parsed.value.coverage.examined_bytes).toBe(examined);
    },
  );

  it.each([
    ["01c00000", 4, "0x4"],
    ["01c01124", 4, "0x4"],
    ["01c0000011241fbe", 6, "0x4"],
    ["01c00000112400c0", 6, "0x4"],
    ["01c0000001c01fbe", 8, "0x4"],
    ["01c0000001c000c0", 8, "0x4"],
    ["01c0ffff01c001c0", 8, "0x4"],
    ["03c0000001c0000011241fbe", 10, "0x8"],
  ] as const)("keeps AVR slot width ambiguous with %s", (hex, end, reset) => {
    const tableBytes = Buffer.from(hex, "hex");
    const parsed = parseFirmwareVectorTable({
      artifact: {
        path: "/tmp/padded.bin",
        sha256: "e".repeat(64),
        bytes: tableBytes.length,
      },
      architecture: "avr",
      baseAddressHex: "0x0",
      vectorTableOffset: 0,
      maxEntries: 4,
      tableBytes,
      ...noSvdInput(),
    });
    if (!parsed.ok) throw parsed.error;
    expect(parsed.value).toMatchObject({
      avr_slot_bytes: null,
      examined_entries: 1,
      reset_code_address: reset,
      coverage: { status: "partial", examined_bytes: end },
    });
    for (const messages of [parsed.value.anomalies, parsed.value.limitations]) {
      expect(messages).toContainEqual(
        expect.stringMatching(/avr_slot_bytes.*max_entries/),
      );
    }
  });

  it("disassembles AVR 4-byte JMP and 2-byte RJMP/RETI flash interrupt vectors", () => {
    const svd = parseSvdInterruptMap(
      "<device><peripherals><peripheral><name>EXT</name><interrupt><name>INT0</name><value>0</value></interrupt></peripheral></peripherals></device>",
    );
    if (!svd.ok) throw svd.error;

    const mega = Buffer.alloc(16, 0);
    mega.writeUInt16LE(0x940c, 0);
    mega.writeUInt16LE(0x0040, 2);
    mega.writeUInt16LE(0xc020, 4);
    mega.writeUInt16LE(0x0000, 6);
    mega.writeUInt16LE(0x940c, 8);
    mega.writeUInt16LE(0x0050, 10);
    mega.writeUInt16LE(0x9518, 12);
    mega.writeUInt16LE(0x0000, 14);

    const parsed = parseFirmwareVectorTable({
      artifact: {
        path: "/tmp/atmega328p.bin",
        sha256: "c".repeat(64),
        bytes: mega.length,
      },
      architecture: "avr",
      baseAddressHex: "0x00000000",
      vectorTableOffset: 0,
      maxEntries: 4,
      tableBytes: mega,
      svdSupplied: true,
      svdMap: svd.value.byIrq,
      svdSkipped: [],
    });

    expect(parsed.ok).toBe(true);
    if (!parsed.ok) return;
    const r = parsed.value;
    expect(firmwareVectorTableSchema.safeParse(r).success).toBe(true);
    expect(vectorTableCountsMatch(r)).toBe(true);
    expect(r.avr_slot_bytes).toBe(4);
    expect(r.reset_code_address).toBe("0x80");
    expect(r.recognized_avr_slot_count).toBe(3);
    expect(r.avr_slots[0]).toMatchObject({
      name: "RESET",
      encoding: "jmp",
      target_code_address: "0x80",
    });
    expect(r.avr_slots[1]).toMatchObject({
      irq_number: 0,
      name: "INT0",
      name_basis: "explicit_profile",
      encoding: "rjmp",
      target_code_address: "0x46",
    });
    expect(r.avr_slots[3]).toMatchObject({
      irq_number: 2,
      encoding: "reti",
      target_code_address: null,
    });
  });

  it("decodes Motorola 68000 big-endian exception, autovector, TRAP, and user vectors while flagging odd addresses", () => {
    const buf = Buffer.alloc(68 * 4, 0);
    buf.writeUInt32BE(0x00ff_fffe, 0);
    buf.writeUInt32BE(0x0000_0400, 4);
    buf.writeUInt32BE(0x0000_0500, 8);
    buf.writeUInt32BE(0x0000_0500, 12);
    buf.writeUInt32BE(0x0000_0601, 4 * 4);
    buf.writeUInt32BE(0x0000_0700, 28 * 4);
    buf.writeUInt32BE(0x0000_0800, 32 * 4);
    buf.writeUInt32BE(0x0000_0900, 64 * 4);

    const parsed = parseFirmwareVectorTable({
      artifact: {
        path: "/tmp/m68k.bin",
        sha256: "d".repeat(64),
        bytes: buf.length,
      },
      architecture: "m68k",
      baseAddressHex: "0x00000000",
      vectorTableOffset: 0,
      maxEntries: 68,
      tableBytes: buf,
      ...noSvdInput(),
    });

    expect(parsed.ok).toBe(true);
    if (!parsed.ok) return;
    const r = parsed.value;
    expect(firmwareVectorTableSchema.safeParse(r).success).toBe(true);
    expect(vectorTableCountsMatch(r)).toBe(true);
    expect(r.initial_stack_pointer).toBe("0xfffffe");
    expect(r.reset_code_address).toBe("0x400");
    expect(r.active_m68k_entry_count).toBe(6);
    expect(r.m68k_entries[4]).toMatchObject({
      name: "IllegalInstruction",
      status: "invalid_odd_code_address",
      target_code_address: "0x601",
    });
    expect(r.m68k_entries[28]).toMatchObject({
      name: "Level4Autovector",
      status: "active",
      target_code_address: "0x700",
    });
    expect(r.m68k_entries[32]).toMatchObject({
      kind: "trap_vector",
      name: "TRAP0",
      status: "active",
      target_code_address: "0x800",
    });
    expect(r.m68k_entries[64]).toMatchObject({
      kind: "user_device_vector",
      irq_number: 0,
      status: "active",
      target_code_address: "0x900",
    });
    expect(r.anomalies.some((a) => a.includes("odd address 0x601"))).toBe(true);
  });

  it("handles AVR RJMP;NOP + zeroed IRQ + JMP stride, ambiguous AVR stride with explicit avrSlotBytes, upper-bound RJMP wrap, ARM A/R 0x0 literal targets, and legacy saved Evidence views", async () => {
    const {
      firmwareVectorTableViewRequestSchema,
      projectFirmwareVectorTableView,
    } = await import("../analysisView/firmwareVectorTableView.js");

    const legacySaved = {
      artifact: {
        path: "/tmp/legacy.bin",
        sha256: "e".repeat(64),
        bytes: 64,
      },
      architecture: "armv7-m",
      base_address: "0x8000000",
      vector_table_offset: 0,
      vector_table_address: "0x8000000",
      vtor_aligned: true,
      examined_entries: 2,
      table_file_range: { start: 0, end: 8 },
      coverage: {
        status: "complete",
        examined_bytes: 8,
        available_from_offset_bytes: 8,
      },
      initial_stack_pointer: "0x20010000",
      reset_code_address: "0x8000100",
      trap_entry_address: null,
      riscv_table_shape: null,
      arm_entries: [
        {
          slot_index: 0,
          file_offset: 0,
          slot_address: "0x8000000",
          kind: "initial_stack_pointer",
          exception_number: null,
          irq_number: null,
          name: "InitialSP",
          name_basis: "architecture_manual",
          peripheral_name: null,
          ambiguous_profile_names: [],
          raw_word: "0x20010000",
          target_code_address: null,
          thumb_bit_set: null,
          status: "stack_pointer",
        },
        {
          slot_index: 1,
          file_offset: 4,
          slot_address: "0x8000004",
          kind: "system_exception",
          exception_number: 1,
          irq_number: null,
          name: "Reset",
          name_basis: "architecture_manual",
          peripheral_name: null,
          ambiguous_profile_names: [],
          raw_word: "0x8000101",
          target_code_address: "0x8000100",
          thumb_bit_set: true,
          status: "active",
        },
      ],
      active_arm_entry_count: 1,
      riscv_slots: [],
      recognized_riscv_slot_count: 0,
      shared_handler_groups: [],
      svd_interrupts: {
        supplied: false,
        mapped_irq_count: 0,
        ambiguous_irq_count: 0,
        unmapped_active_irq_count: 0,
      },
      anomalies: [],
      limitations: [],
    };
    const frozenLegacy = Object.freeze({ ...legacySaved });
    const parent = {
      evidenceId: `ev_${"a".repeat(64)}`,
      operation: "inspect_firmware_vector_table",
      predicateType: "https://rea.dev/attestations/evidence/v1",
      normalizedResult: frozenLegacy,
      limitations: [],
      parameters: {},
    };
    const summaryRes = projectFirmwareVectorTableView(parent, {
      kind: "summary",
    });
    expect(summaryRes.ok).toBe(true);
    if (summaryRes.ok && summaryRes.value.kind === "summary") {
      expect(summaryRes.value.summary.avr_slot_bytes).toBeNull();
      expect(summaryRes.value.summary.arm_ar_slot_count).toBe(0);
    }
    const pageRes = projectFirmwareVectorTableView(
      parent,
      firmwareVectorTableViewRequestSchema.parse({
        kind: "firmware-vector-table",
        collection: "arm_entries",
        offset: 0,
        limit: 10,
      }),
    );
    expect(pageRes.ok).toBe(true);

    const avrMixed = Buffer.alloc(12, 0);
    avrMixed.writeUInt16LE(0xc010, 0);
    avrMixed.writeUInt16LE(0x0000, 2); // NOP
    avrMixed.writeUInt16LE(0x0000, 4);
    avrMixed.writeUInt16LE(0x0000, 6);
    avrMixed.writeUInt16LE(0x940c, 8);
    avrMixed.writeUInt16LE(0x0080, 10);
    const avrMixedRes = parseFirmwareVectorTable({
      artifact: { path: "/tmp/mixed.bin", sha256: "1".repeat(64), bytes: 12 },
      architecture: "avr",
      baseAddressHex: "0x00000000",
      vectorTableOffset: 0,
      maxEntries: 3,
      tableBytes: avrMixed,
      ...noSvdInput(),
    });
    expect(avrMixedRes.ok).toBe(true);
    if (avrMixedRes.ok) {
      expect(avrMixedRes.value.avr_slot_bytes).toBe(4);
      expect(avrMixedRes.value.avr_slots).toHaveLength(3);
      expect(avrMixedRes.value.avr_slots[2]).toMatchObject({
        irq_number: 1,
        encoding: "jmp",
        target_code_address: "0x100",
      });
    }

    const avrAmb = Buffer.alloc(8, 0);
    avrAmb.writeUInt16LE(0xc000, 0); // RJMP .+0 at 0x7ffffe -> 0x800000 (wraps above 8 MiB!)
    const ambRes = parseFirmwareVectorTable({
      artifact: { path: "/tmp/amb.bin", sha256: "2".repeat(64), bytes: 8 },
      architecture: "avr",
      baseAddressHex: "0x007ffffe",
      vectorTableOffset: 0,
      maxEntries: 4,
      tableBytes: avrAmb,
      ...noSvdInput(),
    });
    expect(ambRes.ok).toBe(true);
    if (ambRes.ok) {
      expect(ambRes.value.avr_slot_bytes).toBe(2);
      expect(ambRes.value.coverage).toMatchObject({
        status: "partial",
        examined_bytes: 2,
      });
      expect(ambRes.value.avr_slots).toHaveLength(1);
      expect(ambRes.value.avr_slots[0]?.target_code_address).toBeNull();
    }
    const explicit2 = parseFirmwareVectorTable({
      artifact: { path: "/tmp/amb2.bin", sha256: "3".repeat(64), bytes: 8 },
      architecture: "avr",
      baseAddressHex: "0x00000000",
      vectorTableOffset: 0,
      avrSlotBytes: 2,
      maxEntries: 4,
      tableBytes: avrAmb,
      ...noSvdInput(),
    });
    expect(explicit2.ok && explicit2.value.avr_slot_bytes).toBe(2);
    if (explicit2.ok) expect(explicit2.value.avr_slots).toHaveLength(4);

    const armZero = Buffer.alloc(40, 0xff);
    armZero.writeUInt32LE(0xe59f_f018, 0);
    armZero.writeUInt32LE(0xe59f_f000, 0x18);
    armZero.writeUInt32LE(0x0000_0000, 0x20);
    const armZeroRes = parseFirmwareVectorTable({
      artifact: { path: "/tmp/arm0.bin", sha256: "4".repeat(64), bytes: 40 },
      architecture: "arm-a-r",
      baseAddressHex: "0x00000000",
      vectorTableOffset: 0,
      maxEntries: 8,
      tableBytes: armZero,
      ...noSvdInput(),
    });
    expect(armZeroRes.ok).toBe(true);
    if (armZeroRes.ok) {
      expect(armZeroRes.value.reset_code_address).toBe("0x0");
      expect(armZeroRes.value.recognized_arm_ar_slot_count).toBe(2);
      expect(armZeroRes.value.shared_handler_groups).toEqual([
        { target_code_address: "0x0", slot_count: 2, slot_indices: [0, 6] },
      ]);
    }

    const armOddMov = Buffer.alloc(32, 0xff);
    armOddMov.writeUInt32LE(0xe3a0_f081, 0);
    armOddMov.writeUInt32LE(0xe3a0_f080, 4);
    const armOddRes = parseFirmwareVectorTable({
      artifact: { path: "/tmp/armodd.bin", sha256: "5".repeat(64), bytes: 32 },
      architecture: "arm-a-r",
      baseAddressHex: "0x00000000",
      vectorTableOffset: 0,
      maxEntries: 8,
      tableBytes: armOddMov,
      ...noSvdInput(),
    });
    expect(armOddRes.ok).toBe(true);
    if (armOddRes.ok) {
      expect(armOddRes.value.reset_code_address).toBeNull();
      expect(armOddRes.value.arm_ar_slots[0]).toMatchObject({
        encoding: "mov_pc_imm",
        thumb_interworking: null,
        target_code_address: null,
      });
      expect(armOddRes.value.arm_ar_slots[1]).toMatchObject({
        encoding: "mov_pc_imm",
        thumb_interworking: false,
        target_code_address: "0x80",
      });
    }

    const avrLookahead = Buffer.alloc(4, 0);
    avrLookahead.writeUInt16LE(0xc004, 0);
    avrLookahead.writeUInt16LE(0x9518, 2);
    const avrLookaheadRes = parseFirmwareVectorTable({
      artifact: {
        path: "/tmp/lookahead.bin",
        sha256: "6".repeat(64),
        bytes: 4,
      },
      architecture: "avr",
      baseAddressHex: "0x00000000",
      vectorTableOffset: 0,
      maxEntries: 1,
      tableBytes: avrLookahead,
      ...noSvdInput(),
    });
    expect(avrLookaheadRes.ok).toBe(true);
    if (avrLookaheadRes.ok) {
      expect(avrLookaheadRes.value.avr_slot_bytes).toBe(2);
      expect(avrLookaheadRes.value.examined_entries).toBe(1);
      expect(avrLookaheadRes.value.table_file_range).toEqual({
        start: 0,
        end: 4,
      });
      expect(avrLookaheadRes.value.coverage).toEqual({
        status: "partial",
        examined_bytes: 4,
        available_from_offset_bytes: 4,
      });
    }

    const avrTruncatedJmp = Buffer.alloc(2, 0);
    avrTruncatedJmp.writeUInt16LE(0x940c, 0);
    const truncJmpRes = parseFirmwareVectorTable({
      artifact: {
        path: "/tmp/trunc-jmp.bin",
        sha256: "7".repeat(64),
        bytes: 2,
      },
      architecture: "avr",
      baseAddressHex: "0x00000000",
      vectorTableOffset: 0,
      maxEntries: 16,
      tableBytes: avrTruncatedJmp,
      ...noSvdInput(),
    });
    expect(truncJmpRes.ok).toBe(true);
    if (truncJmpRes.ok) {
      expect(truncJmpRes.value.avr_slot_bytes).toBe(4);
      expect(truncJmpRes.value.examined_entries).toBe(0);
      expect(truncJmpRes.value.coverage.status).toBe("partial");
      expect(
        truncJmpRes.value.anomalies.some((a) =>
          a.includes("incomplete 4-byte AVR vector slot"),
        ),
      ).toBe(true);
      expect(
        truncJmpRes.value.limitations.some((l) =>
          l.includes("shorter than one 4-byte AVR vector slot"),
        ),
      ).toBe(true);
    }

    const armUnalignedLdr = Buffer.alloc(36, 0xff);
    armUnalignedLdr.writeUInt32LE(0xe59f_f018, 0);
    armUnalignedLdr.writeUInt32LE(0xe59f_f000, 0x18); // IRQ -> [0x20] = 0x1002
    armUnalignedLdr.writeUInt32LE(0x0000_1002, 0x20);
    const unalignedLdrRes = parseFirmwareVectorTable({
      artifact: {
        path: "/tmp/arm-unaligned-ldr.bin",
        sha256: "8".repeat(64),
        bytes: 36,
      },
      architecture: "arm-a-r",
      baseAddressHex: "0x00000000",
      vectorTableOffset: 0,
      maxEntries: 8,
      tableBytes: armUnalignedLdr,
      ...noSvdInput(),
    });
    expect(unalignedLdrRes.ok).toBe(true);
    if (unalignedLdrRes.ok) {
      expect(unalignedLdrRes.value.reset_code_address).toBeNull();
      expect(unalignedLdrRes.value.recognized_arm_ar_slot_count).toBe(0);
      expect(unalignedLdrRes.value.shared_handler_groups).toEqual([]);
      expect(unalignedLdrRes.value.arm_ar_slots[0]).toMatchObject({
        encoding: "ldr_pc_literal",
        literal_word: "0x1002",
        thumb_interworking: false,
        target_code_address: null,
      });
    }

    const armPartial36 = Buffer.alloc(36, 0);
    armPartial36.writeUInt32LE(0xe59f_f018, 0);
    armPartial36.writeUInt32LE(0x0000_2000, 0x20);
    const armPartial36Res = parseFirmwareVectorTable({
      artifact: {
        path: "/tmp/arm-max1-36.bin",
        sha256: "9".repeat(64),
        bytes: 36,
      },
      architecture: "arm-a-r",
      baseAddressHex: "0x00000000",
      vectorTableOffset: 0,
      maxEntries: 1,
      tableBytes: armPartial36,
      ...noSvdInput(),
    });
    expect(armPartial36Res.ok).toBe(true);
    if (armPartial36Res.ok) {
      expect(armPartial36Res.value.examined_entries).toBe(1);
      expect(armPartial36Res.value.reset_code_address).toBe("0x2000");
      expect(armPartial36Res.value.coverage).toEqual({
        status: "partial",
        examined_bytes: 36,
        available_from_offset_bytes: 36,
      });
      expect(
        armPartial36Res.value.limitations.some((l) =>
          l.includes(
            "28 vector-table byte(s) past offset 4 were not decoded as vector slots",
          ),
        ),
      ).toBe(true);
    }
  });
});
