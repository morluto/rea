import { mkdir, realpath, symlink, writeFile } from "node:fs/promises";
import { join } from "node:path";

import { expect, it } from "vitest";

import { createTestTempDirectory } from "../../tests/fixtures/temporaryDirectory.js";
import {
  registrationRuntimePath,
  transientClientLauncherPaths,
} from "./ClientRegistrationIdentity.js";

it("saves the fnm installation behind a Windows session junction", async () => {
  const root = await createTestTempDirectory("rea-fnm-session-");
  const installation = join(root, "node-versions", "installation");
  const session = join(root, "fnm_multishells", "123_456");
  await mkdir(installation, { recursive: true });
  await mkdir(join(root, "fnm_multishells"));
  await writeFile(join(installation, "node.exe"), "");
  await symlink(installation, session, "junction");

  const saved = await realpath(join(installation, "node.exe"));
  const sessionRuntime = join(session, "node.exe");
  expect(registrationRuntimePath(sessionRuntime, "node", {}, "win32")).toBe(
    saved,
  );
  expect(
    transientClientLauncherPaths([sessionRuntime, saved, "mcp"], {}, "win32"),
  ).toEqual([sessionRuntime]);
  expect(
    transientClientLauncherPaths([saved, saved, "mcp"], {}, "win32"),
  ).toEqual([]);
});
