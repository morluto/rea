// @module-tag long-running
import { execFileSync } from "node:child_process";
import { writeFile } from "node:fs/promises";
import { join } from "node:path";
import { expect, it } from "vitest";

import { contractNamed } from "../../../src/cli/contractCliDescription.js";
import { createFlossStringsService } from "../../../src/composition/floss.js";
import { FLOSS_TOOL_CONTRACTS } from "../../../src/contracts/floss/flossToolContracts.js";
import {
  flossStringsSchema,
  type FlossStrings,
} from "../../../src/domain/floss/flossStrings.js";
import { createServer } from "../../../src/server/createServer.js";
import { createTestBinarySession } from "../../fixtures/binarySession.js";
import { createTestTempDirectory } from "../../fixtures/temporaryDirectory.js";
import { cliTest } from "../../support/cli/cliFixture.js";
import { mcpTest } from "../../support/mcp/mcpFixture.js";
import { runningTestDeadline } from "../../support/runningTestDeadline.js";

/** `name` from REA's override variable, else from PATH; undefined when absent. */
const find = (name: string, override?: string): string | undefined => {
  if (process.platform === "win32") return undefined;
  const configured = override === undefined ? undefined : process.env[override];
  if (configured !== undefined && configured !== "") return configured;
  try {
    const path = execFileSync("which", [name], { encoding: "utf8" }).trim();
    return path === "" ? undefined : path;
  } catch {
    return undefined;
  }
};

const command = find("floss", "REA_FLOSS_COMMAND");
/** The PE lane builds its sample with MinGW, so it also needs the compiler. */
const mingw = find("i686-w64-mingw32-gcc");
const mingwNm = find("i686-w64-mingw32-nm");
const peSkipReason =
  command === undefined
    ? "set REA_FLOSS_COMMAND or put floss on PATH"
    : mingw === undefined || mingwNm === undefined
      ? "put i686-w64-mingw32-gcc and i686-w64-mingw32-nm on PATH"
      : undefined;

const completeFlossEvidenceSchema = contractNamed(
  FLOSS_TOOL_CONTRACTS,
  "inspect_floss_strings",
).outputSchema.safeExtend({ normalized_result: flossStringsSchema });

/**
 * Authored 32-bit shellcode with one function that builds "ReaStackStr!" on
 * its stack, four bytes per `mov dword [ebp-x], imm32`, and passes it to a
 * second function. FLOSS's sc32 input format needs no compiler.
 *
 *   push ebp; mov ebp, esp; sub esp, 0x40
 *   mov dword [ebp-0x20], "ReaS"; [ebp-0x1c], "tack"; [ebp-0x18], "Str!"
 *   mov dword [ebp-0x14], 0; lea eax, [ebp-0x20]; push eax; call sink
 *   add esp, 4; leave; ret
 *   sink: ret
 */
const STACK_STRING_SHELLCODE = Buffer.from(
  "5589e583ec40c745e052656153c745e47461636bc745e853747221c745ec000000008d45e050e80500000083c404c9c3c3",
  "hex",
);

const XOR_KEY = 0x5a;
const DECODED = "ReaXorDecoded!";
const STACK = "ReaStackString!";

/**
 * A 32-bit Windows program with one function that assembles STACK byte by
 * byte on its stack and another that XOR-decodes DECODED from a global
 * buffer. Neither string is stored in the file. The repository commits no
 * binaries, so the lane compiles this source when it runs.
 */
const PE_SOURCE = String.raw`#include <windows.h>

static const unsigned char encoded[] = { ${[...Buffer.from(DECODED, "latin1")]
  .map((byte) => `0x${(byte ^ XOR_KEY).toString(16)}`)
  .join(", ")} };

__attribute__((noinline)) static void decode(char *out, const unsigned char *in, int n, unsigned char key) {
  for (int i = 0; i < n; i++) out[i] = (char)(in[i] ^ key);
  out[n] = 0;
}

__attribute__((noinline)) static void stack_string(void) {
  volatile char s[${String(STACK.length + 1)}];
${[...STACK].map((char, index) => `  s[${String(index)}] = '${char}';`).join("\n")}
  s[${String(STACK.length)}] = 0;
  OutputDebugStringA((const char *)s);
}

int main(void) {
  static char buf[32];
  stack_string();
  decode(buf, encoded, sizeof encoded, 0x${XOR_KEY.toString(16)});
  OutputDebugStringA(buf);
  return 0;
}
`;

interface BuiltPe {
  readonly root: string;
  readonly path: string;
  /** Virtual addresses of the producing functions, from the symbol table. */
  readonly decode: number;
  readonly stackString: number;
}

const buildPe = async (): Promise<BuiltPe> => {
  const root = await createTestTempDirectory("rea-floss-real-pe-");
  const source = join(root, "sample.c");
  const path = join(root, "sample.exe");
  await writeFile(source, PE_SOURCE);
  execFileSync(mingw!, ["-O1", "-o", path, source]);
  const symbols = execFileSync(mingwNm!, [path], { encoding: "utf8" });
  const address = (name: string): number => {
    const match = new RegExp(`^([0-9a-f]+) t _${name}$`, "mu").exec(symbols);
    if (match?.[1] === undefined) throw new Error(`no symbol _${name}`);
    return Number.parseInt(match[1], 16);
  };
  return {
    root,
    path,
    decode: address("decode"),
    stackString: address("stack_string"),
  };
};

/** Both recovered strings, each bound to the function FLOSS says produced it. */
const expectRecoveredPeStrings = (report: FlossStrings, pe: BuiltPe) => {
  expect(report.artifact.path).toBe(pe.path);
  expect(report.classes).toEqual(
    expect.arrayContaining([
      expect.objectContaining({ type: "stack", examined: true, count: 1 }),
      expect.objectContaining({ type: "decoded", examined: true, count: 1 }),
    ]),
  );
  expect(report.strings).toEqual(
    expect.arrayContaining([
      expect.objectContaining({
        type: "stack",
        string: STACK,
        function: pe.stackString,
      }),
      expect.objectContaining({
        type: "decoded",
        string: DECODED,
        decoding_routine: pe.decode,
      }),
    ]),
  );
  expect(report.coverage.status).toBe("complete");
};

// Runs only where FLOSS is installed. The stand-in tests cover argv, parsing
// and failure classification; this lane checks that the installed command
// recovers known strings and that its result document parses.
it.skipIf(command === undefined)(
  command === undefined
    ? "recovers a stack string with installed floss (skipped: set REA_FLOSS_COMMAND or put floss on PATH)"
    : "recovers a stack string the installed floss emulates from 32-bit shellcode",
  async () => {
    const root = await createTestTempDirectory("rea-floss-real-");
    const sample = join(root, "stack.sc32");
    await writeFile(sample, STACK_STRING_SHELLCODE);
    const service = createFlossStringsService({
      ...process.env,
      REA_FLOSS_COMMAND: command,
    });
    try {
      const result = await service.inspect({
        path: sample,
        string_types: ["stack"],
        format: "sc32",
      });
      if (!result.ok) throw result.error;
      const report = flossStringsSchema.parse(result.value.normalized_result);
      expect(report.artifact.path).toBe(sample);
      expect(report.classes).toContainEqual(
        expect.objectContaining({ type: "stack", examined: true, count: 1 }),
      );
      expect(report.strings).toEqual([
        expect.objectContaining({
          type: "stack",
          string: "ReaStackStr!",
          function: expect.any(Number),
          program_counter: expect.any(Number),
        }),
      ]);
      expect(report.coverage.status).toBe("complete");
    } finally {
      await service.close();
    }
  },
);

// FLOSS refuses stack, tight and decoded strings for files over 16 MiB unless
// `--large-file` is passed; REA's own max_file_bytes admits this file.
it.skipIf(command === undefined)(
  command === undefined
    ? "recovers a stack string from a file over FLOSS's 16 MiB guard (skipped: set REA_FLOSS_COMMAND or put floss on PATH)"
    : "recovers a stack string the installed floss emulates from a file over its 16 MiB guard",
  async () => {
    const root = await createTestTempDirectory("rea-floss-real-large-");
    const sample = join(root, "large.sc32");
    const bytes = Buffer.alloc(16 * 1024 * 1024 + 1);
    STACK_STRING_SHELLCODE.copy(bytes);
    await writeFile(sample, bytes);
    const service = createFlossStringsService({
      ...process.env,
      REA_FLOSS_COMMAND: command,
    });
    try {
      const result = await service.inspect({
        path: sample,
        string_types: ["stack"],
        format: "sc32",
      });
      if (!result.ok) throw result.error;
      const report = flossStringsSchema.parse(result.value.normalized_result);
      expect(report.strings).toEqual([
        expect.objectContaining({ type: "stack", string: "ReaStackStr!" }),
      ]);
      expect(report.coverage.status).toBe("complete");
    } finally {
      await service.close();
    }
  },
);

cliTest.skipIf(peSkipReason !== undefined)(
  peSkipReason === undefined
    ? "recovers a stack string and an XOR-decoded string from a MinGW PE through the CLI"
    : `recovers PE strings through the CLI (skipped: ${peSkipReason})`,
  async ({ cli }) => {
    const pe = await buildPe();
    const output = await cli.run({
      arguments: [
        "inspect-floss-strings",
        pe.path,
        "--string-types",
        "stack",
        "--string-types",
        "decoded",
        "--format",
        "json",
      ],
      cwd: pe.root,
      environment: { REA_FLOSS_COMMAND: command },
    });
    expect(output.exitCode, output.stderr).toBe(0);
    const evidence = completeFlossEvidenceSchema.parse(output.json);
    expectRecoveredPeStrings(evidence.normalized_result, pe);
  },
);

mcpTest.skipIf(peSkipReason !== undefined)(
  peSkipReason === undefined
    ? "recovers a stack string and an XOR-decoded string from a MinGW PE through MCP"
    : `recovers PE strings through MCP (skipped: ${peSkipReason})`,
  async ({ mcp }) => {
    const pe = await buildPe();
    const session = createTestBinarySession(() => {
      throw new Error("FLOSS analysis must not start a deep provider");
    });
    const client = await mcp.connect(
      createServer(
        { kind: "session", session },
        {
          flossStrings: createFlossStringsService({
            ...process.env,
            REA_FLOSS_COMMAND: command,
          }),
        },
      ),
    );
    try {
      const timeout = runningTestDeadline();
      const response = await client.callTool(
        {
          name: "inspect_floss_strings",
          arguments: { path: pe.path, string_types: ["stack", "decoded"] },
        },
        timeout === undefined ? undefined : { timeout },
      );
      expect(response.isError, JSON.stringify(response.content)).not.toBe(true);
      const evidence = completeFlossEvidenceSchema.parse(
        response.structuredContent,
      );
      expectRecoveredPeStrings(evidence.normalized_result, pe);
    } finally {
      await session.close();
    }
  },
);

it.skipIf(command === undefined)(
  command === undefined
    ? "reports a file the installed floss refuses as invalid input (skipped: set REA_FLOSS_COMMAND or put floss on PATH)"
    : "reports a file the installed floss refuses as invalid input on path",
  async () => {
    const root = await createTestTempDirectory("rea-floss-real-refusal-");
    const sample = join(root, "notes.txt");
    await writeFile(sample, "plain text that is neither PE nor ELF\n");
    const service = createFlossStringsService({
      ...process.env,
      REA_FLOSS_COMMAND: command,
    });
    try {
      const result = await service.inspect({ path: sample });
      expect(result.ok).toBe(false);
      if (result.ok) return;
      expect(result.error).toMatchObject({
        _tag: "AnalysisInputError",
        issues: [expect.objectContaining({ path: ["path"] })],
      });
      expect(result.error.userMessage).toContain(
        "supports the following formats",
      );
    } finally {
      await service.close();
    }
  },
);
