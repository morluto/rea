import { writeFile } from "node:fs/promises";
import { join } from "node:path";
import { expect } from "vitest";
import { createTestTempDirectory } from "../../fixtures/temporaryDirectory.js";
import { cliTest } from "../../support/cli/cliFixture.js";

cliTest.for(["inspect-pe-imports", "inspect-pe-resources"])(
  "classifies a short %s target by the bytes it holds",
  async (command, { cli }) => {
    const root = await createTestTempDirectory("rea-pe-short-header-");
    const run = async (name: string, bytes: Buffer) => {
      const path = join(root, name);
      await writeFile(path, bytes);
      const result = await cli.run({ arguments: [command, path, "--json"] });
      expect(result.exitCode, result.stderr).not.toBe(0);
      return result.json;
    };

    expect(await run("foreign.bin", Buffer.from("x"))).toMatchObject({
      details: {
        failure_kind: "unrecognized",
        reason: "Missing DOS MZ signature",
      },
    });
    for (const [name, bytes] of [
      ["m.exe", Buffer.from("M")],
      ["mz.exe", Buffer.from("MZ")],
    ] as const)
      expect(await run(name, bytes)).toMatchObject({
        details: {
          failure_kind: "truncated",
          offset: 0,
          field: "header",
          available_bytes: bytes.length,
          required_bytes: 28,
          reason: `truncated DOS MZ header: ${String(bytes.length)} bytes available, at least 28 required`,
        },
      });
  },
);
