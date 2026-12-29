import { fileIdentity } from "../fixtures/evidenceSubject.js";
import { expect } from "vitest";
import { contractNamed } from "../../src/cli/contractCliDescription.js";
import { GO_TOOL_CONTRACTS } from "../../src/contracts/go/goToolContracts.js";
import { RUST_TOOL_CONTRACTS } from "../../src/contracts/rust/rustToolContracts.js";
import { createGoBinaryFixture } from "../fixtures/go/image.js";
import { createRustImage } from "../fixtures/rust/image.js";
import { createTestTempDirectory } from "../fixtures/temporaryDirectory.js";
import { join } from "node:path";
import { writeFile } from "node:fs/promises";
import { cliTest } from "../support/cli/cliFixture.js";

const languageContracts = [
  ...GO_TOOL_CONTRACTS,
  ...RUST_TOOL_CONTRACTS,
] as const;

const languages = [
  {
    language: "go",
    operation: "inspect_go_binary",
    image: () => createGoBinaryFixture({ omitBuildInfo: true }).bytes,
  },
  {
    language: "rust",
    operation: "inspect_rust_binary",
    image: () =>
      createRustImage({ format: "elf", omitSection: true, includeRustc: true }),
  },
] as const;

cliTest.for(languages)(
  "names a Hexagon ELF and refuses a damaged one through $language CLI/MCP",
  async ({ language, operation, image }, { cli }) => {
    const root = await createTestTempDirectory("rea-elf-machine-identity-");
    const call = await cli.sharedMcpCall!();
    const inspect = async (name: string, bytes: Buffer) => {
      const path = join(root, name);
      await writeFile(path, bytes);
      return {
        output: await cli.run({
          arguments: [`inspect-${language}-binary`, path, "--json"],
        }),
        response: await call(operation, { path }),
      };
    };
    const hexagon = image();
    hexagon.writeUInt16LE(164, 18);
    const { output, response } = await inspect("hexagon.elf", hexagon);
    expect(output.exitCode, output.stderr).toBe(0);
    expect(response.isError, JSON.stringify(response)).not.toBe(true);
    for (const value of [output.json, response.structuredContent]) {
      const evidence = contractNamed(
        languageContracts,
        operation,
      ).outputSchema.parse(value);
      expect(evidence.normalized_result).toMatchObject({
        architecture: "hexagon",
      });
      expect(fileIdentity(evidence.subject).architecture).toBe("hexagon");
    }

    const damaged = image();
    damaged[0] = 0;
    const refused = await inspect("damaged.elf", damaged);
    expect(refused.output.exitCode).not.toBe(0);
    expect(refused.output.json).not.toHaveProperty("normalized_result");
    expect(refused.response.isError).toBe(true);
    expect(refused.response.structuredContent).toBeUndefined();
  },
);
