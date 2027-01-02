import {
  access,
  mkdir,
  readFile,
  readdir,
  stat,
  writeFile,
} from "node:fs/promises";
import { dirname, join } from "node:path";
import { expect } from "vitest";

import { createTestTempDirectory } from "../../fixtures/temporaryDirectory.js";
import { cliTest, type TestCli } from "../../support/cli/cliFixture.js";
import { registrationEnvironment } from "../../support/cli/registrationEnvironment.js";

const isolatedRegistration = async (cli: TestCli) => {
  const home = await createTestTempDirectory("rea-mcp-add-validation-");
  const environment = await registrationEnvironment(home);
  return {
    home,
    settingsPath: join(home, ".config", "amp", "settings.json"),
    run: (options: readonly string[], cwd = home) =>
      cli.run({
        arguments: ["mcp", "add", ...options, "--json"],
        cwd,
        environment,
      }),
  };
};

const optionError = (path: string, subject: string) => ({
  exitCode: 1,
  json: {
    code: "VALIDATION_ERROR",
    message: expect.stringContaining(subject),
    fieldErrors: [{ code: "invalid_value", missing: false, path }],
  },
});

cliTest(
  "mcp add reports the missing value's field before admitting any settings writes",
  async ({ cli }) => {
    const { run, settingsPath } = await isolatedRegistration(cli);
    for (const [options, field, flag] of [
      [["--agent"], "agent", "--agent"],
      [["--command", "--agent", "amp"], "command", "--command"],
      [["extra", "-c="], "command", "-c"],
      [["extra", "--agent="], "agent", "--agent"],
    ] as const) {
      expect(await run(options), options.join(" ")).toMatchObject(
        optionError(field, flag),
      );
      await expect(access(settingsPath)).rejects.toMatchObject({
        code: "ENOENT",
      });
    }
  },
);

cliTest(
  "mcp add reports an unknown --agent as an argument error listing supported values",
  async ({ cli }) => {
    const { run, settingsPath } = await isolatedRegistration(cli);
    for (const options of [
      ["--agent", "nope", "--command", "node server.js"],
      ["--agent", "amp", "--agent", "nope", "--command", "node server.js"],
    ]) {
      const result = await run(options);
      expect(result.exitCode).toBe(1);
      expect(result.json).toMatchObject({
        code: "VALIDATION_ERROR",
        message: expect.stringContaining(
          "Unknown MCP client 'nope'. Supported --agent values: antigravity, cline, cline-cli, claude-code,",
        ),
        fieldErrors: [
          {
            code: "invalid_value",
            missing: false,
            path: "agent",
            message: expect.stringContaining("github-copilot-cli"),
          },
        ],
      });
      expect(result.json).not.toHaveProperty("error");
      expect(JSON.stringify(result.json)).not.toContain(
        "configuration_invalid",
      );
      expect(JSON.stringify(result.json)).not.toContain("rea doctor");
      await expect(access(settingsPath)).rejects.toMatchObject({
        code: "ENOENT",
      });
    }
  },
);

cliTest(
  "mcp add reports invalid options before deciding project scope",
  async ({ cli }) => {
    const { home, run, settingsPath } = await isolatedRegistration(cli);
    const project = join(home, "project");
    await mkdir(project);
    for (const [options, field, flag] of [
      [["--agent="], "agent", "--agent"],
      [["--agents", "cursor"], "arguments", "--agents"],
      [["--agent", "amp", "--command"], "command", "--command"],
      [["--agent", "--timings", "amp"], "agent", "--agent"],
    ] as const) {
      const result = await run(["--no-global", ...options], project);
      expect(result, options.join(" ")).toMatchObject(optionError(field, flag));
      expect(await readdir(project)).toEqual([]);
      await expect(access(settingsPath)).rejects.toMatchObject({
        code: "ENOENT",
      });
    }
  },
);

cliTest(
  "mcp add leaves existing settings untouched on refusal and stores the exact valid launcher",
  async ({ cli }) => {
    const { run, settingsPath } = await isolatedRegistration(cli);
    const directory = dirname(settingsPath);
    const original =
      '{"amp.mcpServers":{"rea":{"command":"old","env":{"KEEP":"1"}}},"theme":"dark"}\n';
    await mkdir(directory, { recursive: true });
    await writeFile(settingsPath, original);
    const before = await stat(settingsPath);

    for (const [options, field, subject] of [
      [["--agent=amp", "extra"], "arguments", "extra"],
      [["--bogus", "--agent", "amp"], "arguments", "--bogus"],
      [["--agent", "amp", "--command"], "command", "--command"],
      [["--agent", "--timings", "amp"], "agent", "--agent"],
    ] as const) {
      expect(await run(options), options.join(" ")).toMatchObject(
        optionError(field, subject),
      );
      expect(await readFile(settingsPath, "utf8")).toBe(original);
      expect((await stat(settingsPath)).mtimeMs).toBe(before.mtimeMs);
      expect(await readdir(directory)).toEqual(["settings.json"]);
    }

    expect(await run(["--agent=amp", "-c=node --version"])).toMatchObject({
      exitCode: 0,
      json: {
        command: "node",
        args: ["--version"],
        clients: [{ client: "amp", status: "configured" }],
      },
    });
    expect(JSON.parse(await readFile(settingsPath, "utf8"))).toEqual({
      "amp.mcpServers": {
        rea: { command: "node", args: ["--version"], env: { KEEP: "1" } },
      },
      theme: "dark",
    });
    expect(await readFile(`${settingsPath}.rea.backup`, "utf8")).toBe(original);
  },
);

cliTest(
  "mcp add never takes a launcher or client from beyond a global output option",
  async ({ cli }) => {
    const home = await createTestTempDirectory("rea-mcp-flag-gap-");
    const environment = await registrationEnvironment(home);
    const path = join(home, ".cursor", "mcp.json");
    const original = '{"mcpServers":{"rea":{"command":"keep"}}}';
    await mkdir(dirname(path));
    await writeFile(path, original);
    const run = (args: string[]) =>
      cli.run({ arguments: ["mcp", "add", ...args], cwd: home, environment });

    for (const [args, field, flag] of [
      [["--agent", "--json", "cursor"], "agent", "--agent"],
      [
        ["--agent=cursor", "--command", "--format=json", "node --mcp"],
        "command",
        "--command",
      ],
      [
        ["--agent", "cursor", "-c", "--timings", "node", "--json"],
        "command",
        "-c",
      ],
    ] as const) {
      expect(await run([...args]), args.join(" ")).toMatchObject(
        optionError(field, flag),
      );
      expect(await readFile(path, "utf8")).toBe(original);
      expect(await readdir(dirname(path))).toEqual(["mcp.json"]);
    }
    expect(
      await run(["--agent", "cursor", "--format", "json", "-c", "node --mcp"]),
    ).toMatchObject({
      exitCode: 0,
      json: {
        command: "node",
        args: ["--mcp"],
        clients: [{ client: "cursor", status: "configured" }],
      },
    });
    expect(await readFile(path + ".rea.backup", "utf8")).toBe(original);
  },
);

cliTest(
  "packaged --no-global refuses a global-only member before writing any selected client",
  async ({ cli }) => {
    const { home, run } = await isolatedRegistration(cli);
    const project = join(home, "project");
    await mkdir(project);

    expect(
      await run(
        ["--agent", "cursor", "--agent", "goose", "--no-global"],
        project,
      ),
    ).toMatchObject({
      exitCode: 1,
      json: {
        code: "VALIDATION_ERROR",
        message: expect.stringContaining("project-scoped"),
      },
    });
    const goose =
      process.platform === "win32"
        ? join(home, "appdata", "Block", "goose", "config", "config.yaml")
        : join(home, ".config", "goose", "config.yaml");
    for (const path of [
      join(home, ".cursor", "mcp.json"),
      join(project, ".cursor", "mcp.json"),
      goose,
    ])
      await expect(access(path)).rejects.toMatchObject({ code: "ENOENT" });
  },
);
