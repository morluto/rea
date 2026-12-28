import { createHash } from "node:crypto";
import { chmod, readFile, writeFile } from "node:fs/promises";
import { join } from "node:path";

import { describe, expect, it } from "vitest";

import { createTestTempDirectory } from "../../fixtures/temporaryDirectory.js";
import { createSmallRizinTarget } from "../../fixtures/rizinSmallTarget.js";
import { RizinAnalysisProvider } from "../../../src/rizin/RizinAnalysisProvider.js";
import { instructionSearchResultSchema } from "../../../src/domain/native/nativeInstructionSearch.js";
import { nativeSegmentListSchema } from "../../../src/domain/native/nativeSegments.js";
import { runWithAnalysisOperationSnapshot } from "../../../src/domain/analysisOperationSnapshot.js";

type Reply = { readonly output?: string; readonly error?: string };
type Replies = Readonly<Record<string, Reply>>;

const makeProvider = async (replies: Replies): Promise<string> => {
  const directory = await createTestTempDirectory("rea-rizin-pseudo-");
  const executable = join(directory, "fake-rizin.mjs");
  await writeFile(
    executable,
    `#!/usr/bin/env node
const replies = ${JSON.stringify(replies)};
if (process.argv.includes("-v")) {
  process.stdout.write("rizin 0.9.1 @ fake\\n");
  process.exit(0);
}
process.stdout.write("\\0");
let buffer = "";
process.stdin.setEncoding("utf8");
process.stdin.on("data", (chunk) => {
  buffer += chunk;
  let index;
  while ((index = buffer.indexOf("\\n")) !== -1) {
    const line = buffer.slice(0, index).trim();
    buffer = buffer.slice(index + 1);
    if (line.length === 0) continue;
    if (line === "q" || line === "q!") process.exit(0);
    if (line.startsWith("echo ")) {
      process.stdout.write(line.slice(5) + "\\0");
      continue;
    }
    const reply = replies[line] ?? replies[line.split(" ")[0]] ?? {};
    if (reply.error !== undefined) process.stderr.write(reply.error + "\\n");
    process.stdout.write((reply.output ?? "") + "\\0");
  }
});
`,
  );
  await chmod(executable, 0o700);
  return executable;
};

const hostTarget = async () => {
  const path = await createSmallRizinTarget();
  const bytes = await readFile(path);
  return {
    path,
    sha256: createHash("sha256").update(bytes).digest("hex"),
    kind: "executable" as const,
    format:
      process.platform === "darwin" ? ("mach-o" as const) : ("elf" as const),
    architecture:
      process.arch === "arm64" ? ("arm64" as const) : ("x86_64" as const),
    availableArchitectures:
      process.arch === "arm64" ? (["arm64"] as const) : (["x86_64"] as const),
  };
};

const makeScriptedProvider = async (
  handleBody: string,
): Promise<{ executable: string; logPath: string }> => {
  const directory = await createTestTempDirectory("rea-rizin-scripted-");
  const executable = join(directory, "fake-rizin.mjs");
  const logPath = join(directory, "commands.log");
  await writeFile(
    executable,
    `#!/usr/bin/env node
import { appendFileSync } from "node:fs";
if (process.argv.includes("-v")) {
  process.stdout.write("rizin 0.9.1 @ fake\\n");
  process.exit(0);
}
${handleBody}
const logPath = ${JSON.stringify(logPath)};
process.stdout.write("\\0");
let buffer = "";
process.stdin.setEncoding("utf8");
process.stdin.on("data", (chunk) => {
  buffer += chunk;
  for (;;) {
    const index = buffer.indexOf("\\n");
    if (index < 0) break;
    const line = buffer.slice(0, index).trimEnd();
    buffer = buffer.slice(index + 1);
    if (line.length === 0) continue;
    if (line === "q" || line === "q!") process.exit(0);
    if (line.startsWith("echo ")) {
      process.stdout.write(line.slice(5) + "\\0");
      continue;
    }
    appendFileSync(logPath, line + "\\n");
    const reply = handle(line) ?? {};
    if (reply.error !== undefined) process.stderr.write(reply.error + "\\n");
    process.stdout.write((reply.output ?? "") + "\\0");
  }
});
`,
  );
  await chmod(executable, 0o700);
  return { executable, logPath };
};

const commandLog = async (logPath: string): Promise<string[]> => {
  try {
    return (await readFile(logPath, "utf8")).split("\n").filter(Boolean);
  } catch {
    return [];
  }
};

const executePseudoCode = async (executable: string) => {
  const provider = new RizinAnalysisProvider({
    ...process.env,
    REA_RIZIN_COMMAND: executable,
  });
  const client = provider.createClient(await hostTarget());
  try {
    return await client.execute("procedure_pseudo_code", { procedure: "main" });
  } finally {
    const closed = await client.close();
    expect(closed.ok).toBe(true);
  }
};

describe.skipIf(process.platform === "win32")(
  "rizin procedure_pseudo_code",
  () => {
    it("returns RzIL lifted IR with its representation when rz-ghidra is absent", async () => {
      const executable = await makeProvider({
        Lc: {
          output: "dex: Suite of dex commands\njava: Suite of java commands",
        },
        "plf @ main": { output: "0x1000 (set sp (- (var sp) (bv 64 0x40)))" },
      });
      const result = await executePseudoCode(executable);
      expect(result.ok).toBe(true);
      if (!result.ok) return;
      expect(result.value.result).toBe(
        "0x1000 (set sp (- (var sp) (bv 64 0x40)))",
      );
      expect(result.value.pseudocodeRepresentation).toEqual({
        language: "rzil",
        representation: "rzil-lifted-ir",
      });
      expect(result.value.limitations.join(" ")).toContain(
        "no built-in C decompiler",
      );
    });

    it("prefers rz-ghidra pdg decompilation when the ghidra core plugin is present", async () => {
      const executable = await makeProvider({
        Lc: {
          output:
            "ghidra: Ghidra integration (Made by thestr4ng3r, LGPL-3.0-only)",
        },
        "pdg @ main": { output: "int main(void) { return 0; }" },
        "plf @ main": { output: "0x1000 (set sp (- (var sp) (bv 64 0x40)))" },
      });
      const result = await executePseudoCode(executable);
      expect(result.ok).toBe(true);
      if (!result.ok) return;
      expect(result.value.result).toBe("int main(void) { return 0; }");
      expect(result.value.pseudocodeRepresentation).toEqual({
        language: "c",
        representation: "decompiled-pseudocode",
      });
      expect(result.value.limitations.join(" ")).toContain("rz-ghidra `pdg`");
    });

    it("uses jsdec pdd decompilation when only the jsdec core plugin is present", async () => {
      const executable = await makeProvider({
        Lc: {
          output:
            "jsdec: Pseudo-code decompiler for rizin (Made by deroad, v1.0, BSD-3-Clause)",
        },
        "pdd @ main": { output: "int main(void) { return 0; }" },
        "plf @ main": { output: "0x1000 (set sp (- (var sp) (bv 64 0x40)))" },
      });
      const result = await executePseudoCode(executable);
      expect(result.ok).toBe(true);
      if (!result.ok) return;
      expect(result.value.result).toBe("int main(void) { return 0; }");
      expect(result.value.pseudocodeRepresentation).toEqual({
        language: "c",
        representation: "decompiled-pseudocode",
      });
      expect(result.value.limitations.join(" ")).toContain("jsdec `pdd`");
    });

    it("accepts jsdec pdd output despite its benign ec* color notice", async () => {
      const executable = await makeProvider({
        Lc: {
          output: "jsdec: Pseudo-code decompiler for rizin",
        },
        "pdd @ main": {
          output:
            "/* jsdec pseudo code output */\nint main(void) { return 0; }",
          error:
            "ERROR: Command 'ec*' does not exist.\nERROR: Displaying the help of command 'ec'.\n\nERROR: Usage: ec[?]   # Set color for given key",
        },
        "plf @ main": { output: "0x1000 (set sp (- (var sp) (bv 64 0x40)))" },
      });
      const result = await executePseudoCode(executable);
      expect(result.ok).toBe(true);
      if (!result.ok) return;
      expect(result.value.result).toBe(
        "/* jsdec pseudo code output */\nint main(void) { return 0; }",
      );
      expect(result.value.pseudocodeRepresentation).toEqual({
        language: "c",
        representation: "decompiled-pseudocode",
      });
    });

    it("falls back to RzIL when jsdec pdd reports a real error", async () => {
      const executable = await makeProvider({
        Lc: {
          output: "jsdec: Pseudo-code decompiler for rizin",
        },
        "pdd @ main": {
          output:
            "/* jsdec pseudo code output */\nint main(void) { return 0; }",
          error: "ERROR: Cannot decompile function at 0x1000",
        },
        "plf @ main": { output: "0x1000 (set sp (- (var sp) (bv 64 0x40)))" },
      });
      const result = await executePseudoCode(executable);
      expect(result.ok).toBe(true);
      if (!result.ok) return;
      expect(result.value.result).toBe(
        "0x1000 (set sp (- (var sp) (bv 64 0x40)))",
      );
      expect(result.value.pseudocodeRepresentation).toEqual({
        language: "rzil",
        representation: "rzil-lifted-ir",
      });
      expect(result.value.limitations.join(" ")).toContain(
        "Cannot decompile function",
      );
    });

    it("prefers rz-ghidra pdg over jsdec pdd when both plugins are present", async () => {
      const executable = await makeProvider({
        Lc: {
          output:
            "ghidra: Ghidra integration\njsdec: Pseudo-code decompiler for rizin",
        },
        "pdg @ main": { output: "int main(void) { return 1; }" },
        "pdd @ main": { output: "int main(void) { return 0; }" },
      });
      const result = await executePseudoCode(executable);
      expect(result.ok).toBe(true);
      if (!result.ok) return;
      expect(result.value.result).toBe("int main(void) { return 1; }");
      expect(result.value.limitations.join(" ")).toContain("rz-ghidra `pdg`");
    });

    it("falls back to RzIL and reports the reason when pdg fails", async () => {
      const executable = await makeProvider({
        Lc: {
          output:
            "ghidra: Ghidra integration (Made by thestr4ng3r, LGPL-3.0-only)",
        },
        "pdg @ main": {
          error: "ERROR: core: Error while executing command: pdg @ main",
        },
        "plf @ main": { output: "0x1000 (set sp (- (var sp) (bv 64 0x40)))" },
      });
      const result = await executePseudoCode(executable);
      expect(result.ok).toBe(true);
      if (!result.ok) return;
      expect(result.value.result).toBe(
        "0x1000 (set sp (- (var sp) (bv 64 0x40)))",
      );
      expect(result.value.pseudocodeRepresentation).toEqual({
        language: "rzil",
        representation: "rzil-lifted-ir",
      });
      expect(result.value.limitations.join(" ")).toContain(
        "`pdg` command failed",
      );
    });

    it("re-analyzes the target when the decompiler terminates the session before RzIL fallback", async () => {
      const { executable, logPath } = await makeScriptedProvider(`
const handle = (line) => {
  if (line === "Lc")
    return {
      output:
        "ghidra: Ghidra integration (Made by thestr4ng3r, LGPL-3.0-only)",
    };
  if (line.startsWith("pdg ")) process.exit(1);
  if (line.startsWith("plf @ "))
    return { output: "0x1000 (set sp (- (var sp) (bv 64 0x40)))" };
  return {};
};
`);
      const result = await executePseudoCode(executable);
      expect(result.ok).toBe(true);
      if (!result.ok) return;
      expect(result.value.result).toBe(
        "0x1000 (set sp (- (var sp) (bv 64 0x40)))",
      );
      expect(result.value.pseudocodeRepresentation).toEqual({
        language: "rzil",
        representation: "rzil-lifted-ir",
      });
      expect(result.value.limitations.join(" ")).toContain(
        "`pdg` command failed",
      );
      expect(
        (await commandLog(logPath)).filter((line) => line === "aaa"),
      ).toHaveLength(2);
    });

    it("reports provider-failure absence when neither representation yields text", async () => {
      const executable = await makeProvider({
        Lc: { output: "dex: Suite of dex commands" },
        "plf @ main": {},
      });
      const result = await executePseudoCode(executable);
      expect(result.ok).toBe(true);
      if (!result.ok) return;
      expect(result.value.result).toBeNull();
      expect(result.value.pseudocodeAbsence).toEqual({
        kind: "provider-failure",
        reason:
          "Rizin `plf` returned no RzIL representation for this procedure.",
      });
      expect(result.value.pseudocodeRepresentation).toBeUndefined();
    });
  },
);

describe.skipIf(process.platform === "win32")(
  "rizin search_instructions paging",
  () => {
    it("keeps global address order across functions whose entry order differs", async () => {
      const executable = await makeProvider({
        aaa: { output: "" },
        iSSj: {
          output: '[{"name":"text","vaddr":4096,"vsize":36864,"perm":"r-x"}]',
        },
        omlj: { output: "[]" },
        aflj: {
          output:
            '[{"name":"fnA","offset":4096,"size":32776},{"name":"fnB","offset":8192,"size":256}]',
        },
        "pdfj @ 0x1000": {
          output:
            '{"ops":[{"addr":4112,"opcode":"nop","size":4},{"addr":36864,"opcode":"nop","size":4}]}',
        },
        "pdfj @ 0x2000": {
          output: '{"ops":[{"addr":8208,"opcode":"nop","size":4}]}',
        },
        "afij @ 0x1010": {
          output: '[{"name":"fnA","addr":4096,"size":32776}]',
        },
        "afij @ 0x2010": {
          output: '[{"name":"fnB","addr":8192,"size":256}]',
        },
        "afij @ 0x9000": {
          output: '[{"name":"fnA","addr":4096,"size":32776}]',
        },
        "p8 4 @ 0x1010": { output: "1f2003d5" },
        "p8 4 @ 0x2010": { output: "1f2003d5" },
        "p8 4 @ 0x9000": { output: "1f2003d5" },
      });
      const provider = new RizinAnalysisProvider({
        ...process.env,
        REA_RIZIN_COMMAND: executable,
      });
      const client = provider.createClient(await hostTarget());
      try {
        const first = await client.execute("search_instructions", {
          mnemonic: "nop",
          limit: 1,
        });
        expect(first.ok).toBe(true);
        if (!first.ok) {
          throw new Error(
            JSON.stringify(first.error, (_key, value) =>
              value instanceof Error
                ? { name: value.name, message: value.message }
                : value,
            ),
          );
        }
        const firstResult = first.value.result as {
          matches: Array<{ address: string }>;
          next_cursor: string | null;
        };
        expect(firstResult.matches.map((match) => match.address)).toEqual([
          "0x1010",
        ]);
        expect(firstResult.next_cursor).not.toBeNull();
        expect(
          instructionSearchResultSchema.safeParse(firstResult).success,
        ).toBe(true);
        const cursor = firstResult.next_cursor as string;

        const second = await client.execute("search_instructions", {
          mnemonic: "nop",
          limit: 1,
          cursor,
        });
        expect(second.ok).toBe(true);
        if (!second.ok) return;
        const secondResult = second.value.result as {
          matches: Array<{ address: string }>;
          next_cursor: string | null;
        };
        expect(secondResult.matches.map((match) => match.address)).toEqual([
          "0x2010",
        ]);
        expect(secondResult.next_cursor).not.toBeNull();
        expect(
          instructionSearchResultSchema.safeParse(secondResult).success,
        ).toBe(true);

        const third = await client.execute("search_instructions", {
          mnemonic: "nop",
          limit: 1,
          cursor: secondResult.next_cursor as string,
        });
        expect(third.ok).toBe(true);
        if (!third.ok) return;
        const thirdResult = third.value.result as {
          matches: Array<{ address: string }>;
          next_cursor: string | null;
        };
        expect(thirdResult.matches.map((match) => match.address)).toEqual([
          "0x9000",
        ]);
        expect(thirdResult.next_cursor).toBeNull();
        expect(
          instructionSearchResultSchema.safeParse(thirdResult).success,
        ).toBe(true);
      } finally {
        const closed = await client.close();
        expect(closed.ok).toBe(true);
      }
    });

    it("emits a segment list that satisfies the public segment schema", async () => {
      const executable = await makeProvider({
        iSSj: {
          output: '[{"name":"text","vaddr":4096,"vsize":36864,"perm":"r-x"}]',
        },
      });
      const provider = new RizinAnalysisProvider({
        ...process.env,
        REA_RIZIN_COMMAND: executable,
      });
      const client = provider.createClient(await hostTarget());
      try {
        const result = await client.execute("list_segments", {});
        expect(result.ok).toBe(true);
        if (!result.ok) return;
        expect(
          nativeSegmentListSchema.safeParse(result.value.result).success,
        ).toBe(true);
        expect(result.value.result).toMatchObject([
          expect.objectContaining({
            name: "text",
            provenance: "rizin-segment",
          }),
        ]);
      } finally {
        const closed = await client.close();
        expect(closed.ok).toBe(true);
      }
    });
  },
);

describe.skipIf(process.platform === "win32")(
  "rizin instruction search budget",
  () => {
    it("spends the instruction budget in global address order and keeps the target identity", async () => {
      const executable = await makeProvider({
        aaa: { output: "" },
        iSSj: {
          output: '[{"name":"text","vaddr":4096,"vsize":36864,"perm":"r-x"}]',
        },
        omlj: { output: "[]" },
        aflj: {
          output:
            '[{"name":"fnA","offset":4096,"size":32776},{"name":"fnB","offset":8192,"size":256}]',
        },
        "pdfj @ 0x1000": {
          output:
            '{"ops":[{"addr":4112,"opcode":"nop","size":4},{"addr":36864,"opcode":"nop","size":4}]}',
        },
        "pdfj @ 0x2000": {
          output: '{"ops":[{"addr":8208,"opcode":"nop","size":4}]}',
        },
        "p8 4 @ 0x1010": { output: "1f2003d5" },
        "p8 4 @ 0x2010": { output: "1f2003d5" },
        "p8 4 @ 0x9000": { output: "1f2003d5" },
      });
      const target = await hostTarget();
      const provider = new RizinAnalysisProvider({
        ...process.env,
        REA_RIZIN_COMMAND: executable,
      });
      const client = provider.createClient(target);
      try {
        const overrides = { "ghidra.instruction_search_max_instructions": 2 };
        const first = await runWithAnalysisOperationSnapshot(
          { revision: 1, overrides },
          () =>
            client.execute("search_instructions", {
              mnemonic: "nop",
              limit: 10,
            }),
        );
        expect(first.ok).toBe(true);
        if (!first.ok)
          throw new Error(
            JSON.stringify(first.error, (_key, value) =>
              value instanceof Error
                ? { name: value.name, message: value.message }
                : value,
            ),
          );
        const firstResult = first.value.result as {
          matches: Array<{ address: string }>;
          next_cursor: string | null;
          complete: boolean;
        };
        expect(firstResult.matches.map((match) => match.address)).toEqual([
          "0x1010",
          "0x2010",
        ]);
        expect(firstResult.complete).toBe(false);
        expect(first.value.subject).toEqual({
          path: target.path,
          sha256: target.sha256,
          format: target.format,
          architecture: target.architecture,
        });
        const second = await runWithAnalysisOperationSnapshot(
          { revision: 1, overrides },
          () =>
            client.execute("search_instructions", {
              mnemonic: "nop",
              limit: 10,
              cursor: firstResult.next_cursor,
            }),
        );
        expect(second.ok).toBe(true);
        if (!second.ok) return;
        const secondResult = second.value.result as {
          matches: Array<{ address: string }>;
          next_cursor: string | null;
          complete: boolean;
        };
        expect(secondResult.matches.map((match) => match.address)).toEqual([
          "0x9000",
        ]);
        expect(secondResult.complete).toBe(true);
        expect(secondResult.next_cursor).toBeNull();
      } finally {
        const closed = await client.close();
        expect(closed.ok).toBe(true);
      }
    });

    it("retains only the smallest instruction window and skips later functions", async () => {
      const { executable, logPath } = await makeScriptedProvider(`
const handle = (line) => {
  if (line === "aaa") return { output: "" };
  if (line === "iSSj")
    return {
      output: '[{"name":"text","vaddr":4096,"vsize":36864,"perm":"r-x"}]',
    };
  if (line === "omlj") return { output: "[]" };
  if (line === "aflj")
    return {
      output: JSON.stringify([
        { name: "fnA", offset: 4096, size: 32 },
        { name: "fnB", offset: 8192, size: 32 },
        { name: "fnC", offset: 65536, size: 32 },
      ]),
    };
  if (line === "pdfj @ 0x1000")
    return {
      output: JSON.stringify({
        ops: [
          { addr: 4096, opcode: "nop", size: 4 },
          { addr: 4104, opcode: "nop", size: 4 },
          { addr: 4112, opcode: "nop", size: 4 },
          { addr: 4120, opcode: "nop", size: 4 },
        ],
      }),
    };
  if (line.startsWith("p8 ")) return { output: "90909090" };
  return {};
};
`);
      const target = await hostTarget();
      const provider = new RizinAnalysisProvider({
        ...process.env,
        REA_RIZIN_COMMAND: executable,
      });
      const client = provider.createClient(target);
      try {
        const overrides = { "ghidra.instruction_search_max_instructions": 2 };
        const result = await runWithAnalysisOperationSnapshot(
          { revision: 1, overrides },
          () =>
            client.execute("search_instructions", {
              mnemonic: "nop",
              limit: 10,
            }),
        );
        if (!result.ok)
          throw new Error(
            JSON.stringify(result.error, (_key, value) =>
              value instanceof Error
                ? { name: value.name, message: value.message }
                : value,
            ),
          );
        expect(result.ok).toBe(true);
        expect(result.value.result).toMatchObject({
          matches: [{ address: "0x1000" }, { address: "0x1008" }],
          searched: { instructions: 2, first: "0x1000", last: "0x1008" },
          complete: false,
        });
        const log = await commandLog(logPath);
        expect(log).not.toContain("pdfj @ 0x2000");
        expect(log).not.toContain("pdfj @ 0x10000");
      } finally {
        const closed = await client.close();
        expect(closed.ok).toBe(true);
      }
    });

    it("maps instructions before a function entry to that function's bounds", async () => {
      const executable = await makeProvider({
        aaa: { output: "" },
        iSSj: {
          output: '[{"name":"text","vaddr":4096,"vsize":36864,"perm":"r-x"}]',
        },
        omlj: { output: "[]" },
        aflj: {
          output:
            '[{"name":"fnEarlier","offset":8192,"size":4112,"minbound":4096,"maxbound":8208}]',
        },
        "pdfj @ 0x2000": {
          output: '{"ops":[{"addr":4096,"opcode":"nop","size":4}]}',
        },
        "p8 4 @ 0x1000": { output: "90909090" },
      });
      const provider = new RizinAnalysisProvider({
        ...process.env,
        REA_RIZIN_COMMAND: executable,
      });
      const client = provider.createClient(await hostTarget());
      try {
        const result = await client.execute("search_instructions", {
          mnemonic: "nop",
          start: "0x1000",
          end: "0x1010",
        });
        expect(result.ok).toBe(true);
        if (!result.ok) return;
        expect(result.value.result).toMatchObject({
          matches: [
            {
              address: "0x1000",
              procedure: { address: "0x2000", name: "fnEarlier" },
            },
          ],
          complete: true,
        });
      } finally {
        const closed = await client.close();
        expect(closed.ok).toBe(true);
      }
    });

    it("attributes each match to the function whose disassembly produced it", async () => {
      const executable = await makeProvider({
        aaa: { output: "" },
        iSSj: {
          output: '[{"name":"text","vaddr":4096,"vsize":36864,"perm":"r-x"}]',
        },
        omlj: { output: "[]" },
        aflj: {
          output: JSON.stringify([
            {
              name: "fnSplit",
              offset: 8192,
              size: 4112,
              minbound: 4096,
              maxbound: 8448,
            },
            { name: "fnGap", offset: 6144, size: 16, minbound: 6144 },
          ]),
        },
        "pdfj @ 0x2000": {
          output: '{"ops":[{"addr":4096,"opcode":"nop","size":4}]}',
        },
        "pdfj @ 0x1800": {
          output: '{"ops":[{"addr":6144,"opcode":"nop","size":4}]}',
        },
        "p8 4 @ 0x1000": { output: "90909090" },
        "p8 4 @ 0x1800": { output: "90909090" },
      });
      const provider = new RizinAnalysisProvider({
        ...process.env,
        REA_RIZIN_COMMAND: executable,
      });
      const client = provider.createClient(await hostTarget());
      try {
        const result = await client.execute("search_instructions", {
          mnemonic: "nop",
          limit: 10,
        });
        expect(result.ok).toBe(true);
        if (!result.ok) return;
        expect(result.value.result).toMatchObject({
          matches: [
            {
              address: "0x1000",
              procedure: { address: "0x2000", name: "fnSplit" },
            },
            {
              address: "0x1800",
              procedure: { address: "0x1800", name: "fnGap" },
            },
          ],
          complete: true,
        });
      } finally {
        const closed = await client.close();
        expect(closed.ok).toBe(true);
      }
    });
  },
);

describe.skipIf(process.platform === "win32")(
  "rizin search_bytes paging",
  () => {
    it("binds continuation cursors to the complete target identity", async () => {
      const { executable } = await makeScriptedProvider(`
const base = Number(process.argv[process.argv.indexOf("-m") + 1]);
const handle = (line) => {
  if (line === "iSSj")
    return {
      output: JSON.stringify([
        { name: "raw", vaddr: base, vsize: 8192, perm: "r-x" },
      ]),
    };
  if (line === "omlj") return { output: "[]" };
  if (line.startsWith("/xj "))
    return {
      output: JSON.stringify([{ offset: base + 16 }, { offset: base + 32 }]),
    };
  return {};
};
`);
      const host = await hostTarget();
      const raw = (baseAddress: string) => ({
        ...host,
        format: "raw-binary" as const,
        rawLoad: {
          baseAddress,
          entryPoint: baseAddress,
          entrySource: { kind: "caller" as const },
        },
      });
      const provider = new RizinAnalysisProvider({
        ...process.env,
        REA_RIZIN_COMMAND: executable,
      });
      const first = provider.createClient(raw("0x1000"));
      const second = provider.createClient(raw("0x1008"));
      try {
        const initial = await first.execute("search_bytes", {
          pattern: "9090",
          limit: 1,
        });
        if (!initial.ok)
          throw new Error(
            JSON.stringify(initial.error, (_key, value) =>
              value instanceof Error
                ? { name: value.name, message: value.message }
                : value,
            ),
          );
        const initialResult = initial.value.result as {
          matches: Array<{ address: string }>;
          next_cursor: string | null;
        };
        expect(initialResult.matches.map((match) => match.address)).toEqual([
          "0x1010",
        ]);
        expect(initialResult.next_cursor).not.toBeNull();

        const continued = await second.execute("search_bytes", {
          pattern: "9090",
          limit: 1,
          cursor: initialResult.next_cursor,
        });
        expect(continued.ok).toBe(false);
        if (continued.ok) return;
        expect(continued.error.userMessage).toContain("continuation cursor");
      } finally {
        expect((await first.close()).ok).toBe(true);
        expect((await second.close()).ok).toBe(true);
      }
    });

    it("pages a full limit when more than one thousand matches exist", async () => {
      const { executable } = await makeScriptedProvider(`
const handle = (line) => {
  if (line === "iSSj")
    return {
      output: JSON.stringify([
        { name: "text", vaddr: 4096, vsize: 8192, perm: "r-x" },
      ]),
    };
  if (line === "omlj") return { output: "[]" };
  if (line.startsWith("/xj "))
    return {
      output: JSON.stringify(
        Array.from({ length: 1001 }, (_, index) => ({
          offset: 4096 + index * 4,
        })),
      ),
    };
  return {};
};
`);
      const provider = new RizinAnalysisProvider({
        ...process.env,
        REA_RIZIN_COMMAND: executable,
      });
      const client = provider.createClient(await hostTarget());
      try {
        const result = await client.execute("search_bytes", {
          pattern: "9090",
          limit: 1000,
        });
        if (!result.ok)
          throw new Error(
            JSON.stringify(result.error, (_key, value) =>
              value instanceof Error
                ? { name: value.name, message: value.message }
                : value,
            ),
          );
        expect(result.value.result).toMatchObject({
          complete: false,
        });
        const value = result.value.result as {
          matches: unknown[];
          next_cursor: string | null;
        };
        expect(value.matches).toHaveLength(1000);
        expect(value.next_cursor).not.toBeNull();
      } finally {
        const closed = await client.close();
        expect(closed.ok).toBe(true);
      }
    });
  },
);

describe.skipIf(process.platform === "win32")(
  "rizin analyze_function session recovery",
  () => {
    it("recovers an analyzed session before continuing dossier reads after pdg crashes", async () => {
      const { executable, logPath } = await makeScriptedProvider(`
const handle = (line) => {
  if (line === "iij") return { output: "[]" };
  if (line === "Lc")
    return {
      output:
        "ghidra: Ghidra integration (Made by thestr4ng3r, LGPL-3.0-only)",
    };
  if (line === "afij @ main")
    return {
      output: JSON.stringify([
        {
          name: "main",
          offset: 4096,
          size: 32,
          signature: "int main(void)",
          calltype: "c",
          linear: true,
          realsz: 32,
          minbound: 4096,
        },
      ]),
    };
  if (line === "pdfj @ 0x1000") return { output: '{"ops":[]}' };
  if (line.startsWith("pdg ")) process.exit(1);
  if (line.startsWith("plf @ "))
    return { output: "0x1000 (set sp (- (var sp) (bv 64 0x40)))" };
  if (line === "axtj @ 0x1000" || line === "afxj @ 0x1000" || line === "afbj @ 0x1000")
    return { output: "[]" };
  return {};
};
`);
      const provider = new RizinAnalysisProvider({
        ...process.env,
        REA_RIZIN_COMMAND: executable,
      });
      const client = provider.createClient(await hostTarget());
      try {
        const result = await client.execute("analyze_function", {
          procedure: "main",
        });
        if (!result.ok)
          throw new Error(
            JSON.stringify(result.error, (_key, value) =>
              value instanceof Error
                ? { name: value.name, message: value.message }
                : value,
            ),
          );
        expect(result.value.result).toMatchObject({
          pseudocode: "0x1000 (set sp (- (var sp) (bv 64 0x40)))",
          facet_availability: { pseudocode: { available: true } },
        });
        const log = await commandLog(logPath);
        expect(log.filter((line) => line === "aaa")).toHaveLength(2);
        expect(log).toContain("afbj @ 0x1000");
      } finally {
        const closed = await client.close();
        expect(closed.ok).toBe(true);
      }
    });
  },
);

describe.skipIf(process.platform === "win32")("rizin edit rollbacks", () => {
  it("rolls back an annotation when the refreshed dossier fails", async () => {
    const { executable, logPath } = await makeScriptedProvider(`
let comment = "";
const handle = (line) => {
  if (line === "afij @ main")
    return {
      output:
        '[{"name":"main","offset":4096,"signature":"int main(void)","calltype":"c"}]',
    };
  if (line === "CC. @ 0x1000") return { output: comment + "\\n" };
  if (line.startsWith("CC- @ 0x1000; CCu base64:")) {
    const encoded = line.slice(
      "CC- @ 0x1000; CCu base64:".length,
      line.lastIndexOf(" @ "),
    );
    comment = Buffer.from(encoded, "base64").toString("utf8");
    return {};
  }
  if (line === "CC- @ 0x1000") {
    comment = "";
    return {};
  }
  return {};
};
`);
    const provider = new RizinAnalysisProvider({
      ...process.env,
      REA_RIZIN_COMMAND: executable,
    });
    const client = provider.createClient(await hostTarget());
    try {
      const result = await client.execute("annotate_native_function", {
        procedure: "main",
        comment: "note",
      });
      expect(result.ok).toBe(false);
      if (result.ok) return;
      expect(result.error.message).not.toContain("could not restore");
      expect(await commandLog(logPath)).toContain("CC- @ 0x1000");
    } finally {
      const closed = await client.close();
      expect(closed.ok).toBe(true);
    }
  });

  it("rolls back loaded types when a later lookup fails", async () => {
    const { executable, logPath } = await makeScriptedProvider(`
let loaded = [];
const handle = (line) => {
  if (line === "tj")
    return {
      output: JSON.stringify(
        loaded.map((type) => ({ type, kind: "struct" })),
      ),
    };
  if (line.startsWith("to ")) {
    loaded = ["Thing"];
    return {};
  }
  if (line === "tsj Thing")
    return { output: JSON.stringify({ name: "Thing", size: 4 }) };
  if (line === "tj Thing")
    return { error: "ERROR: injected lookup failure" };
  if (line === "t- Thing") {
    loaded = [];
    return {};
  }
  return {};
};
`);
    const provider = new RizinAnalysisProvider({
      ...process.env,
      REA_RIZIN_COMMAND: executable,
    });
    const client = provider.createClient(await hostTarget());
    try {
      const result = await client.execute("define_native_data_types", {
        declarations: "struct Thing { int a; };",
      });
      expect(result.ok).toBe(false);
      if (result.ok) return;
      expect(result.error.message).not.toContain("could not remove");
      expect(await commandLog(logPath)).toContain("t- Thing");
      const retried = await client.execute("define_native_data_types", {
        declarations: "struct Thing { int a; };",
      });
      expect(retried.ok).toBe(false);
      if (retried.ok) return;
      expect(retried.error.message).not.toContain("already holds");
    } finally {
      const closed = await client.close();
      expect(closed.ok).toBe(true);
    }
  });
});
