import { expect, it } from "vitest";
// distinct-adapter: CLI checks apktool launcher configuration refusals, locale option validation and per-invocation exit status. MCP boundary checks advertised schemas, locale bounds, provider pass-through and batched string-table requests.
import { toolSetupRemediation } from "../../../src/domain/toolSetupRemediation.js";

import {
  expectConfigurationRefusal,
  serveCli as serve,
} from "./cliServeHarness.js";

const MISSING_APKTOOL =
  process.platform === "win32"
    ? "C:\\nonexistent\\apktool"
    : "/nonexistent/apktool";

const apktoolMissingRepair = toolSetupRemediation(
  "apktool",
  "Set REA_APKTOOL_COMMAND",
);

it.each([
  [
    ["inspect-apktool-client", "--json"],
    MISSING_APKTOOL,
    `The selected apktool launcher was not found: ${MISSING_APKTOOL}`,
    apktoolMissingRepair,
  ],
  [
    ["decode-android-resources", "/targets/app.apk", "--json"],
    MISSING_APKTOOL,
    `The selected apktool launcher was not found: ${MISSING_APKTOOL}`,
    apktoolMissingRepair,
  ],
  [
    ["decode-android-resources", "/targets/app.apk", "--json"],
    "relative/apktool",
    "REA_APKTOOL_COMMAND must be an absolute path to the apktool launcher",
    "Set REA_APKTOOL_COMMAND to an absolute apktool launcher path",
  ],
])(
  "%j with REA_APKTOOL_COMMAND=%s names the host requirement",
  async (argv, command, reason, repair) => {
    const result = await serve(argv, { REA_APKTOOL_COMMAND: command });
    expectConfigurationRefusal(result, reason, repair);
  },
);

it("validates the locale option before launching apktool", async () => {
  const result = await serve([
    "decode-android-resources",
    "/targets/app.apk",
    "--locale",
    "not a locale",
    "--json",
  ]);
  expect(result.exitCode).toBe(1);
  expect(JSON.parse(result.stdout)).toMatchObject({
    code: "VALIDATION_ERROR",
    fieldErrors: [
      {
        code: "invalid_format",
        path: "locale",
      },
    ],
  });
});

it("reports each invocation's effective exit status and restores the host status", async () => {
  const originalExitCode = process.exitCode;
  process.exitCode = 23;
  try {
    const environment = { REA_APKTOOL_COMMAND: MISSING_APKTOOL };
    const failed = await serve(
      ["inspect-apktool-client", "--json"],
      environment,
    );
    expect(failed.exitCode).toBe(1);
    expectConfigurationRefusal(
      failed,
      "The selected apktool launcher was not found",
      apktoolMissingRepair,
    );
    expect(process.exitCode).toBe(23);

    const success = await serve(
      ["inspect-apktool-client", "--help"],
      environment,
    );
    expect(success.exitCode).toBe(0);
    expect(success.stdout).toContain(
      "Inspect the caller-selected apktool launcher",
    );
    expect(process.exitCode).toBe(23);

    const parserFailure = await serve(
      [
        "decode-android-resources",
        "/targets/app.apk",
        "--locale",
        "not a locale",
        "--json",
      ],
      environment,
    );
    expect(parserFailure.exitCode).toBe(1);
    expect(JSON.parse(parserFailure.stdout)).toMatchObject({
      code: "VALIDATION_ERROR",
    });
    expect(process.exitCode).toBe(23);
  } finally {
    process.exitCode = originalExitCode;
  }
});
