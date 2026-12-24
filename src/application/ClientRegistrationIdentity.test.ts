import {
  access,
  mkdir,
  realpath,
  symlink,
  unlink,
  writeFile,
} from "node:fs/promises";
import { join } from "node:path";

import { expect, it } from "vitest";

import { createTestTempDirectory } from "../../tests/fixtures/temporaryDirectory.js";
import {
  currentClientRegistrationCommand,
  registrationRuntimePath,
  transientClientLauncherPaths,
} from "./ClientRegistrationIdentity.js";

it("saves the fnm installation behind a Windows session junction", async () => {
  const root = await createTestTempDirectory("rea-fnm-session-");
  const installation = join(root, "node-versions", "installation");
  const session = join(root, "fnm_multishells", "123_456");
  await mkdir(join(installation, "scripts"), { recursive: true });
  await mkdir(join(root, "fnm_multishells"));
  await writeFile(join(installation, "node.exe"), "");
  await writeFile(join(installation, "scripts", "rea.mjs"), "");
  await symlink(installation, session, "junction");

  const runtime = await realpath(join(installation, "node.exe"));
  const script = await realpath(join(installation, "scripts", "rea.mjs"));
  const sessionRuntime = join(session, "node.exe");
  const sessionScript = join(session, "scripts", "rea.mjs");
  expect(registrationRuntimePath(sessionRuntime, "node", {}, "win32")).toBe(
    runtime,
  );
  expect(
    currentClientRegistrationCommand({
      entrypointPath: sessionScript,
      environment: {},
      platform: "win32",
    }).slice(1),
  ).toEqual([script, "mcp"]);
  expect(
    transientClientLauncherPaths(
      [sessionRuntime, sessionScript, "mcp"],
      {},
      "win32",
    ),
  ).toEqual([sessionRuntime, sessionScript]);
  expect(
    transientClientLauncherPaths([runtime, script, "mcp"], {}, "win32"),
  ).toEqual([]);

  await unlink(session);
  await Promise.all([access(runtime), access(script)]);
});
