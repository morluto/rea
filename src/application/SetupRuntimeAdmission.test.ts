import { MAX_NODE_TIMER_DELAY_MS } from "../domain/analysisResourceLimits.js";
import { DEFAULT_SETUP_RUNTIME_DISCOVERY_TIMEOUT_MS } from "./SetupTypes.js";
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
      { signal },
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
        (await admitSetupRuntime("/fixture/bun", "bun", {}, {}, runner(stdout)))
          .ok,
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
          {},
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
          {},
          runner('{"node":"24.22.1","bun":"1.4.4"}'),
        )
      ).ok,
    ).toBe(false);
  });

  it.each([9_000, MAX_NODE_TIMER_DELAY_MS])(
    "uses the caller's deadline %s",
    async (timeoutMs) => {
      const run = runner('{"node":"24.22.1"}');
      expect(
        (
          await admitSetupRuntime(
            "/fixture/node",
            "node",
            {},
            { timeoutMs },
            run,
          )
        ).ok,
      ).toBe(true);
      expect(run.mock.calls[0]?.[2]?.timeout).toBe(timeoutMs);
    },
  );

  it.each([0, -1, 1.5, NaN, MAX_NODE_TIMER_DELAY_MS + 1])(
    "refuses invalid deadline %s before launch",
    async (timeoutMs) => {
      const run = runner('{"node":"24.22.1"}');
      const result = await admitSetupRuntime(
        "/fixture/node",
        "node",
        {},
        { timeoutMs },
        run,
      );
      expect(result).toMatchObject({
        ok: false,
        error: { kind: "invalid_timeout" },
      });
      expect(run).not.toHaveBeenCalled();
    },
  );

  it.each([undefined, 9_000, MAX_NODE_TIMER_DELAY_MS])(
    "reports the effective timeout and recovery for %s",
    async (timeoutMs) => {
      const run = vi.fn<typeof execFileOutput>(async () => {
        throw Object.assign(new Error("deadline"), { code: "ETIMEDOUT" });
      });
      const result = await admitSetupRuntime(
        "/fixture/bun",
        "bun",
        {},
        { timeoutMs },
        run,
      );
      const effective = timeoutMs ?? DEFAULT_SETUP_RUNTIME_DISCOVERY_TIMEOUT_MS;
      expect(result).toMatchObject({
        ok: false,
        error: { kind: "timeout", timeoutMs: effective },
      });
      if (result.ok) throw new Error("Expected runtime timeout");
      expect(result.error.remediation).toContain(String(effective));
      if (effective === MAX_NODE_TIMER_DELAY_MS)
        expect(result.error.remediation).not.toContain("larger");
      else
        expect(result.error.remediation).toContain(
          "--runtime-discovery-timeout-ms",
        );
    },
  );

  it.each([
    ["ENOENT", "unavailable"],
    ["EACCES", "probe_failed"],
  ])("keeps %s separate from a timeout", async (code, kind) => {
    const run = vi.fn<typeof execFileOutput>(async () => {
      throw Object.assign(new Error("launch failed"), { code });
    });
    const result = await admitSetupRuntime("/fixture/bun", "bun", {}, {}, run);
    expect(result).toMatchObject({ ok: false, error: { kind } });
    if (result.ok) throw new Error("Expected launch failure");
    expect(result.error.remediation).not.toContain("timed out");
  });

  it("stops a real child when its startup exceeds the selected deadline", async () => {
    const preload = "setInterval(() => {}, 1000); await new Promise(() => {});";
    const result = await admitSetupRuntime(
      process.execPath,
      "node",
      {
        ...process.env,
        NODE_OPTIONS: `--import=data:text/javascript,${encodeURIComponent(preload)}`,
      },
      { timeoutMs: 500 },
    );
    expect(result).toMatchObject({
      ok: false,
      error: { kind: "timeout", timeoutMs: 500 },
    });
  });

  it("preserves cancellation before launch and during the probe", async () => {
    const early = new AbortController();
    early.abort("cancelled before launch");
    const run = runner('{"node":"24.22.1"}');
    await expect(
      admitSetupRuntime(
        "/fixture/node",
        "node",
        {},
        { signal: early.signal },
        run,
      ),
    ).rejects.toMatchObject({ _tag: "AnalysisCancelledError" });
    expect(run).not.toHaveBeenCalled();
    const late = new AbortController();
    const cancelled = vi.fn<typeof execFileOutput>(async () => {
      late.abort("cancelled while probing");
      throw new Error("abort");
    });
    await expect(
      admitSetupRuntime(
        "/fixture/node",
        "node",
        {},
        { signal: late.signal },
        cancelled,
      ),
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
