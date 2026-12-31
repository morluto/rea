import { writeFile } from "node:fs/promises";
import { join } from "node:path";

import { describe, expect, it } from "vitest";

import { createTestTempDirectory } from "../../../tests/fixtures/temporaryDirectory.js";
import { TestReverseEngineeringService } from "../../../tests/support/reverseEngineeringService.js";

const fixture = async () => {
  const directory = await createTestTempDirectory("rea-rizin-suite-");
  const path = join(directory, "fixture.bin");
  const assembly = join(directory, "fixture.s");
  await writeFile(path, Buffer.from([0x7f, 0x45, 0x4c, 0x46]));
  await writeFile(assembly, "ret");
  return { directory, path, assembly };
};

describe("ReverseEngineeringService rizin suite", () => {
  it("accepts a PATH-resolved program name without treating it as an artifact", async () => {
    const service = new TestReverseEngineeringService({
      run: async () => ({ stdout: "", stderr: "" }),
    });
    try {
      const result = await service.runWithRzRun({ program: "echo" });
      expect(result.ok).toBe(true);
    } finally {
      await service.close();
    }
  });

  it("routes every suite tool through the rizin command port", async () => {
    const { directory, path, assembly } = await fixture();
    const calls: Array<{ command: string; arguments: readonly string[] }> = [];
    const service = new TestReverseEngineeringService({
      run: async (command, arguments_) => {
        calls.push({ command, arguments: arguments_ });
        return { stdout: "[]", stderr: "" };
      },
    });
    try {
      const cases = [
        [
          "inspect_with_rz_bin",
          () => service.inspectWithRzBin({ path, operation: "sections" }),
        ],
        [
          "execute_rz_asm",
          () =>
            service.executeRzAsm({
              operation: "assemble",
              arch: "x86",
              bits: 64,
              input: "ret",
            }),
        ],
        [
          "execute_rz_hash",
          () =>
            service.executeRzHash({
              operation: "hash",
              path,
              algorithms: ["sha256"],
            }),
        ],
        [
          "inspect_with_rz_find",
          () =>
            service.inspectWithRzFind({
              path,
              operation: "string",
              pattern: "x",
            }),
        ],
        [
          "compare_with_rz_diff",
          () =>
            service.compareWithRzDiff({
              operation: "bytes",
              path_a: path,
              path_b: path,
            }),
        ],
        [
          "inspect_with_rz_sign",
          () => service.inspectWithRzSign({ operation: "inspect_flirt", path }),
        ],
        [
          "convert_with_rz_ax",
          () => service.convertWithRzAx({ mode: "raw_to_hex", value: "x" }),
        ],
        [
          "generate_with_rz_gg",
          () =>
            service.generateWithRzGg({
              assembly_path: assembly,
              arch: "x86",
              bits: 32,
            }),
        ],
        [
          "run_with_rz_run",
          () => service.runWithRzRun({ program: path, arguments: ["x"] }),
        ],
        [
          "archive_with_rz_ar",
          () => service.archiveWithRzAr({ operation: "list", path }),
        ],
        [
          "inspect_with_rizin",
          () => service.inspectWithRizin({ path, operation: "file_info" }),
        ],
        [
          "analyze_function_with_rizin",
          () => service.analyzeFunctionWithRizin({ path, function: "main" }),
        ],
      ] as const;

      for (const [operation, run] of cases) {
        const result = await run();
        expect(result.ok, operation).toBe(true);
        if (!result.ok) continue;
        expect(result.value.operation).toBe(operation);
        expect(result.value.provider.id).toBe("rizin");
        expect(calls.at(-1)?.command).toBe(
          operation === "inspect_with_rizin" ||
            operation === "analyze_function_with_rizin"
            ? "rizin"
            : operation
                .replace(
                  /^(inspect_with|execute|compare_with|convert_with|generate_with|run_with|archive_with)_/u,
                  "",
                )
                .replaceAll("_", "-"),
        );
      }
      expect(calls).toHaveLength(cases.length);
    } finally {
      await service.close();
      await directory;
    }
  });
});
