import { mkdir, unlink, writeFile } from "node:fs/promises";
import { join } from "node:path";

import { expect, it } from "vitest";

import {
  assertNoAncestorOpenCodeProjectConfig,
  openCodeVerificationEnvironment,
} from "../../../scripts/verify/clients/opencode-environment.mjs";
import { SELECTED_REGISTRATION_SETTINGS } from "../../../src/application/SetupRegistrationEnvironment.js";
import { AGENT_RESULT_BUDGET_ENVIRONMENT } from "../../../src/domain/agentResultBudget.js";
import { createTestTempDirectory } from "../../fixtures/temporaryDirectory.js";

it.each(["v1", "v2"])(
  "isolates %s without changing its inherited environment",
  async (dialect) => {
    const lab = await createTestTempDirectory("rea-opencode-environment-");
    const account = join(lab, "account");
    const profile = join(lab, "selected");
    const poisoned = [
      "OPENCODE_CONFIG",
      "OPENCODE_CONFIG_CONTENT",
      "OPENCODE_CONFIG_DIR",
      AGENT_RESULT_BUDGET_ENVIRONMENT,
      ...SELECTED_REGISTRATION_SETTINGS,
    ];
    const inherited = Object.fromEntries(
      poisoned.flatMap((key) => [
        [key, "poison"],
        [
          key.toLowerCase().replace(/^./u, (letter) => letter.toUpperCase()),
          "poison",
        ],
      ]),
    );
    inherited.PATH = "fixture-path";
    inherited.HOME = "caller-home";
    inherited.KEEP_ME = "preserved";
    const before = { ...inherited };
    const environment = openCodeVerificationEnvironment({
      inherited,
      account,
      profile,
      lab,
      dialect,
      runId: "fixture-run",
    });
    expect(inherited).toEqual(before);
    expect(Object.values(environment)).not.toContain("poison");
    expect(environment).toMatchObject({
      HOME: account,
      USERPROFILE: account,
      PATH: "fixture-path",
      KEEP_ME: "preserved",
      OPENCODE_CONFIG_DIR: profile,
      REA_MCP_TOOL_CATALOG_PROFILE: "full",
      XDG_CONFIG_HOME: join(lab, "config"),
      XDG_CACHE_HOME: join(lab, "cache"),
      XDG_DATA_HOME: join(lab, "data"),
      XDG_STATE_HOME: join(lab, "state"),
      APPDATA: join(lab, "appdata", "roaming"),
      LOCALAPPDATA: join(lab, "appdata", "local"),
      REA_PROCESS_RUN_ID: "fixture-run",
    });
    expect(environment.OPENCODE_PURE).toBe(
      dialect === "v1" ? "true" : undefined,
    );
  },
);

it.each([
  "opencode.json",
  "opencode.jsonc",
  ".opencode/opencode.json",
  ".opencode/opencode.jsonc",
])("refuses the ancestor layer %s without changing it", async (name) => {
  const root = await createTestTempDirectory("rea-opencode-ancestor-");
  const workspace = join(root, "workspace");
  await mkdir(workspace);
  await expect(
    assertNoAncestorOpenCodeProjectConfig(workspace, "v2"),
  ).resolves.toBeUndefined();
  await mkdir(join(root, ".opencode"), { recursive: true });
  const path = join(root, name);
  await writeFile(path, "{}");
  await expect(
    assertNoAncestorOpenCodeProjectConfig(workspace, "v2"),
  ).rejects.toThrow(path);
  await expect(
    assertNoAncestorOpenCodeProjectConfig(workspace, "v1"),
  ).resolves.toBeUndefined();
  await unlink(path);
  await expect(
    assertNoAncestorOpenCodeProjectConfig(workspace, "v2"),
  ).resolves.toBeUndefined();
});

it("preserves filesystem failures instead of treating them as missing layers", async () => {
  const root = await createTestTempDirectory("rea-opencode-ancestor-error-");
  const file = join(root, "file");
  await writeFile(file, "not a directory");
  await expect(
    assertNoAncestorOpenCodeProjectConfig(join(file, "workspace"), "v2"),
  ).rejects.toHaveProperty("code", "ENOTDIR");
});
