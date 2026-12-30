import { spawnSync } from "node:child_process";
import { mkdir, readFile, symlink, writeFile } from "node:fs/promises";
import { join, relative } from "node:path";
import { expect, it, onTestFinished } from "vitest";
import { AdbProvider } from "../../../src/adb/AdbProvider.js";
import { createServer } from "../../../src/server/createServer.js";
import { createTestBinarySession } from "../../fixtures/binarySession.js";
import { parseMcpToolError } from "../../fixtures/mcpToolError.js";
import { writeShellStub } from "../../fixtures/shellStub.js";
import { createTestTempDirectory } from "../../fixtures/temporaryDirectory.js";
import { linkFixtureClient } from "../../support/mcp/mcpFixture.js";

const connect = async (root: string) => {
  const calls = join(root, "calls");
  const adb = await writeShellStub(
    join(root, "adb"),
    `printf '%s\\n' "$*" >> '${calls}'\nif [ "$1" = version ]; then printf 'Android Debug Bridge version 1.0.41\\nVersion 34.0.5-fixture\\n'; exit 0; fi\nexit 97\n`,
  );
  const server = createServer(
    {
      kind: "session",
      session: createTestBinarySession(() => {
        throw new Error("unexpected provider");
      }),
    },
    {
      adbDeviceAnalysis: new AdbProvider({
        environment: { REA_ADB_PATH: adb },
      }),
    },
  );
  onTestFinished(() => server.close());
  const client = await linkFixtureClient(server, {
    name: "adb-local-path",
    version: "1",
  });
  onTestFinished(() => client.close());
  return {
    client,
    runCli: (command: readonly string[]) =>
      spawnSync(process.execPath, ["scripts/rea.mjs", ...command, "--json"], {
        encoding: "utf8",
        env: { ...process.env, REA_ADB_PATH: adb },
        timeout: 20_000,
      }),
    adbCommands: async () =>
      new Set((await readFile(calls, "utf8")).trim().split("\n")),
  };
};

const device_path = "/sdcard/file";
const inputs = ["missing", "directory", "loop"] as const;
const outputs = ["file", "file/child"] as const;
const hostCodes = {
  missing: "ENOENT",
  directory: undefined,
  loop: "ELOOP",
  file: "EEXIST",
  "file/child": "ENOTDIR",
};

it.skipIf(process.platform === "win32").each([
  {
    name: "push_adb_file",
    field: "local_path",
    paths: inputs,
    device: { device_path },
    command: (path: string) => ["push-adb-file", "device", path, device_path],
  },
  {
    name: "install_adb_package",
    field: "apk_path",
    paths: inputs,
    device: {},
    command: (path: string) => ["install-adb-package", "device", path],
  },
  {
    name: "pull_adb_file",
    field: "output_directory",
    paths: outputs,
    device: { device_path },
    command: (path: string) => [
      "pull-adb-file",
      "device",
      device_path,
      "--output-directory",
      path,
    ],
  },
  {
    name: "capture_adb_screen",
    field: "output_directory",
    paths: outputs,
    device: {},
    command: (path: string) => [
      "capture-adb-screen",
      "device",
      "--output-directory",
      path,
    ],
  },
  {
    name: "collect_adb_bugreport",
    field: "output_directory",
    paths: outputs,
    device: {},
    command: (path: string) => [
      "collect-adb-bugreport",
      "device",
      "--output-directory",
      path,
    ],
  },
])(
  "$name refuses an unusable local path before device commands",
  async ({ name, field, paths, device, command }) => {
    const root = await createTestTempDirectory("rea-adb-local-path-");
    await mkdir(join(root, "directory"));
    await symlink("loop", join(root, "loop"));
    await writeFile(join(root, "file"), "untouched");
    const { client, runCli, adbCommands } = await connect(root);
    const selected = paths.map((path, index) => {
      const absolute = join(root, path);
      const spelled =
        index === 0 ? relative(process.cwd(), absolute) : absolute;
      const code = hostCodes[path];
      return {
        spelled,
        refusal: (parameter: string) => ({
          code: "invalid_request",
          details: {
            issues: [
              {
                path: [parameter],
                reason: "invalid_value",
                observed: {
                  path: spelled,
                  ...(code === undefined ? {} : { code }),
                },
                message: expect.any(String),
              },
            ],
          },
        }),
      };
    });
    for (const { spelled, refusal } of selected)
      expect(
        parseMcpToolError(
          await client.callTool({
            name,
            arguments: { serial: "device", [field]: spelled, ...device },
          }),
        ).error,
      ).toMatchObject(refusal(field));

    const { spelled, refusal } = selected[0]!;
    const cli = runCli(command(spelled));
    expect(cli.status).toBe(1);
    expect(cli.stderr).toBe("");
    expect(JSON.parse(cli.stdout)).toMatchObject(
      refusal(field.replaceAll("_", "-")),
    );

    expect(await readFile(join(root, "file"), "utf8")).toBe("untouched");
    expect(await adbCommands()).toEqual(new Set(["version"]));
  },
);
