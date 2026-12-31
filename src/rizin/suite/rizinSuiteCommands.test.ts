import { describe, expect, it } from "vitest";

import {
  rzArInputSchema,
  rzAsmInputSchema,
  rzAxInputSchema,
  rzBinInputSchema,
  rzDiffInputSchema,
  rzFindInputSchema,
  rzGgInputSchema,
  rzHashInputSchema,
  rzRunInputSchema,
  rzSignInputSchema,
  rizinFunctionInputSchema,
  rizinInspectInputSchema,
} from "../../domain/rizin/rizinSuite.js";
import { absoluteCallerPath } from "../../filesystem/callerPath.js";
import { buildRizinSuiteCommand } from "./rizinSuiteCommands.js";

const caller = (path: string): string => absoluteCallerPath(path);

const command = (
  tool: Parameters<typeof buildRizinSuiteCommand>[0]["tool"],
  input: unknown,
) =>
  buildRizinSuiteCommand({
    tool,
    input: input as never,
  } as Parameters<typeof buildRizinSuiteCommand>[0]);

describe("rizin suite command builders", () => {
  it("maps rz-bin operation flags", () => {
    expect(
      command(
        "rz-bin",
        rzBinInputSchema.parse({ path: "/bin/ls", operation: "sections" }),
      ),
    ).toEqual({
      executable: "rz-bin",
      arguments: ["-S", "-j", caller("/bin/ls")],
    });
    expect(
      command(
        "rz-bin",
        rzBinInputSchema.parse({ path: "/bin/ls", operation: "all" }),
      ),
    ).toEqual({
      executable: "rz-bin",
      arguments: ["-g", caller("/bin/ls")],
    });
    expect(
      command(
        "rz-bin",
        rzBinInputSchema.parse({ path: "/bin/ls", operation: "headers" }),
      ),
    ).toEqual({
      executable: "rz-bin",
      arguments: ["-H", caller("/bin/ls")],
    });
  });

  it("builds rz-asm assemble and disassemble invocations", () => {
    expect(
      command(
        "rz-asm",
        rzAsmInputSchema.parse({
          operation: "assemble",
          arch: "x86",
          bits: 64,
          input: "mov eax, 1; ret",
        }),
      ),
    ).toEqual({
      executable: "rz-asm",
      arguments: ["-a", "x86", "-b", "64", "--", "mov eax, 1; ret"],
    });
    expect(
      command(
        "rz-asm",
        rzAsmInputSchema.parse({
          operation: "disassemble",
          arch: "x86",
          bits: 64,
          input: "b801000000c3",
        }),
      ),
    ).toEqual({
      executable: "rz-asm",
      arguments: ["-a", "x86", "-b", "64", "-d", "--", "b801000000c3"],
    });
  });

  it("builds rz-hash modes and algorithms", () => {
    expect(
      command(
        "rz-hash",
        rzHashInputSchema.parse({
          operation: "hash",
          path: "/bin/ls",
          algorithms: ["sha256", "md5"],
        }),
      ),
    ).toEqual({
      executable: "rz-hash",
      arguments: ["-a", "sha256,md5", "-j", caller("/bin/ls")],
    });
    expect(
      command(
        "rz-hash",
        rzHashInputSchema.parse({
          operation: "string_hash",
          algorithms: ["sha256"],
          string: "hello",
        }),
      ),
    ).toEqual({
      executable: "rz-hash",
      arguments: ["-a", "sha256", "-j", "-x", "68656c6c6f"],
    });
    expect(() =>
      rzHashInputSchema.parse({
        operation: "string_hash",
        algorithms: ["sha256"],
        string: "",
      }),
    ).toThrow(/too_small/u);
  });

  it("builds rz-find search modes and bounds", () => {
    expect(
      command(
        "rz-find",
        rzFindInputSchema.parse({
          path: "/tmp/a",
          operation: "string",
          pattern: "hello",
          from: "0x0",
          to: "0x100",
          alignment: 2,
        }),
      ),
    ).toEqual({
      executable: "rz-find",
      arguments: [
        "-f",
        "0x0",
        "-t",
        "0x100",
        "-a",
        "2",
        "-s",
        "hello",
        "-j",
        caller("/tmp/a"),
      ],
    });
    expect(
      command(
        "rz-find",
        rzFindInputSchema.parse({ path: "/tmp/a", operation: "magic" }),
      ),
    ).toEqual({
      executable: "rz-find",
      arguments: ["-m", "-j", caller("/tmp/a")],
    });
    expect(() =>
      rzFindInputSchema.parse({
        path: "/tmp/a",
        operation: "string",
        pattern: "hello",
        alignment: 3,
      }),
    ).toThrow(/alignment must be a power of two/u);
    expect(() =>
      rzFindInputSchema.parse({
        path: "/tmp/a",
        operation: "regex",
        pattern: "/hello/",
      }),
    ).toThrow(/regex mode returns no hits/u);
    expect(() =>
      rzFindInputSchema.parse({
        path: "/tmp/a",
        operation: "hex",
        pattern: `${"A".repeat(48)}Z`,
      }),
    ).toThrow(/hex patterns accept/u);
    expect(() =>
      rzFindInputSchema.parse({
        path: "/tmp/a",
        operation: "hex",
        pattern: "   ",
      }),
    ).toThrow(/hex patterns accept/u);
  });

  it("builds rz-diff byte and function comparisons", () => {
    expect(
      command(
        "rz-diff",
        rzDiffInputSchema.parse({
          operation: "functions",
          path_a: "/bin/ls",
          path_b: "/bin/echo",
        }),
      ),
    ).toEqual({
      executable: "rz-diff",
      arguments: [
        "-t",
        "functions",
        "-B",
        "-C",
        "-j",
        caller("/bin/ls"),
        caller("/bin/echo"),
      ],
    });
    expect(
      command(
        "rz-diff",
        rzDiffInputSchema.parse({
          operation: "bytes",
          path_a: "/bin/ls",
          path_b: "/bin/echo",
          analyze: false,
        }),
      ),
    ).toEqual({
      executable: "rz-diff",
      arguments: [
        "-t",
        "bytes",
        "-C",
        "-j",
        caller("/bin/ls"),
        caller("/bin/echo"),
      ],
    });
  });

  it("builds rz-sign listing and FLIRT inspection", () => {
    expect(
      command(
        "rz-sign",
        rzSignInputSchema.parse({
          operation: "inspect_flirt",
          path: "/tmp/lib.sig",
        }),
      ),
    ).toEqual({
      executable: "rz-sign",
      arguments: ["-d", caller("/tmp/lib.sig")],
    });
    expect(
      command(
        "rz-sign",
        rzSignInputSchema.parse({
          operation: "convert",
          path: "/tmp/old.sig",
          output_path: "/tmp/new.pat",
        }),
      ),
    ).toEqual({
      executable: "rz-sign",
      arguments: ["-c", caller("/tmp/new.pat"), caller("/tmp/old.sig")],
    });
    expect(
      command(
        "rz-sign",
        rzSignInputSchema.parse({
          operation: "generate",
          path: "/tmp/lib.so",
          output_path: "/tmp/lib.sig",
        }),
      ),
    ).toEqual({
      executable: "rz-sign",
      arguments: ["-o", caller("/tmp/lib.sig"), caller("/tmp/lib.so")],
    });
  });

  it("builds rz-ax conversion modes", () => {
    expect(
      command(
        "rz-ax",
        rzAxInputSchema.parse({ mode: "raw_to_hex", value: "hello" }),
      ),
    ).toEqual({ executable: "rz-ax", arguments: ["-S", "hello"] });
    expect(
      command(
        "rz-ax",
        rzAxInputSchema.parse({ mode: "raw_to_hex", value: "a\\nb" }),
      ),
    ).toEqual({ executable: "rz-ax", arguments: ["-S", "a\\\\nb"] });
    expect(
      command(
        "rz-ax",
        rzAxInputSchema.parse({ mode: "base64_encode", value: "a\\" }),
      ),
    ).toEqual({ executable: "rz-ax", arguments: ["-E", "a\\\\"] });
    expect(
      command(
        "rz-ax",
        rzAxInputSchema.parse({ mode: "hex_to_raw", value: "68656c6c6f" }),
      ),
    ).toEqual({ executable: "rz-ax", arguments: ["-s", "68656c6c6f"] });
    expect(
      command(
        "rz-ax",
        rzAxInputSchema.parse({ mode: "integer", value: "1024", base: 10 }),
      ),
    ).toEqual({ executable: "rz-ax", arguments: ["=10", "1024"] });
    expect(() =>
      rzAxInputSchema.parse({ mode: "integer", value: "1024", base: 4 }),
    ).toThrow(/base must be/u);
    expect(() =>
      rzAxInputSchema.parse({ mode: "base64_encode", value: "-a" }),
    ).toThrow(/value cannot begin/u);
    expect(() =>
      rzAxInputSchema.parse({ mode: "base64_encode", value: "=hello" }),
    ).toThrow(/value cannot begin/u);
    expect(() =>
      rzHashInputSchema.parse({
        operation: "string_hash",
        algorithms: ["sha256"],
        string: "hello",
        block_size: 1024,
      }),
    ).toThrow(/block_size is only used by block_hash/u);
    expect(() =>
      rzHashInputSchema.parse({
        operation: "string_hash",
        algorithms: ["luhn", "sha256"],
        string: "7992739871",
      }),
    ).toThrow(/luhn supports exactly one string_hash algorithm/u);
    expect(() =>
      rzHashInputSchema.parse({
        operation: "hash",
        path: "/tmp/a",
        algorithms: ["luhn"],
      }),
    ).toThrow(/luhn supports exactly one string_hash algorithm/u);
    expect(
      command(
        "rz-hash",
        rzHashInputSchema.parse({
          operation: "string_hash",
          algorithms: ["luhn"],
          string: "7992739871",
        }),
      ),
    ).toEqual({
      executable: "rz-hash",
      arguments: ["-a", "luhn", "-j", "-s", "7992739871"],
    });
  });

  it("builds rz-gg shellcode output", () => {
    expect(
      command(
        "rz-gg",
        rzGgInputSchema.parse({
          assembly_path: "/tmp/shellcode.asm",
          arch: "x86",
          bits: 32,
        }),
      ),
    ).toEqual({
      executable: "rz-gg",
      arguments: ["-a", "x86", "-b", "32", caller("/tmp/shellcode.asm")],
    });
    expect(
      command(
        "rz-gg",
        rzGgInputSchema.parse({
          hex: "b801000000c3",
          arch: "x86",
          bits: 32,
          output_format: "c",
        }),
      ),
    ).toEqual({
      executable: "rz-gg",
      arguments: ["-a", "x86", "-b", "32", "-f", "c", "-B", "b801000000c3"],
    });
    expect(() =>
      rzGgInputSchema.parse({
        assembly_path: "/tmp/snippet.S",
        arch: "x86",
        bits: 32,
      }),
    ).toThrow(/assembly_path must use the \.s or \.asm suffix/u);
  });

  it("rejects an empty rz-run invocation", () => {
    expect(() => rzRunInputSchema.parse({})).toThrow(
      "directives or program is required",
    );
  });

  it("builds rz-run directives and program arguments", () => {
    expect(
      command(
        "rz-run",
        rzRunInputSchema.parse({
          program: "/bin/echo",
          arguments: ["hello"],
        }),
      ),
    ).toEqual({
      executable: "rz-run",
      arguments: ["program=/bin/echo", "arg1=:68656c6c6f"],
    });
    expect(
      command(
        "rz-run",
        rzRunInputSchema.parse({
          directives: ["program=/bin/echo", "arg0=hello"],
        }),
      ),
    ).toEqual({
      executable: "rz-run",
      arguments: ["program=/bin/echo", "arg0=hello"],
    });
    expect(
      command(
        "rz-run",
        rzRunInputSchema.parse({
          program: "/bin/echo",
          arguments: ["", "a\\b", "--"],
        }),
      ),
    ).toEqual({
      executable: "rz-run",
      arguments: ["program=/bin/echo", 'arg1=""', "arg2=:615c62", "arg3=:2d2d"],
    });
    expect(
      command(
        "rz-run",
        rzRunInputSchema.parse({
          program: "/bin/echo",
          directives: ["arg0=worker"],
          arguments: [],
        }),
      ),
    ).toEqual({
      executable: "rz-run",
      arguments: ["program=/bin/echo", "arg0=worker"],
    });
  });

  it("builds rz-ar list and extract invocations", () => {
    expect(
      command(
        "rz-ar",
        rzArInputSchema.parse({
          operation: "list",
          path: "/tmp/lib.a",
          members: ["a.o"],
        }),
      ),
    ).toEqual({
      executable: "rz-ar",
      arguments: ["-l", caller("/tmp/lib.a"), "a.o"],
    });
    expect(
      command(
        "rz-ar",
        rzArInputSchema.parse({
          operation: "extract",
          path: "/tmp/lib.a",
          members: ["a.o"],
          output_dir: "/tmp/out",
        }),
      ),
    ).toEqual({
      executable: "rz-ar",
      arguments: ["-o", caller("/tmp/out"), caller("/tmp/lib.a"), "a.o"],
    });
  });

  it("builds rizin inventory commands and function analysis", () => {
    expect(
      command(
        "rizin",
        rizinInspectInputSchema.parse({
          path: "/bin/ls",
          operation: "sections",
        }),
      ),
    ).toEqual({
      executable: "rizin",
      arguments: [
        "-N",
        "-q",
        "-e",
        "scr.color=0",
        "-c",
        "iSj",
        "-c",
        "q",
        caller("/bin/ls"),
      ],
    });
    expect(
      command(
        "rizin-function",
        rizinFunctionInputSchema.parse({ path: "/bin/ls", function: "main" }),
      ),
    ).toEqual({
      executable: "rizin",
      arguments: [
        "-N",
        "-q",
        "-e",
        "scr.color=0",
        "-c",
        "aaa",
        "-c",
        "s main",
        "-c",
        "afij",
        "-c",
        "pdfj",
        "-c",
        "axtj",
        "-c",
        "axfj",
        "-c",
        "q",
        caller("/bin/ls"),
      ],
    });
    expect(
      command(
        "rizin",
        rizinInspectInputSchema.parse({
          path: "/bin/ls",
          operation: "relocations",
        }),
      ),
    ).toMatchObject({
      arguments: expect.arrayContaining(["irj"]),
    });
    expect(
      command(
        "rizin-function",
        rizinFunctionInputSchema.parse({
          path: "/bin/ls",
          function: "_start",
        }),
      ),
    ).toMatchObject({ arguments: expect.arrayContaining(["s _start"]) });
    expect(() =>
      rizinFunctionInputSchema.parse({
        path: "/bin/ls",
        function: ";command",
      }),
    ).toThrow(/must be a Rizin function name/u);
  });
});
