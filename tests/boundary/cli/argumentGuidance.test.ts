import { estimateTokenCount } from "tokenx";
import { expect, it } from "vitest";

import { createCli } from "../../../src/cli.js";
import { MAX_SELECTED_LOCALES } from "../../../src/domain/apktool/apktoolResourceAnalysis.js";
import { serveCli } from "./cliServeHarness.js";

it.each([
  ["analyze"],
  ["decompile"],
  ["setup", "--no-client"],
  ["search", "/caller/selected", "needle", "--kind", "unrecognized"],
])(
  "keeps correction fields and concise guidance for invalid CLI arguments: %j",
  async (...argv) => {
    const cli = createCli({});
    let text = "";
    let exit = 0;
    await cli.serve([...argv, "--json"], {
      stdout: (chunk) => {
        text += chunk;
      },
      exit: (code) => {
        exit = code;
      },
      env: {},
    });
    expect(exit).toBe(1);
    const result = JSON.parse(text);
    expect(result).toMatchObject({
      code: "VALIDATION_ERROR",
      message: expect.stringMatching(/arguments.*expected type/iu),
      fieldErrors: expect.any(Array),
    });
    expect(text).not.toContain("Details:");
    for (const field of result.fieldErrors) {
      expect(field).not.toHaveProperty("maximum");
    }
    if (argv[0] === "search")
      expect(result.fieldErrors).toEqual(
        expect.arrayContaining([
          expect.objectContaining({
            path: "kind",
            code: "invalid_value",
            missing: false,
            message: expect.stringContaining('"strings"|"procedures"'),
          }),
        ]),
      );
    else if (argv[0] === "setup")
      expect(result.fieldErrors).toEqual(
        expect.arrayContaining([
          expect.objectContaining({
            path: "client",
            missing: false,
            expected: "array",
          }),
        ]),
      );
    else
      expect(result.fieldErrors).toEqual(
        expect.arrayContaining([
          expect.objectContaining({
            path: "path",
            missing: true,
            expected: "string",
          }),
        ]),
      );
  },
);

it.each([
  ["analyze"],
  ["setup", "--dry-run", "--skill=maybe"],
  ["analyze", "--bogus"],
])(
  "counts the emitted argument failure output for %j across formats and envelopes",
  async (...argv) => {
    for (const selection of [
      ["--json"],
      ["--format", "yaml"],
      ["--format", "toon"],
      ["--format", "md"],
      ["--json", "--full-output"],
      ["--format", "yaml", "--full-output"],
      ["--format", "md", "--full-output"],
    ]) {
      const cli = createCli({});
      let plain = "";
      let counted = "";
      const options = {
        env: {},
        exit: () => undefined,
        stdout: (chunk: string) => {
          plain += chunk;
        },
      };
      await cli.serve([...argv, ...selection], options);
      const counter = createCli({});
      await counter.serve([...argv, ...selection, "--token-count"], {
        ...options,
        stdout: (chunk: string) => {
          counted += chunk;
        },
      });
      expect(
        Number(counted.trim()),
        `${argv.join(" ")} ${selection.join(" ")}`,
      ).toBe(estimateTokenCount(plain));
    }
  },
);

it("leaves non-ADB over-limit argument errors unchanged", async () => {
  const result = await serveCli([
    "decode-android-resources",
    "/nonexistent/app.apk",
    ...Array.from({ length: MAX_SELECTED_LOCALES + 1 }, () => [
      "--locales",
      "de",
    ]).flat(),
    "--json",
  ]);
  expect(result.exitCode).toBe(1);
  const output = JSON.parse(result.stdout);
  expect(output).toMatchObject({
    code: "VALIDATION_ERROR",
    fieldErrors: [
      expect.objectContaining({ path: "locales", code: "too_big" }),
    ],
  });
  expect(output.fieldErrors[0]).not.toHaveProperty("maximum");
});
