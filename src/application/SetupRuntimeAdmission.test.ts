import { mkdir, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { createTestTempDirectory } from "../../tests/fixtures/temporaryDirectory.js";
import { inspectClientRegistrationCommand } from "./ClientRegistrationIdentity.js";
import { readClientRegistrationStatuses } from "./ClientRegistrationStatus.js";
import { describe, expect, it, vi } from "vitest";
import { admitSetupRuntime } from "./SetupRuntimeAdmission.js";
import { execFileOutput } from "../process/ExecFileOutput.js";

const output = (stdout: string) => ({
  stdout,
  stderr: "",
  stdoutBytes: Buffer.byteLength(stdout),
  stderrBytes: 0,
});
const runner = (stdout: string) =>
  vi.fn<typeof execFileOutput>(async () => output(stdout));

describe("selected runtime admission", () => {
  it("uses the selected executable and a supervised, bounded version probe", async () => {
    const run = runner(JSON.stringify({ node: "26.3.0", bun: "1.4.4" }));
    const signal = new AbortController().signal;
    const result = await admitSetupRuntime(
      "/fixture/bun",
      "bun",
      { PATH: "/fixture" },
      signal,
      run,
    );
    expect(result).toEqual({
      ok: true,
      value: { executable: "/fixture/bun", runtime: "bun" },
    });
    expect(run).toHaveBeenCalledWith(
      "/fixture/bun",
      ["-e", expect.any(String)],
      {
        env: { PATH: "/fixture" },
        timeout: 5_000,
        maxBuffer: 4_096,
        stopSignal: "SIGTERM",
        signal,
      },
    );
  });

  it.each([
    '{"node":"24.18.0","bun":"99.0.0"}',
    '{"node":"26.0.0-rc.1","bun":"1.4.4"}',
    '{"node":"24.22.1"}',
    '{"node":24,"bun":"1.4.4"}',
    '{"node":"24.22.1","bun":null}',
    "not JSON",
  ])(
    "refuses unsupported, wrong-kind and malformed Bun reports: %s",
    async (stdout) => {
      expect(
        (
          await admitSetupRuntime(
            "/fixture/bun",
            "bun",
            {},
            undefined,
            runner(stdout),
          )
        ).ok,
      ).toBe(false);
    },
  );

  it("admits a supported Node runtime but refuses Bun masquerading as Node", async () => {
    expect(
      (
        await admitSetupRuntime(
          "/fixture/node",
          "node",
          {},
          undefined,
          runner('{"node":"24.22.1"}'),
        )
      ).ok,
    ).toBe(true);
    expect(
      (
        await admitSetupRuntime(
          "/fixture/node",
          "node",
          {},
          undefined,
          runner('{"node":"24.22.1","bun":"1.4.4"}'),
        )
      ).ok,
    ).toBe(false);
  });

  it("reports a failed or timed-out probe without admitting the executable", async () => {
    const run = vi.fn<typeof execFileOutput>(async () => {
      throw Object.assign(new Error("timeout"), { code: "ETIMEDOUT" });
    });
    expect(
      (await admitSetupRuntime("/fixture/bun", "bun", {}, undefined, run)).ok,
    ).toBe(false);
  });

  it("preserves cancellation before launch and during the probe", async () => {
    const early = new AbortController();
    early.abort("cancelled before launch");
    const run = runner('{"node":"24.22.1"}');
    await expect(
      admitSetupRuntime("/fixture/node", "node", {}, early.signal, run),
    ).rejects.toMatchObject({ _tag: "AnalysisCancelledError" });
    expect(run).not.toHaveBeenCalled();
    const late = new AbortController();
    const cancelled = vi.fn<typeof execFileOutput>(async () => {
      late.abort("cancelled while probing");
      throw new Error("abort");
    });
    await expect(
      admitSetupRuntime("/fixture/node", "node", {}, late.signal, cancelled),
    ).rejects.toMatchObject({ _tag: "AnalysisCancelledError" });
  });

  it("probes a real Node child and captures its observed version", async () => {
    const result = await admitSetupRuntime(
      process.execPath,
      "node",
      process.env,
    );
    expect(result).toEqual({
      ok: true,
      value: { executable: process.execPath, runtime: "node" },
    });
  });
});

it.each(["node", "bun"] as const)(
  "aligns only the admitted %s interpreter for this installation",
  async (runtime) => {
    const root = await createTestTempDirectory("rea-selected-runtime-");
    const interpreter = join(root, runtime);
    const otherInterpreter = join(root, "other-" + runtime);
    const script = join(root, "rea.mjs");
    const otherScript = join(root, "other.mjs");
    await Promise.all(
      [interpreter, otherInterpreter, script, otherScript].map((path) =>
        writeFile(path, ""),
      ),
    );
    const expectedRuntime = { executable: interpreter, runtime };
    const command = [interpreter, script, "mcp"];
    expect(
      inspectClientRegistrationCommand(command, script, { expectedRuntime }),
    ).toMatchObject({ identity: "owned", installation: "current" });
    expect(
      inspectClientRegistrationCommand(command, script).installation,
    ).not.toBe("current");
    expect(
      inspectClientRegistrationCommand(
        [otherInterpreter, script, "mcp"],
        script,
        { expectedRuntime },
      ).installation,
    ).not.toBe("current");
    expect(
      inspectClientRegistrationCommand(
        [interpreter, otherScript, "mcp"],
        script,
        { expectedRuntime },
      ).installation,
    ).not.toBe("current");

    const configDirectory = join(root, ".cursor");
    await mkdir(configDirectory);
    await writeFile(
      join(configDirectory, "mcp.json"),
      JSON.stringify({
        mcpServers: { rea: { command: interpreter, args: [script, "mcp"] } },
      }),
    );
    const selected = await readClientRegistrationStatuses(root, script, {
      platform: process.platform,
      environment: {},
      selectedClientIds: ["cursor"],
      scope: "user",
      expectedRuntime,
    });
    expect(selected.find(({ client }) => client === "cursor")).toMatchObject({
      state: "aligned",
    });
    const ordinary = await readClientRegistrationStatuses(root, script, {
      platform: process.platform,
      environment: {},
      selectedClientIds: ["cursor"],
      scope: "user",
    });
    expect(ordinary.find(({ client }) => client === "cursor")?.state).not.toBe(
      "aligned",
    );
  },
);
