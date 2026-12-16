import { execFile } from "node:child_process";
import { copyFile } from "node:fs/promises";
import { join } from "node:path";
import { promisify } from "node:util";

import { describe, expect } from "vitest";

import { evidenceResultOf } from "../../../src/contracts/toolOutputSchemaPrimitives.js";
import { demangleSwiftSchema } from "../../../src/domain/native/nativeInspection.js";
import { createTestTempDirectory } from "../../fixtures/temporaryDirectory.js";
import { cliTest } from "../../support/cli/cliFixture.js";

const demangledSchema = evidenceResultOf(demangleSwiftSchema);
const execute = promisify(execFile);

const environment = {
  REA_LOG_LEVEL: "silent",
  REA_ANALYSIS_PROVIDER: "auto",
} as const;

/** Copy a host program to serve as the evidence-identity artifact. */
const evidenceTarget = async () => {
  const path = join(await createTestTempDirectory("rea-demangle-"), "tool");
  await copyFile("/usr/bin/true", path);
  return path;
};

describe("Swift demangling CLI with line-terminator characters", () => {
  cliTest.skipIf(process.platform !== "darwin")(
    "keeps a carriage return in the symbol",
    async ({ cli }) => {
      const result = await cli.run({
        arguments: [
          "demangle-swift",
          await evidenceTarget(),
          "$s4main3FooV",
          "carriage\r",
          "--json",
        ],
        environment,
      });
      expect(result.exitCode).toBe(0);
      expect(result.json).toMatchObject({
        normalized_result: {
          symbols: [
            { input: "$s4main3FooV", output: "main.Foo", status: "demangled" },
            { input: "carriage\r", output: "carriage\r", status: "unchanged" },
          ],
        },
      });
    },
  );

  cliTest("rejects a symbol spanning lines as input", async ({ cli }) => {
    const missingTarget = join(
      await createTestTempDirectory("rea-demangle-invalid-input-"),
      "absent",
    );
    const result = await cli.run({
      arguments: [
        "demangle-swift",
        missingTarget,
        "$s4main3FooV",
        "$s4main\n3FooV",
        "--json",
      ],
      environment,
    });
    expect(result.signal).toBeNull();
    expect(result.exitCode).toBe(1);
    expect(result.json).toMatchObject({
      code: "VALIDATION_ERROR",
      fieldErrors: expect.arrayContaining([
        expect.objectContaining({ path: "symbols.1", missing: false }),
      ]),
    });
  });

  cliTest(
    "emits compact JSON for missing-argument validation on piped stdout",
    async ({ cli }) => {
      const result = await cli.run({
        arguments: ["demangle-swift", "--json"],
        environment,
      });
      expect(result.signal).toBeNull();
      expect(result.exitCode).toBe(1);
      expect(result.stderr).toBe("");
      expect(result.json).toEqual(
        expect.objectContaining({
          code: "VALIDATION_ERROR",
          message: expect.stringMatching(/\S/),
        }),
      );
      // Piped stdout must stay compact; Incur's Formatter always indents.
      expect(result.stdout).not.toContain("\n  ");
      expect(result.stdout).toBe(`${JSON.stringify(result.json)}\n`);
    },
  );
});

describe.skipIf(process.platform !== "darwin")(
  "native Swift demangling through packaged MCP",
  () => {
    cliTest(
      "passes option-like symbols to swift-demangle as symbols",
      async ({ cli }) => {
        const target = await evidenceTarget();
        const call = await cli.sharedMcpCall!();
        const opened = await call("open_binary", { path: target });
        expect(opened.isError, JSON.stringify(opened.content)).not.toBe(true);
        const called = await call("demangle_swift", {
          symbols: ["-help", "--simplified", "$s4main3FooV", "carriage\r"],
        });
        expect(called.isError, JSON.stringify(called.content)).not.toBe(true);
        expect(
          demangledSchema.parse(called.structuredContent).normalized_result
            .symbols,
        ).toEqual([
          { input: "-help", output: "-help", status: "unchanged" },
          {
            input: "--simplified",
            output: "--simplified",
            status: "unchanged",
          },
          { input: "$s4main3FooV", output: "main.Foo", status: "demangled" },
          { input: "carriage\r", output: "carriage\r", status: "unchanged" },
        ]);

        const spanning = await call("demangle_swift", {
          symbols: ["$s4main\n3FooV"],
        });
        expect(spanning.isError).toBe(true);
        expect(JSON.stringify(spanning.content)).toContain(
          "Each Swift symbol must be one line.",
        );
        const invalidNativeString = await call("demangle_swift", {
          symbols: ["$s4main\0FooV"],
        });
        expect(invalidNativeString.isError).toBe(true);
        expect(JSON.stringify(invalidNativeString.content)).toContain(
          "Swift symbols cannot contain NUL.",
        );
      },
    );

    cliTest(
      "reports undecodable symbols with any Swift mangling prefix as invalid",
      async ({ cli }) => {
        const target = await evidenceTarget();
        const call = await cli.sharedMcpCall!();
        const opened = await call("open_binary", { path: target });
        expect(opened.isError, JSON.stringify(opened.content)).not.toBe(true);
        // Embedded Swift ($e) decoding depends on the installed toolchain, so
        // only manglings every supported demangler decodes are expected valid.
        const decodable = ["_T0", "$S", "_$S"];
        const prefixes = [...decodable, "$e", "_$e"];

        const called = await call("demangle_swift", {
          symbols: [
            ...decodable.map((prefix) => `${prefix}4main3FooV`),
            ...prefixes.map((prefix) => `${prefix}Bogus`),
            "_Tprintf",
            // Current swift-demangle prints these undecoded names as
            // _T0Bogus, __stack_chk_fail and $strlen.
            "__T0Bogus",
            "___stack_chk_fail",
            "strlen",
          ],
        });
        expect(called.isError, JSON.stringify(called.content)).not.toBe(true);
        const result = demangledSchema.parse(
          called.structuredContent,
        ).normalized_result;
        const { symbols } = result;
        expect(symbols.map(({ status }) => status)).toEqual([
          ...decodable.map(() => "demangled"),
          ...prefixes.map(() => "invalid"),
          "unchanged",
          "invalid",
          "unchanged",
          "unchanged",
        ]);
        // Toolchain versions can differ in their undecoded spelling. Compare
        // retained Evidence with the actual producer instead of rewriting it
        // to match the input or requiring one toolchain's adjustment.
        const command = result.provenance.find(
          ({ tool }) => tool === "swift-demangle",
        )?.command;
        const executable = command?.[0];
        if (executable === undefined || command === undefined)
          throw new Error("Missing demangler command provenance");
        const { stdout } = await execute(executable, command.slice(1));
        expect(symbols.map(({ output }) => output)).toEqual(
          stdout.replace(/\n$/u, "").split("\n"),
        );
      },
    );
  },
);
