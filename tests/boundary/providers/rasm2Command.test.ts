import { describe, expect, it } from "vitest";

import { rasm2InputSchema } from "../../../src/domain/reverseEngineering.js";
import {
  RASM2_PROVIDER_IDENTITY,
  rasm2Command,
} from "../../../src/radare2/Rasm2Command.js";

describe("rasm2 command construction", () => {
  it("builds a disassembly with every selected decoder input", () => {
    expect(
      rasm2Command({
        operation: "disassemble",
        input: "7f2303d5",
        arch: "arm",
        bits: 64,
        cpu: "armv8",
        endian: "big",
        syntax: "intel",
        address: "0x1000",
      }),
    ).toEqual([
      "-a",
      "arm",
      "-b",
      "64",
      "-c",
      "armv8",
      "-e",
      "-S",
      "intel",
      "-s",
      "0x1000",
      "-d",
      "7f2303d5",
    ]);
  });

  it("builds an assembly without the disassembly flag", () => {
    expect(
      rasm2Command({
        operation: "assemble",
        input: "mov eax, 1",
        arch: "x86",
        bits: 64,
        syntax: "intel",
      }),
    ).toEqual(["-a", "x86", "-b", "64", "-S", "intel", "mov eax, 1"]);
  });

  it("names the rasm2 provider", () => {
    expect(RASM2_PROVIDER_IDENTITY).toEqual({
      id: "rasm2",
      name: "Rasm2",
      version: null,
    });
  });

  it("rejects unsupported widths, multi-line input, and unknown fields", () => {
    expect(
      rasm2InputSchema.safeParse({
        operation: "disassemble",
        input: "90",
        bits: 12,
      }).success,
    ).toBe(false);
    expect(
      rasm2InputSchema.safeParse({
        operation: "disassemble",
        input: "90\n90",
      }).success,
    ).toBe(false);
    expect(
      rasm2InputSchema.safeParse({
        operation: "assemble",
        input: "nop",
        bits: 32,
        extra: true,
      }).success,
    ).toBe(false);
    expect(
      rasm2InputSchema.safeParse({
        operation: "assemble",
        input: "-o/tmp/rea-victim",
      }).success,
    ).toBe(false);
  });

  it("refuses assemble input that names a file through .incbin", () => {
    for (const input of [
      '.incbin "/etc/passwd"',
      "  .incbin /etc/passwd",
      'nop; .incbin "/etc/passwd"',
      'nop .incbin "/etc/passwd"',
      'nop ; .INCBIN "/etc/passwd"',
    ]) {
      const parsed = rasm2InputSchema.safeParse({
        operation: "assemble",
        input,
      });
      expect(parsed.success).toBe(false);
      if (!parsed.success)
        expect(parsed.error.issues.map((issue) => issue.message)).toContain(
          "input must not use .incbin: execute_rasm2 reads no files, so pass the bytes inline instead",
        );
    }
    expect(
      rasm2InputSchema.safeParse({ operation: "disassemble", input: ".incbin" })
        .success,
    ).toBe(true);
  });
});
