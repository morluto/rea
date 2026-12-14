import { readdir } from "node:fs/promises";
import { beforeEach, expect, it, vi } from "vitest";
import { createCliShell } from "../../../src/cli/cliShell.js";
import { CLI_COMMAND_REGISTRATIONS } from "../../../src/cli/cliCommandRegistrations.js";
import { DEFAULT_SETUP_PYTHON_DISCOVERY_TIMEOUT_MS } from "../../../src/application/SetupTypes.js";
import { MAX_NODE_TIMER_DELAY_MS } from "../../../src/domain/analysisResourceLimits.js";
import { serveInProcessCli } from "../../support/cli/serveInProcessCli.js";
import { createTestTempDirectory } from "../../fixtures/temporaryDirectory.js";

const calls = vi.hoisted(() => ({ discover: vi.fn(), host: vi.fn() }));
vi.mock(
  "../../../src/application/SetupPythonEnvironment.js",
  async (original) => ({
    ...(await original<
      typeof import("../../../src/application/SetupPythonEnvironment.js")
    >()),
    resolveUvPythonPath: calls.discover,
  }),
);
vi.mock("../../../src/application/SetupHost.js", async (original) => ({
  ...(await original<typeof import("../../../src/application/SetupHost.js")>()),
  systemSetupHost: calls.host,
}));
beforeEach(() => {
  calls.discover.mockReset();
  calls.host.mockReset();
});
const setup = async (home: string, extra: readonly string[]) => {
  const registration = CLI_COMMAND_REGISTRATIONS.setup;
  const cli = createCliShell({
    selectedEnvironment: { HOME: home, USERPROFILE: home },
    registrations: [{ registration, module: await registration.load() }],
  });
  return await serveInProcessCli(cli, [
    "setup",
    "--yes",
    "--client",
    "cursor",
    "--no-skill",
    "--python-runner",
    "uv",
    ...extra,
    "--json",
  ]);
};
it.each([undefined, 9_000, MAX_NODE_TIMER_DELAY_MS])(
  "reports the effective discovery deadline %s before setup writes",
  async (selected) => {
    const home = await createTestTempDirectory("rea-setup-discovery-");
    const before = await readdir(home);
    calls.discover.mockImplementation((_env, _platform, timeoutMs) => ({
      ok: false,
      error: { kind: "timeout", timeoutMs },
    }));
    const result = await setup(
      home,
      selected === undefined
        ? []
        : ["--python-discovery-timeout-ms", String(selected)],
    );
    const effective = selected ?? DEFAULT_SETUP_PYTHON_DISCOVERY_TIMEOUT_MS;
    expect(calls.discover).toHaveBeenCalledWith(
      expect.anything(),
      expect.anything(),
      effective,
    );
    expect(calls.host).not.toHaveBeenCalled();
    expect(await readdir(home)).toEqual(before);
    expect(result.exitCode).toBe(1);
    const error = JSON.parse(result.stdout);
    expect(error.code).toBe("configuration_invalid");
    expect(error.message).toContain(String(effective));
    expect(error.remediation.action).toContain(
      effective === MAX_NODE_TIMER_DELAY_MS
        ? "REA_PWNTOOLS_PYTHON"
        : "--python-discovery-timeout-ms",
    );
    if (effective === MAX_NODE_TIMER_DELAY_MS)
      expect(error.remediation.action).not.toContain("larger");
  },
);
it.each(["0", "-1", "1.5", String(MAX_NODE_TIMER_DELAY_MS + 1)])(
  "rejects invalid discovery deadline %s before discovery",
  async (selected) => {
    const home = await createTestTempDirectory("rea-setup-discovery-invalid-");
    const before = await readdir(home);
    const result = await setup(home, [
      "--python-discovery-timeout-ms",
      selected,
    ]);
    expect(result.exitCode).not.toBe(0);
    expect(calls.discover).not.toHaveBeenCalled();
    expect(calls.host).not.toHaveBeenCalled();
    expect(await readdir(home)).toEqual(before);
  },
);
it("distinguishes an unavailable interpreter from a timeout", async () => {
  const home = await createTestTempDirectory("rea-setup-discovery-missing-");
  calls.discover.mockReturnValue({ ok: false, error: { kind: "unavailable" } });
  const result = await setup(home, []);
  expect(result.exitCode).toBe(1);
  expect(JSON.parse(result.stdout).message).toContain("unavailable");
  expect(JSON.parse(result.stdout).message).not.toContain("timed out");
  expect(calls.host).not.toHaveBeenCalled();
});
