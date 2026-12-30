import { describe, expect, it } from "vitest";
import { hardwareInstructionChannelsResultSchema } from "./hardwareInstructionChannels.js";
import { analyzeProcedureHardwareInstructions } from "./hardwareInstructionClassifiers.js";

const procId = (name: string, address: string) => ({
  name,
  address,
  classification: null,
  body: { available: false as const, reason: "fixture" },
});

const classify = (
  architecture: Parameters<
    typeof analyzeProcedureHardwareInstructions
  >[0]["architecture"],
  rows: readonly (readonly [instruction: string, expected: string | null])[],
) => {
  const result = analyzeProcedureHardwareInstructions({
    procedure: procId("fixture", "0x1000"),
    architecture,
    instructions: rows.map(([instruction]) => instruction),
  });
  expect(
    hardwareInstructionChannelsResultSchema.safeParse(result).success,
  ).toBe(true);
  expect(
    result.channels.map((channel) => [
      channel.raw_instruction,
      [
        channel.mnemonic,
        channel.category,
        channel.direction,
        ...(channel.target === null ? [] : [channel.target]),
      ].join(" "),
    ]),
  ).toEqual(rows.filter(([, expected]) => expected !== null));
  expect(result.matched_instruction_count).toBe(result.channels.length);
  return result;
};

describe("analyzeProcedureHardwareInstructions ARM, AArch64, and RISC-V", () => {
  it("classifies ARM Cortex-M and CP15 system registers, interrupt masks, barriers, and sleep instructions", () => {
    const { channels } = classify("arm", [
      ["0x08000100: cpsid i", "cpsid interrupt_mask write CPS:I"],
      ["0x08000102: mrs r0, primask", "mrs system_register read PRIMASK"],
      ["0x08000106: msr msp_ns, r1", "msr system_register write MSP_NS"],
      [
        "0x0800010a: mcr p15, #0, r0, c12, c0, #0",
        "mcr coprocessor write P15:0,c12,c0,0",
      ],
      ["0x0800010e: dsb.w sy", "dsb.w memory_barrier control"],
      ["0x08000112: isb", "isb memory_barrier control"],
      ["0x08000116: wfi", "wfi power_or_wait control"],
      ["0x08000118: bx lr", null],
    ]);
    expect(channels[0]?.instruction_address).toBe("0x08000100");
    expect(channels[2]?.target_description).toBe(
      "Main Stack Pointer (Non-secure)",
    );
    expect(channels[3]?.target_description).toBe(
      "Vector Base Address Register (VBAR)",
    );
  });

  it("classifies conditional A32/T32 hardware instructions while retaining original mnemonics", () => {
    const { channels } = classify("arm", [
      [
        "0x8000: mrcne p15, #0, r0, c12, c0, #0",
        "mrcne coprocessor read P15:0,c12,c0,0",
      ],
      [
        "0x8004: mcrgt p15, #0, r0, c1, c0, #0",
        "mcrgt coprocessor write P15:0,c1,c0,0",
      ],
      ["0x8008: mrsne r0, cpsr", "mrsne system_register read CPSR"],
      ["0x800c: msreq cpsr_c, r1", "msreq system_register write CPSR_C"],
      ["0x8010: cpsie.w i", "cpsie.w interrupt_mask write CPS:I"],
      ["0x8014: wfene", "wfene power_or_wait control"],
      ["0x8018: wfine", "wfine power_or_wait control"],
      ["0x801c: sevne", "sevne power_or_wait control"],
      ["0x8020: svcne #0", "svcne privilege_or_trap control"],
      ["0x8024: addeq r0, r0, #1", null],
      ["0x8028: moveq r1, r2", null],
      ["0x802c: ldrne r3, [r0]", null],
      ["0x8030: bne 0x8000", null],
    ]);
    expect(
      channels.slice(0, 4).map(({ target_description }) => target_description),
    ).toEqual([
      "Vector Base Address Register (VBAR)",
      "System Control Register (SCTLR)",
      "Current Program Status Register",
      "Current Program Status Register (CPSR_C)",
    ]);
  });

  it("classifies AArch64 EL system registers and DC/IC/AT/TLBI maintenance without stripping hex-like mnemonics", () => {
    const { channels } = classify("arm64", [
      ["0x4000 mrs x0, CurrentEL", "mrs system_register read CURRENTEL"],
      ["0x4004 msr vbar_el1, x1", "msr system_register write VBAR_EL1"],
      [
        "0x4008 msr s3_0_c15_c2_0, x2",
        "msr system_register write S3_0_C15_C2_0",
      ],
      ["0x400c: dc civac, x0", "dc cache_or_tlb control CIVAC"],
      ["0x4010: dc zva, x1", "dc cache_or_tlb control ZVA"],
      ["0x4014: ic iallu", "ic cache_or_tlb control IALLU"],
      ["0x4018: at s1e1r, x0", "at cache_or_tlb control S1E1R"],
      ["0x401c: tlbi vmalle1", "tlbi cache_or_tlb control VMALLE1"],
      ["0x4020 eret", "eret privilege_or_trap control"],
    ]);
    expect(channels.slice(1, 4)).toMatchObject([
      { target_basis: "architecture_manual" },
      { target_basis: "numeric_encoding" },
      {
        instruction_address: "0x400c",
        target_basis: "architecture_manual",
      },
    ]);
  });

  it("classifies RISC-V CSR pseudo and explicit operations, keeping zero-source set/clear forms as reads", () => {
    classify("riscv", [
      ["0x80000000: csrrw x0, mtvec, a0", "csrrw csr write mtvec"],
      ["0x80000004: csrrs a1, mcause, x0", "csrrs csr read mcause"],
      ["0x80000008: csrsi mstatus, 8", "csrsi csr read_modify_write mstatus"],
      ["0x8000000c: csrsi mstatus, 0", "csrsi csr read mstatus"],
      ["0x80000010: csrci mstatus, 0x0", "csrci csr read mstatus"],
      ["0x80000014: csrs mstatus, zero", "csrs csr read mstatus"],
      ["0x80000018: csrc mie, x0", "csrc csr read mie"],
      ["0x8000001c: csrs mie, a0", "csrs csr read_modify_write mie"],
      ["0x80000020: csrw pmpcfg0, zero", "csrw csr write pmpcfg0"],
      ["0x80000024: sfence.vma", "sfence.vma cache_or_tlb control"],
      ["0x80000028: mret", "mret privilege_or_trap control"],
    ]);
  });
});

describe("analyzeProcedureHardwareInstructions Xtensa, MIPS, x86, address spaces, and controls", () => {
  it("classifies MIPS instructions that Ghidra marks as branch delay slots", () => {
    const result = analyzeProcedureHardwareInstructions({
      procedure: procId("reset", "0x80001000"),
      architecture: "mips",
      instructions: [
        "0x80001000: jal 0x80001040",
        "0x80001004: _mtc0 t0, Status",
        "0x80001008: beq a0, zero, 0x80001014",
        "0x8000100c: _di",
        "0x80001010: mfc0 t1, Cause",
        "0x80001014: bne a0, zero, 0x80001020",
        "0x80001018: _tlbwi",
        "0x8000101c: ehb",
        "0x80001020: beq a1, zero, 0x80001028",
        "0x80001024: _cache 0x1, 0x0(a0)",
        "0x80001028: jr ra",
        "0x8000102c: _ei",
      ],
    });
    expect(
      result.channels.map((channel) => [
        channel.instruction_index,
        channel.mnemonic,
        channel.direction,
        channel.target,
      ]),
    ).toEqual([
      [1, "mtc0", "write", "CP0:STATUS"],
      [3, "di", "read_modify_write", "CP0:Status.IE"],
      [4, "mfc0", "read", "CP0:CAUSE"],
      [6, "tlbwi", "control", null],
      [7, "ehb", "control", null],
      [9, "cache", "control", null],
      [11, "ei", "read_modify_write", "CP0:Status.IE"],
    ]);
    expect(result.channels[0]).toMatchObject({
      instruction_address: "0x80001004",
      raw_instruction: "0x80001004: _mtc0 t0, Status",
      category: "coprocessor",
    });
  });

  it("classifies MIPS syscall and break traps", () => {
    const { channels } = analyzeProcedureHardwareInstructions({
      procedure: procId("trap", "0x80001000"),
      architecture: "mips",
      instructions: ["syscall 0x0", "break 0x7", "_break 0x1c00"],
    });
    expect(
      channels.map(({ mnemonic, category }) => [mnemonic, category]),
    ).toEqual([
      ["syscall", "privilege_or_trap"],
      ["break", "privilege_or_trap"],
      ["break", "privilege_or_trap"],
    ]);
  });

  it("keeps the delay-slot prefix rule to MIPS", () => {
    const { channels } = analyzeProcedureHardwareInstructions({
      procedure: procId("arm64_sleep", "0x1000"),
      architecture: "arm64",
      instructions: ["0x1000: _wfi", "0x1004: wfi"],
    });
    expect(channels.map((channel) => channel.instruction_index)).toEqual([1]);
  });

  it("classifies Xtensa special registers, MIPS CP0, and x86 encodable imm8 vs DX-selected port I/O", () => {
    classify("xtensa", [
      ["rsil a2, 3", "rsil interrupt_mask read_modify_write PS.INTLEVEL"],
      ["rsr.ccount a3", "rsr.ccount special_register read CCOUNT"],
      ["wsr a4, vecbase", "wsr special_register write VECBASE"],
      ["memw", "memw memory_barrier control"],
    ]);
    classify("mips", [
      ["di", "di interrupt_mask read_modify_write CP0:Status.IE"],
      ["mfc0 $k0, $13", "mfc0 coprocessor read CP0:$13"],
      ["mtc0 $k0, $12, 0", "mtc0 coprocessor write CP0:$12,0"],
      ["eret", "eret privilege_or_trap control"],
    ]);
    const x86 = classify("x86_64", [
      ["0xfff00100: cli", "cli interrupt_mask write IF"],
      ["0xfff00101: out 0x70, al", "out port_io write 0x70"],
      ["0xfff00103: in al, 0x60", "in port_io read 0x60"],
      ["0xfff00105: out 80h, al", "out port_io write 0x80"],
      ["0xfff00107: in al, 0EDh", "in port_io read 0xed"],
      ["0xfff00109: outb %al, $0x80", "outb port_io write 0x80"],
      ["0xfff0010b: out #0x80, al", "out port_io write 0x80"],
      ["0xfff0010d: out 128, al", "out port_io write 0x80"],
      ["0xfff0010f: mov dx, 0xcf8", null],
      ["0xfff00113: out dx, eax", "out port_io write"],
      ["0xfff00114: mov dx, 0xcfc", null],
      ["0xfff00118: in eax, dx", "in port_io read"],
      ["0xfff00119: rdmsr", "rdmsr system_register read"],
      ["0xfff0011b: mov cr3, rax", "mov system_register write CR3"],
      ["0xfff0011e: movq %cr0, %rbx", "movq system_register read CR0"],
      ["0xfff00121: out PORT_DIAG, al", "out port_io write"],
    ]);
    expect(
      x86.channels
        .filter(({ category }) => category === "port_io")
        .map((channel) => [channel.target_basis, channel.target_description]),
    ).toEqual([
      ["architecture_manual", "CMOS RAM / RTC Index (NMI Mask)"],
      ["architecture_manual", "8042 KBC / Embedded Controller Data"],
      ["architecture_manual", "BIOS POST Diagnostic Code Port"],
      ["immediate_constant", null],
      ["architecture_manual", "BIOS POST Diagnostic Code Port"],
      ["architecture_manual", "BIOS POST Diagnostic Code Port"],
      ["architecture_manual", "BIOS POST Diagnostic Code Port"],
      ["unresolved_register", "Dynamic 16-bit I/O port in DX"],
      ["unresolved_register", "Dynamic 16-bit I/O port in DX"],
      ["unresolved_operand", null],
    ]);
    expect(x86.summary.unresolved_dynamic_count).toBe(3);
    expect(
      x86.limitations.some((l) => l.includes("general-purpose register")),
    ).toBe(true);
    expect(
      x86.limitations.some((l) =>
        l.includes("symbolic or unparsed target operands"),
      ),
    ).toBe(true);
  });

  it("preserves space-qualified and percent-escaped native instruction addresses", () => {
    const romX86 = analyzeProcedureHardwareInstructions({
      procedure: procId("rom_entry", "rom:0x1000"),
      architecture: "x86",
      instructions: ["rom:0x1000: cli", "rom:0x1001: hlt"],
    });
    expect(
      hardwareInstructionChannelsResultSchema.safeParse(romX86).success,
    ).toBe(true);
    expect(romX86.channels.map((c) => c.instruction_address)).toEqual([
      "rom:0x1000",
      "rom:0x1001",
    ]);

    const overlayArm = analyzeProcedureHardwareInstructions({
      procedure: procId("overlay_sleep", "overlay%3Aspace:0x1000"),
      architecture: "arm",
      instructions: [
        "overlay%3Aspace:0x1000: wfi",
        "overlay%3aspace:0x1004: isb",
      ],
    });
    expect(
      hardwareInstructionChannelsResultSchema.safeParse(overlayArm).success,
    ).toBe(true);
    expect(overlayArm.channels.map((c) => c.instruction_address)).toEqual([
      "overlay%3Aspace:0x1000",
      "overlay%3Aspace:0x1004",
    ]);
  });

  it("returns zero channels for pure ALU and memory load/store instructions", () => {
    const pureAlu = analyzeProcedureHardwareInstructions({
      procedure: procId("memcpy_words", "0x1000"),
      architecture: "arm",
      instructions: [
        "0x1000: push {r4, lr}",
        "0x1002: ldr r3, [r1], #4",
        "0x1006: str r3, [r0], #4",
        "0x100a: subs r2, r2, #1",
        "0x100c: bne 0x1002",
        "0x100e: pop {r4, pc}",
      ],
    });
    expect(pureAlu.matched_instruction_count).toBe(0);
    expect(pureAlu.channels).toEqual([]);
  });
});
