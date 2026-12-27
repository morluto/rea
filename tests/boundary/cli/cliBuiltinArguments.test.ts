import { spawnSync } from "node:child_process";
import { mkdir, readFile, readdir, writeFile } from "node:fs/promises";
import { join, resolve } from "node:path";

import { describe, expect, it } from "vitest";

import { createTestTempDirectory } from "../../fixtures/temporaryDirectory.js";

import {
  classifyMcpAddDiscovery,
  isProjectScopedAmpRegistration,
  parseCliGlobalArguments,
  readMcpAddArguments,
} from "../../../src/cliBuiltinArguments.js";

const projectScoped = (arguments_: readonly string[]): boolean =>
  isProjectScopedAmpRegistration(parseCliGlobalArguments(arguments_));

describe("mcp add discovery classification", () => {
  it("bypasses help and listing flags", () => {
    for (const flag of [
      "--help",
      "-h",
      "--llms",
      "--llms-full",
      "--mcp",
      "--update",
      "--incur-update-check",
    ]) {
      expect(classifyMcpAddDiscovery(new Set([flag]))).toBe("bypass");
    }
  });

  it("answers version and schema inside the mcp add special-casing", () => {
    expect(classifyMcpAddDiscovery(new Set(["--version"]))).toBe("version");
    expect(classifyMcpAddDiscovery(new Set(["--schema"]))).toBe("schema");
  });

  it("keeps routing precedence when several discovery flags combine", () => {
    expect(classifyMcpAddDiscovery(new Set(["--help", "--version"]))).toBe(
      "bypass",
    );
    expect(classifyMcpAddDiscovery(new Set(["--version", "--schema"]))).toBe(
      "version",
    );
  });

  it("returns undefined for real registrations", () => {
    expect(classifyMcpAddDiscovery(new Set(["--json"]))).toBeUndefined();
    expect(classifyMcpAddDiscovery(new Set())).toBeUndefined();
  });
});

describe("project-scoped Amp registration guard", () => {
  it("only refuses valid project-scoped requests that include Amp", () => {
    expect(projectScoped(["mcp", "add", "--agent", "amp"])).toBe(false);
    const project = ["mcp", "add", "--no-global"];
    expect(projectScoped(project)).toBe(true);
    expect(projectScoped([...project, "--agent", "amp"])).toBe(true);
    expect(
      projectScoped([...project, "--agent", "cursor", "--agent=amp"]),
    ).toBe(true);
    expect(projectScoped([...project, "--agents", "cursor"])).toBe(false);
  });

  it("passes project-scoped non-Amp agents through", () => {
    expect(
      projectScoped(["mcp", "add", "--no-global", "--agent", "claude-code"]),
    ).toBe(false);
  });

  it("passes discovery requests through, matching mcp add discovery", () => {
    for (const discovery of [
      "--help",
      "-h",
      "--llms",
      "--llms-full",
      "--version",
      "--schema",
    ]) {
      expect(
        projectScoped([
          "mcp",
          "add",
          "--no-global",
          "--agent",
          "amp",
          discovery,
        ]),
      ).toBe(false);
    }
    expect(projectScoped(["mcp", "add", "--no-global", "--help"])).toBe(false);
  });

  it("reads equals-form agents the same way dispatch does", () => {
    expect(
      projectScoped(["mcp", "add", "--no-global", "--agent=claude-code"]),
    ).toBe(false);
    const options = ["--no-global", "--command=--agent"];
    expect(projectScoped(["mcp", "add", ...options])).toBe(true);
    expect(projectScoped(["mcp", "add", ...options, "amp"])).toBe(false);
    expect(
      readMcpAddArguments(
        parseCliGlobalArguments(["mcp", "add", ...options, "amp"]),
        2,
      ),
    ).toMatchObject({
      agents: [],
      commandText: "--agent",
      validation: {
        ok: false,
        error: { kind: "unexpected_argument", token: "amp" },
      },
    });
  });

  it("passes other commands through", () => {
    expect(projectScoped(["mcp", "doctor"])).toBe(false);
    expect(projectScoped(["doctor"])).toBe(false);
    expect(projectScoped(["mcp", "add", "--no-global", "--agent", "Amp"])).toBe(
      false,
    );
  });
});

describe("project-scoped Amp registration launcher", () => {
  it("refuses explicit Amp and default-agent requests without writing settings", async () => {
    const home = await createTestTempDirectory("rea-amp-launcher-home-");
    const workingDirectory = await createTestTempDirectory(
      "rea-amp-launcher-cwd-",
    );
    const ampDirectory = join(home, ".config", "amp");
    await mkdir(ampDirectory, { recursive: true });
    const settingsPath = join(ampDirectory, "settings.json");
    const sentinel = JSON.stringify({ preexisting: true });
    await writeFile(settingsPath, sentinel);
    for (const args of [
      ["mcp", "add", "--no-global", "--agent", "amp", "--json"],
      ["mcp", "add", "--no-global", "--json"],
      ["mcp", "add", "--no-global", "--agent=amp", "--json"],
      [
        "mcp",
        "add",
        "--no-global",
        "--agent",
        "claude-code",
        "--agent=amp",
        "--json",
      ],
    ]) {
      const result = spawnSync(
        process.execPath,
        [resolve("scripts/rea.mjs"), ...args],
        {
          cwd: workingDirectory,
          env: {
            PATH: process.env.PATH ?? "",
            HOME: home,
            REA_LOG_LEVEL: "silent",
          },
          encoding: "utf8",
          timeout: 60_000,
        },
      );
      expect(result.error).toBeUndefined();
      expect(result.signal).toBeNull();
      expect(result.status).toBe(1);
      expect(JSON.parse(result.stdout)).toEqual({
        ok: false,
        error: {
          code: "AMP_PROJECT_SCOPE_UNSUPPORTED",
          message: expect.any(String),
        },
      });
      expect(result.stderr).toBe("");
      expect(await readFile(settingsPath, "utf8")).toBe(sentinel);
      expect(await readdir(workingDirectory)).toEqual([]);
    }
  });
});

describe("command option values spelled like REA's own flags", () => {
  const valueFlags = (command: string) =>
    command === "capture"
      ? new Set(["--argument", "--output", "-a"])
      : undefined;
  const parse = (arguments_: readonly string[]) =>
    parseCliGlobalArguments(arguments_, valueFlags);

  it("keeps the token after a value-taking option as that option's value", () => {
    for (const value of [
      "--version",
      "--help",
      "-h",
      "--schema",
      "--llms",
      "--mcp",
      "--json",
      "--full-output",
      "--no-retain",
      "--update",
    ]) {
      const global = parse(["capture", "--argument", value, "--json"]);
      expect(global.command, value).toEqual(["capture", "--argument", value]);
      expect([...global.flags], value).toEqual(["--json"]);
      expect([...global.optionValueIndices], value).toEqual([2]);
    }
    expect(parse(["capture", "-a", "--help"])).toMatchObject({
      command: ["capture", "-a", "--help"],
      flags: new Set(),
    });
  });

  it("keeps option values out of timings, output controls and the end of globals", () => {
    expect(parse(["capture", "--argument", "--timings"])).toMatchObject({
      command: ["capture", "--argument", "--timings"],
      timings: false,
      timingIndices: [],
    });
    expect(parse(["capture", "--argument", "--", "--timings"])).toMatchObject({
      command: ["capture", "--argument", "--"],
      timings: true,
    });
    expect(
      parse(["capture", "--argument", "--format", "--format", "json"]),
    ).toMatchObject({
      command: ["capture", "--argument", "--format"],
      outputValues: [{ flag: "--format", index: 4 }],
    });
  });

  it("still reads REA's flags after boolean options, without a value flag table, and for other commands", () => {
    expect(parse(["capture", "--verbose", "--help"]).flags).toEqual(
      new Set(["--help"]),
    );
    expect(parse(["capture", "--argument=--x", "--help"]).flags).toEqual(
      new Set(["--help"]),
    );
    expect(parse(["other", "--argument", "--help"]).flags).toEqual(
      new Set(["--help"]),
    );
    expect(
      parseCliGlobalArguments(["capture", "--argument", "--help"]).flags,
    ).toEqual(new Set(["--help"]));
    expect(
      parse(["--json", "capture", "--argument", "--version"]),
    ).toMatchObject({
      command: ["capture", "--argument", "--version"],
      flags: new Set(["--json"]),
    });
  });
});

describe("one-shot command option values spelled like REA's own flags", () => {
  it("passes them to the command instead of answering with REA's version or help", async () => {
    const home = await createTestTempDirectory("rea-option-value-home-");
    for (const value of ["--version", "--help", "-h", "--schema", "--json"]) {
      const result = spawnSync(
        process.execPath,
        [
          resolve("scripts/rea.mjs"),
          "instrument-with-frida",
          "attach",
          "71",
          "--script",
          "send(1)",
          "--argument",
          value,
          "--json",
        ],
        {
          env: {
            PATH: process.env.PATH ?? "",
            HOME: home,
            REA_LOG_LEVEL: "silent",
          },
          encoding: "utf8",
          timeout: 60_000,
        },
      );
      expect(result.error, value).toBeUndefined();
      expect(result.status, value).toBe(1);
      expect(JSON.parse(result.stdout), value).toMatchObject({
        code: "invalid_request",
        details: {
          issues: [
            {
              path: ["argument"],
              message:
                "--argument is only valid in spawn mode; remove it when attaching to a process.",
            },
          ],
        },
      });
    }
  });
});
