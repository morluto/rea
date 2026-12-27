import { expect, it } from "vitest";

import { createCli } from "../../../src/cli.js";
import { serveInProcessCli } from "../../support/cli/serveInProcessCli.js";

const fileInspectionCommands = [
  "inspect-sqlite-database",
  "inspect-python-pyc",
  "inspect-apk-signature",
  "inspect-packet-capture",
  "decode-signal-recording",
  "inspect-model-artifact",
  "inspect-elf-notes",
  "inspect-native-initializers",
  "inspect-elf-unwind-ranges",
  "inspect-kernel-module",
  "inspect-kernel-build-config",
  "inspect-byte-entropy",
  "inspect-pe-resources",
  "inspect-pe-certificates",
  "inspect-native-exports",
  "inspect-binary-layout",
  "inspect-recorded-crash",
  "inspect-go-binary",
  "inspect-rust-binary",
  "inspect-gpu-code-objects",
  "inspect-il2cpp-metadata",
  "inspect-native-data-type",
] as const;

const nulFreePattern = "^[^\\x00]*$";

const serveJson = async (
  cli: ReturnType<typeof createCli>,
  argv: readonly string[],
): Promise<{ exitCode: number; json: Record<string, unknown> }> => {
  const result = await serveInProcessCli(cli, [...argv, "--json"]);
  return {
    exitCode: result.exitCode,
    json: JSON.parse(result.stdout) as Record<string, unknown>,
  };
};

it("advertises a NUL-free path and refuses a NUL-bearing target for every file inspection command", async () => {
  const cli = createCli({});
  for (const command of fileInspectionCommands) {
    const advertised = await serveJson(cli, [command, "--schema"]);
    const args = advertised.json.args as Record<string, unknown>;
    const properties = args.properties as Record<string, unknown>;
    const path = properties.path as Record<string, unknown>;
    expect(path, `${command} --schema`).toMatchObject({
      type: "string",
      minLength: 1,
      pattern: nulFreePattern,
    });

    const rejected = await serveJson(cli, [command, "sample\x00.bin"]);
    expect(rejected.exitCode, command).toBe(1);
    expect(rejected.json, command).toMatchObject({
      code: "VALIDATION_ERROR",
      fieldErrors: expect.arrayContaining([
        expect.objectContaining({ path: "path", code: "invalid_format" }),
      ]),
    });

    const admitted = await serveJson(cli, [command, "missing-sample.bin"]);
    const fieldErrors = (admitted.json.fieldErrors ?? []) as {
      path?: string;
    }[];
    expect(fieldErrors, command).not.toEqual(
      expect.arrayContaining([expect.objectContaining({ path: "path" })]),
    );
  }
});
