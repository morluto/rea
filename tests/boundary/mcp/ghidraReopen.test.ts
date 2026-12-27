import { ok as javaProbeOk, ok } from "../../../src/domain/result.js";
import type { GhidraJavaObservation } from "../../../src/ghidra/GhidraJavaProbe.js";
import type { ChildProcess } from "node:child_process";
import { createHash, randomUUID } from "node:crypto";
import { access, mkdir, readFile, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { GhidraFixtureLauncher } from "../providers/ghidra/ghidraClient.fixture.js";

import { describe, expect, it } from "vitest";

import { closedAfterTest } from "../../support/closedAfterTest.js";

import { AnalysisProviderRegistry } from "../../../src/application/binary/AnalysisProviderRegistry.js";
import { composeBinarySession } from "../../../src/application/binary/BinarySessionComposition.js";
import { LazyAnalysisProvider } from "../../../src/application/binary/LazyAnalysisProvider.js";
import { parseConfig } from "../../../src/config/parseConfig.js";
import { elf } from "../../../src/domain/binaryTarget.fixture.js";
import {
  ghidraCheckpointSelectionSchema,
  type GhidraCheckpointSelection,
} from "../../../src/ghidra/GhidraCheckpoint.js";
import { GhidraClient } from "../../../src/ghidra/GhidraClient.js";
import type { GhidraInstallationHost } from "../../../src/ghidra/GhidraInstallation.js";
import type {
  GhidraLaunchSession,
  GhidraLauncher,
} from "../../../src/ghidra/GhidraLauncher.js";
import { GhidraProvider } from "../../../src/ghidra/GhidraProvider.js";
import { silentLogger } from "../../../src/logger.js";
import { createServer } from "../../../src/server/createServer.js";
import { awaitAcknowledgement } from "../../fixtures/lifecycleAcknowledgement.js";
import { parseMcpToolError } from "../../fixtures/mcpToolError.js";
import { createTestTempDirectory } from "../../fixtures/temporaryDirectory.js";
import { waitForExit } from "../../support/process/processFixture.js";
import { observeOutcome } from "../../support/lifecycleHarness.js";
import { linkFixtureClient } from "../../support/mcp/mcpFixture.js";
import { readInventory } from "./sessionMcpHarness.js";

type FixtureLaunch = {
  child: ChildProcess;
  runtimeRoot: string;
  endpointPath: string;
};

class FixtureLauncher extends GhidraFixtureLauncher {
  readonly launches: FixtureLaunch[] = [];
  cleanupAllowed = true;
  cleanupAttempts = 0;

  override async launch(
    session: GhidraLaunchSession,
    options?: Parameters<GhidraLauncher["launch"]>[1],
  ) {
    const launched = await super.launch(session, options);
    if (!launched.ok) return launched;
    const child = launched.value.process;
    this.launches.push({
      child,
      runtimeRoot: session.runtimeRoot,
      endpointPath: session.endpointPath,
    });
    return ok({
      ...launched.value,
      cleanup: async () => {
        this.cleanupAttempts += 1;
        if (!this.cleanupAllowed)
          return {
            cleaned: false as const,
            reason: "fixture cleanup is not yet confirmed",
          };
        const signaled = child.exitCode === null && child.signalCode === null;
        if (signaled) child.kill("SIGTERM");
        return (await waitForExit(child, 2_000))
          ? { cleaned: true as const, signaled }
          : { cleaned: false as const, reason: "fixture child did not exit" };
      },
    });
  }
}

const installationHost: GhidraInstallationHost = {
  platform: "linux",
  architecture: "x64",
  readText: () => "application.version=12.2\napplication.java.min=25\n",
  executable: () => true,
  probeJava: () =>
    javaProbeOk<GhidraJavaObservation>({
      osArch: "amd64",
      osName: "Linux",
      version: "25.0.1",
      major: 25,
      home: "/fixture/jdk-25",
      bits: 64,
      runtime: "jdk",
    }),
};

const publishCheckpoint = async (selection: GhidraCheckpointSelection) => {
  const { directory, target_sha256, base_profile_digest } = selection;
  const file = `program-${randomUUID()}.gzf`;
  const program = "another session's program";
  await mkdir(directory, { mode: 0o700 });
  await writeFile(join(directory, file), program);
  await writeFile(
    join(directory, "current.json"),
    JSON.stringify({
      version: 2,
      target_sha256,
      base_profile_digest,
      source: {
        file,
        sha256: createHash("sha256").update(program).digest("hex"),
        kind: "retained",
      },
    }),
  );
};

const connectGhidra = async (checkpointDirectory?: string) => {
  const directory = await createTestTempDirectory("rea-ghidra-reopen-");
  const target = join(directory, "target.elf");
  const source = elf(2, 1, 62);
  await writeFile(target, source);
  const config = parseConfig({
    GHIDRA_INSTALL_DIR: "/fixture/ghidra_12.2_PUBLIC",
    ...(checkpointDirectory === undefined
      ? {}
      : { REA_GHIDRA_CHECKPOINT_DIR: checkpointDirectory }),
  });
  if (!config.ok) throw config.error;
  const launcher = new FixtureLauncher();
  const clients: GhidraClient[] = [];
  const provider = new GhidraProvider(
    config.value,
    silentLogger,
    {},
    installationHost,
    (options) => {
      const client = new GhidraClient({
        ...options,
        launcher,
        platform: process.platform,
        startupTimeoutMs: 5_000,
      });
      clients.push(client);
      return client;
    },
  );
  const lazy = new LazyAnalysisProvider({
    identity: provider.identity(),
    capabilities: provider.capabilities(),
    load: () => Promise.resolve(provider),
  });
  const session = composeBinarySession(
    new AnalysisProviderRegistry([
      {
        identity: () => provider.identity(),
        capabilities: () => provider.capabilities(),
        inspectAvailability: () => provider.inspectAvailability(),
        inspectTargetSupport: (value) => provider.inspectTargetSupport(value),
        resolveAnalysisProfile: (value, options) =>
          provider.resolveAnalysisProfile(value, options),
        createClient: (value, profile, context) =>
          lazy.createClient(value, profile, context),
      },
    ]),
  );
  const server = createServer(
    { kind: "session", session },
    { logger: silentLogger },
  );
  const mcp = await linkFixtureClient(server, {
    name: "ghidra-reopen",
    version: "1.0.0",
  });
  const close = async () => {
    launcher.cleanupAllowed = true;
    await Promise.allSettled([mcp.close(), server.close()]);
    const closed = await session.close();
    try {
      for (const client of clients)
        expect((await client.close()).ok).toBe(true);
      expect(closed.ok).toBe(true);
    } finally {
      for (const { child } of launcher.launches) {
        if (child.exitCode === null && child.signalCode === null)
          child.kill("SIGTERM");
        expect(await waitForExit(child, 2_000)).toBe(true);
      }
    }
    for (const launched of launcher.launches) await expectReleased(launched);
    expect(Buffer.compare(await readFile(target), source)).toBe(0);
  };
  return {
    clients,
    launcher,
    close,
    checkpoint: () =>
      ghidraCheckpointSelectionSchema.parse(
        session.analysisProfile()?.parameters.owned_checkpoint,
      ),
    activity: async () => (await readInventory(mcp)).result.analysis_activity,
    open: () =>
      mcp.callTool({ name: "open_binary", arguments: { path: target } }),
    query: (addressSuffix: number, signal?: AbortSignal) =>
      mcp.callTool(
        {
          name: "list_strings",
          arguments: { address: `0x200${addressSuffix}` },
        },
        signal === undefined ? undefined : { signal },
      ),
  };
};

const UNCOMMITTED_SEEDS = {
  analysis_seeds: {
    format: "rea-ghidra-seeds-v1",
    sha256: "b".repeat(64),
    entries: 1,
    function_created: 1,
    function_existing: 0,
    function_failed: 0,
    code_decoded: 0,
    code_failed: 0,
    label_applied: 0,
    label_failed: 0,
    unmapped: 0,
  },
};

const firstLaunch = (launcher: FixtureLauncher): FixtureLaunch => {
  const first = launcher.launches[0];
  if (first === undefined) throw new Error("Expected a running Ghidra fixture");
  return first;
};

const expectReleased = async ({
  child,
  runtimeRoot,
  endpointPath,
}: FixtureLaunch) => {
  expect(await waitForExit(child, 2_000)).toBe(true);
  await expect(access(runtimeRoot)).rejects.toMatchObject({ code: "ENOENT" });
  await expect(access(endpointPath)).rejects.toMatchObject({ code: "ENOENT" });
};

const disconnect = async (
  child: ChildProcess,
  client: GhidraClient | undefined,
) => {
  if (client === undefined)
    throw new Error("Expected a connected Ghidra client");
  await new Promise<void>((resolve, reject) => {
    const timer = setTimeout(() => {
      child.off("message", received);
      reject(new Error("Fixture did not acknowledge socket disconnection"));
    }, 2_000);
    const received = (message: unknown) => {
      if (
        typeof message !== "object" ||
        message === null ||
        !("event" in message) ||
        message.event !== "disconnected"
      )
        return;
      clearTimeout(timer);
      child.off("message", received);
      resolve();
    };
    child.on("message", received);
    child.send("disconnect");
  });
  const disconnectedPing = await client.ping({ timeoutMs: 200 });
  expect(disconnectedPing.ok).toBe(false);
  expect(child.exitCode).toBeNull();
  expect(child.signalCode).toBeNull();
};

describe.skipIf(process.platform === "win32")(
  "Ghidra MCP request accounting over Unix sockets",
  () => {
    it("reports only admitted Ghidra work across cancellation and queue drain", async () => {
      const harness = await connectGhidra();
      const caller = new AbortController();
      try {
        harness.launcher.mode = "interruptible_tools";
        expect((await harness.open()).isError).not.toBe(true);
        expect(await harness.activity()).toEqual({
          status: "not_observed",
          providers: [],
        });
        expect((await harness.query(1)).isError).not.toBe(true);
        const client = harness.clients[0]!;
        const active = client.callTool(
          "procedure_pseudo_code",
          { document: null, procedure: "fixture_main" },
          { signal: caller.signal },
        );
        await expect
          .poll(() => harness.launcher.requests)
          .toContain("procedure_pseudo_code");
        const queued = client.callToolIfReady("list_segments", {});
        expect(await harness.activity()).toMatchObject({
          status: "busy",
          providers: [
            {
              provider: { id: "ghidra" },
              active: {
                request_id: expect.any(Number),
                operation: "procedure_pseudo_code",
                elapsed_ms: expect.any(Number),
                caller_state: "waiting",
              },
              queued_requests: 1,
            },
          ],
        });
        caller.abort();
        await expect(active).resolves.toMatchObject({
          ok: false,
          error: { kind: "cancelled" },
        });
        await expect(queued).resolves.toMatchObject({ ok: true });
        expect(await harness.activity()).toMatchObject({
          status: "idle",
          providers: [
            { provider: { id: "ghidra" }, active: null, queued_requests: 0 },
          ],
        });
      } finally {
        caller.abort();
        await harness.close();
      }
    });
  },
);

describe.skipIf(process.platform === "win32")(
  "Ghidra MCP session recovery over Unix sockets",
  () => {
    it("keeps open lazy, reuses a live child, and replaces an exited child on reopen", async () => {
      const harness = closedAfterTest(await connectGhidra());
      expect((await harness.open()).isError).not.toBe(true);
      expect((await harness.open()).isError).not.toBe(true);
      expect(harness.clients).toHaveLength(0);
      expect(harness.launcher.launches).toHaveLength(0);
      expect((await harness.query(1)).isError).not.toBe(true);
      const old = firstLaunch(harness.launcher);
      expect((await harness.open()).isError).not.toBe(true);
      expect((await harness.query(2)).isError).not.toBe(true);
      expect(harness.launcher.launches).toHaveLength(1);
      await expect
        .poll(
          () =>
            harness.launcher.requests.filter(
              (method) => method === "list_strings",
            ).length,
        )
        .toBe(2);
      expect(old.child.kill("SIGTERM")).toBe(true);
      expect(await waitForExit(old.child, 2_000)).toBe(true);
      expect(old.child.signalCode).toBe("SIGTERM");
      expect((await harness.open()).isError).not.toBe(true);
      await expectReleased(old);
      expect(harness.clients).toHaveLength(1);
      expect(harness.launcher.launches).toHaveLength(1);
      expect((await harness.query(3)).isError).not.toBe(true);
      expect(harness.clients).toHaveLength(2);
      expect(harness.launcher.launches).toHaveLength(2);
    });

    it("keeps reopen lazy after a caller cancels the first query during Ghidra startup", async () => {
      const harness = closedAfterTest(await connectGhidra());
      const caller = new AbortController();
      harness.launcher.mode = "silent";
      expect((await harness.open()).isError).not.toBe(true);
      const query = harness.query(1, caller.signal);
      let outcome;
      try {
        await awaitAcknowledgement(
          harness.launcher.started,
          query,
          "Ghidra startup",
        );
      } finally {
        caller.abort();
        outcome = await observeOutcome(query);
      }
      expect(outcome).toMatchObject({ ok: false });

      harness.launcher.mode = "success";
      expect((await harness.open()).isError).not.toBe(true);
      await expectReleased(firstLaunch(harness.launcher));
      expect(harness.launcher.launches).toHaveLength(1);
      expect((await harness.query(2)).isError).not.toBe(true);
      expect(harness.launcher.launches).toHaveLength(2);
    });

    it("restores the current checkpoint on reopen after another session superseded the selected one", async () => {
      const harness = closedAfterTest(
        await connectGhidra(
          await createTestTempDirectory("rea-ghidra-reopen-checkpoints-"),
        ),
      );
      harness.launcher.mode = "checkpoint";
      expect((await harness.open()).isError).not.toBe(true);
      await publishCheckpoint(harness.checkpoint());
      expect(parseMcpToolError(await harness.query(1))).toMatchObject({
        error: {
          message: expect.stringContaining("changed after this session"),
        },
      });
      expect(harness.launcher.launches).toHaveLength(0);

      expect((await harness.open()).isError).not.toBe(true);
      expect((await harness.query(2)).isError).not.toBe(true);
      expect(harness.clients).toHaveLength(2);
      expect(harness.launcher.launches).toHaveLength(1);
    });

    it("retires a disconnected live child before lazily starting a replacement", async () => {
      const harness = closedAfterTest(await connectGhidra());
      expect((await harness.open()).isError).not.toBe(true);
      expect((await harness.query(1)).isError).not.toBe(true);
      const old = firstLaunch(harness.launcher);
      await disconnect(old.child, harness.clients[0]);
      expect((await harness.open()).isError).not.toBe(true);
      await expectReleased(old);
      expect(harness.clients).toHaveLength(1);
      expect(harness.launcher.launches).toHaveLength(1);
      expect((await harness.query(2)).isError).not.toBe(true);
      expect(harness.clients).toHaveLength(2);
      expect(harness.launcher.launches).toHaveLength(2);
    });

    it("retains failed cleanup and refuses replacement until cleanup can be retried", async () => {
      const harness = closedAfterTest(await connectGhidra());
      expect((await harness.open()).isError).not.toBe(true);
      expect((await harness.query(1)).isError).not.toBe(true);
      const old = firstLaunch(harness.launcher);
      await disconnect(old.child, harness.clients[0]);
      harness.launcher.cleanupAllowed = false;
      for (let attempt = 1; attempt <= 2; attempt += 1) {
        expect(parseMcpToolError(await harness.open())).toMatchObject({
          error: { code: "cleanup_incomplete" },
        });
        expect(harness.launcher.cleanupAttempts).toBe(attempt);
        expect(harness.clients).toHaveLength(1);
        expect(harness.launcher.launches).toHaveLength(1);
        expect(old.child.exitCode).toBeNull();
        expect(old.child.signalCode).toBeNull();
        await access(old.runtimeRoot);
      }
      harness.launcher.cleanupAllowed = true;
      expect((await harness.open()).isError).not.toBe(true);
      await expectReleased(old);
      expect(harness.launcher.cleanupAttempts).toBe(3);
      expect(harness.clients).toHaveLength(1);
      expect(harness.launcher.launches).toHaveLength(1);
      expect((await harness.query(2)).isError).not.toBe(true);
      expect(harness.clients).toHaveLength(2);
      expect(harness.launcher.launches).toHaveLength(2);
    });
  },
);

describe.skipIf(process.platform === "win32")(
  "Ghidra MCP handshake rejection over Unix sockets",
  () => {
    it("refuses an uncommitted handshake report before the first query and replaces that session on reopen", async () => {
      const harness = closedAfterTest(await connectGhidra());
      harness.launcher.handshakeReports.push(UNCOMMITTED_SEEDS);
      expect((await harness.open()).isError).not.toBe(true);
      expect(harness.launcher.launches).toHaveLength(0);
      expect(parseMcpToolError(await harness.query(1))).toMatchObject({
        error: {
          details: {
            operation: "list_strings",
            diagnostics: {
              reason: expect.stringContaining(
                "reported analysis seeds that the profile did not commit",
              ),
            },
          },
        },
      });
      const rejected = firstLaunch(harness.launcher);
      await expectReleased(rejected);
      expect(harness.launcher.requests).not.toContain("list_strings");

      expect((await harness.query(2)).isError).toBe(true);
      expect(harness.launcher.launches).toHaveLength(1);
      expect(harness.launcher.requests).not.toContain("list_strings");

      expect((await harness.open()).isError).not.toBe(true);
      expect((await harness.query(3)).isError).not.toBe(true);
      expect(harness.clients).toHaveLength(2);
      expect(harness.launcher.launches).toHaveLength(2);
      await expect
        .poll(() =>
          harness.launcher.requests.filter(
            (method) => method === "list_strings",
          ),
        )
        .toHaveLength(1);
    });

    it("retains a rejected session's failed cleanup and refuses replacement until it can be retried", async () => {
      const harness = closedAfterTest(await connectGhidra());
      harness.launcher.handshakeReports.push(UNCOMMITTED_SEEDS);
      harness.launcher.cleanupAllowed = false;
      expect((await harness.open()).isError).not.toBe(true);
      expect(parseMcpToolError(await harness.query(1))).toMatchObject({
        error: { code: "cleanup_incomplete" },
      });
      expect(harness.launcher.cleanupAttempts).toBe(1);
      expect(harness.launcher.requests).not.toContain("list_strings");
      const rejected = firstLaunch(harness.launcher);
      await access(rejected.runtimeRoot);

      expect(parseMcpToolError(await harness.open())).toMatchObject({
        error: { code: "cleanup_incomplete" },
      });
      expect(harness.launcher.cleanupAttempts).toBe(2);
      expect(harness.launcher.launches).toHaveLength(1);
      await access(rejected.runtimeRoot);

      harness.launcher.cleanupAllowed = true;
      expect((await harness.open()).isError).not.toBe(true);
      await expectReleased(rejected);
      expect((await harness.query(2)).isError).not.toBe(true);
      expect(harness.launcher.launches).toHaveLength(2);
    });
  },
);
