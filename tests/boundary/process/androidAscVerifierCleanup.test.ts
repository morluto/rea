import { fileURLToPath } from "node:url";
import { expect } from "vitest";
import { z } from "zod";

import { processTest } from "../../support/process/processFixture.js";

const harness = fileURLToPath(
  new URL("../../fixtures/android/ascVerifierLifecycle.mjs", import.meta.url),
);
const eventSchema = z.record(z.string(), z.unknown());
const outcomeSchema = z.object({
  events: z.array(eventSchema),
  passMessages: z.array(z.string()),
  transportOptions: z.record(z.string(), z.unknown()).nullable(),
  failure: z.array(z.string()).nullable(),
});
const scenarios = [
  {
    scenario: "success",
    exitCode: 0,
    message: null,
    closes: ["client.close", "transport.close", "commands.close"],
  },
  {
    scenario: "cli-failure",
    exitCode: 1,
    message: "ASC CLI timeout",
    closes: ["commands.close"],
  },
  {
    scenario: "mcp-timeout",
    exitCode: 1,
    message: "ASC MCP timeout",
    closes: ["client.close", "transport.close", "commands.close"],
  },
  {
    scenario: "transport-close-failure",
    exitCode: 1,
    message: "transport close failure",
    closes: ["client.close", "transport.close", "commands.close"],
  },
  {
    scenario: "commands-close-failure",
    exitCode: 1,
    message: "commands close failure",
    closes: ["client.close", "transport.close", "commands.close"],
  },
] as const;

processTest.skipIf(process.platform === "win32").for(scenarios)(
  "owns ASC verifier CLI/MCP cleanup through $scenario",
  async ({ scenario, exitCode, message, closes }, { processes }) => {
    const result = await processes.run(process.execPath, [harness, scenario], {
      env: { ...process.env },
    });
    expect(result.exitCode, result.stderr + result.stdout).toBe(exitCode);
    const outcome = outcomeSchema.parse(JSON.parse(result.stdout));
    if (message === null) expect(outcome.failure).toBeNull();
    else expect(outcome.failure?.join("\n")).toContain(message);

    const types = outcome.events.map((event) => event.type);
    const closeIndexes = closes.map((name) => types.indexOf(name));
    expect(
      closeIndexes.every((index) => index >= 0),
      JSON.stringify(types),
    ).toBe(true);
    expect(closeIndexes).toEqual(
      [...closeIndexes].sort((left, right) => left - right),
    );

    const cli = outcome.events.find((event) => event.type === "commands.exec");
    expect(cli).toMatchObject({
      command: process.execPath,
      timeout: 150_000,
      args: expect.arrayContaining([
        "search-android-classes",
        "/fixture/ApiDemos-debug.apk",
        "ApiDemos",
        "--backend",
        "asc",
        "--format",
        "json",
      ]),
    });
    expect(cli?.envKeys).toContain("JAVA_HOME");
    expect(cli?.envKeys).not.toContain("REA_JADX_MCP_JAR");

    if (scenario === "cli-failure") {
      expect(outcome.transportOptions).toBeNull();
      return;
    }
    expect(outcome.transportOptions).toMatchObject({
      command: process.execPath,
      arguments: [expect.stringContaining("scripts/rea.mjs"), "mcp"],
      expectedCommand: null,
      sweepTokenOwnedProcesses: true,
      hasJadxJar: false,
    });
    expect(outcome.transportOptions?.javaHome).toContain(
      "absent-java-for-asc-verification",
    );
    expect(outcome.transportOptions?.envKeys).not.toContain("REA_JADX_MCP_JAR");
    expect(types).toContain("commands.adopt");
    const toolCall = outcome.events.find(
      (event) =>
        event.type === "client.callTool" &&
        event.name === "search_android_classes",
    );
    expect(toolCall?.timeout).toBe(150_000);
    if (scenario === "success") {
      expect(outcome.passMessages).toEqual([
        "PASS actual ASC CLI Evidence, raw DEX identity and no Java/JADX dependency",
        "PASS actual ASC MCP discovery, selection, CLI parity and artifact-bound Evidence",
        "PASS real no-match and unsupported-operation outcomes without fallback",
        "PASS original APK unchanged; static analysis never executes the APK",
      ]);
    }
  },
);
