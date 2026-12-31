import { createHash } from "node:crypto";
import { chmod, readFile, stat, truncate, writeFile } from "node:fs/promises";
import { dirname, join } from "node:path";

import { afterEach, expect, it } from "vitest";

import { createTestTempDirectory } from "../../fixtures/temporaryDirectory.js";
import { createSmallRizinTarget } from "../../fixtures/rizinSmallTarget.js";
import { RizinAnalysisSessionManager } from "../../../src/rizin/RizinAnalysisSessionManager.js";
import { spawnOwnedProviderProcess } from "../../../src/process/ProviderProcess.js";

const managers: RizinAnalysisSessionManager[] = [];

const makeProvider = async (body: string): Promise<string> => {
  const directory = await createTestTempDirectory("rea-rizin-analysis-");
  const provider = join(directory, "fake-rizin.mjs");
  await writeFile(provider, `#!/usr/bin/env node\n${body}\n`);
  await chmod(provider, 0o700);
  return provider;
};

const managerFor = (provider: string): RizinAnalysisSessionManager => {
  const manager = new RizinAnalysisSessionManager(
    { ...process.env, REA_RIZIN_COMMAND: provider },
    {
      startupTimeoutMs: 2_000,
      frameTimeoutMs: 500,
      spawnProcess: (options) =>
        spawnOwnedProviderProcess({ ...options, expectedCommand: null }),
    },
  );
  managers.push(manager);
  return manager;
};

const start = async (manager: RizinAnalysisSessionManager): Promise<string> => {
  const started = await manager.start({ path: await createSmallRizinTarget() });
  if (!started.ok) throw started.error;
  return started.value.session_id;
};

afterEach(async () => {
  for (const manager of managers.splice(0))
    await manager.closeAll().catch(() => undefined);
});

it.skipIf(process.platform === "win32")(
  "reports a session as closed after its process exits",
  async () => {
    const provider = await makeProvider(
      'process.stdout.write("\\0"); setTimeout(() => process.exit(0), 20);',
    );
    const manager = managerFor(provider);
    const sessionId = await start(manager);

    await expect.poll(() => manager.status(sessionId)?.state).toBe("closed");
    expect((await manager.close(sessionId)).ok).toBe(true);
  },
);

it.skipIf(process.platform === "win32")(
  "launches the verified snapshot rather than the caller path",
  async () => {
    const provider = await makeProvider(
      'process.stdout.write("\\0"); process.stdin.on("data", () => undefined);',
    );
    const target = join(dirname(provider), "target.bin");
    await writeFile(target, "snapshot target");
    let launchPath: string | undefined;
    const manager = new RizinAnalysisSessionManager(
      { ...process.env, REA_RIZIN_COMMAND: provider },
      {
        startupTimeoutMs: 2_000,
        frameTimeoutMs: 500,
        spawnProcess: async (options) => {
          launchPath = options.arguments.at(-1);
          return spawnOwnedProviderProcess({
            ...options,
            expectedCommand: null,
          });
        },
      },
    );
    managers.push(manager);
    const expectedSha256 = createHash("sha256")
      .update(await readFile(target))
      .digest("hex");

    const started = await manager.start({
      path: target,
      expectedSha256,
    });

    expect(started.ok).toBe(true);
    expect(launchPath).toBeDefined();
    expect(launchPath).not.toBe(target);
    expect((await stat(launchPath!)).isFile()).toBe(true);
  },
);

it.skipIf(process.platform === "win32")(
  "closeAll waits for an in-flight start to settle",
  async () => {
    const provider = await makeProvider(
      'setTimeout(() => process.stdout.write("\\0"), 1_000);',
    );
    const manager = managerFor(provider);
    const starting = manager.start({ path: await createSmallRizinTarget() });
    await new Promise((resolve) => setTimeout(resolve, 10));

    const started = await Promise.race([
      manager.closeAll().then(() => "closed" as const),
      new Promise<"timeout">((resolve) =>
        setTimeout(() => resolve("timeout"), 1_500),
      ),
    ]);

    expect(started).toBe("closed");
    expect((await starting).ok).toBe(false);
  },
);

it.skipIf(process.platform === "win32")(
  "reports cancellation when the start signal aborts before the frame",
  async () => {
    const provider = await makeProvider(
      'setTimeout(() => process.stdout.write("\\0"), 10_000);',
    );
    const manager = managerFor(provider);
    const controller = new AbortController();
    const starting = manager.start(
      { path: await createSmallRizinTarget() },
      controller.signal,
    );
    setTimeout(() => controller.abort(), 150);

    const started = await starting;

    expect(started.ok).toBe(false);
    if (started.ok) return;
    expect(started.error._tag).toBe("AnalysisCancelledError");
  },
);

it.skipIf(process.platform === "win32")(
  "reports cancellation when the start hash aborts mid-read",
  async () => {
    const directory = await createTestTempDirectory("rea-rizin-hash-");
    const artifact = join(directory, "sparse.bin");
    await writeFile(artifact, "");
    await truncate(artifact, 1 << 30);
    const provider = await makeProvider(
      'process.stdout.write("\\0"); process.stdin.on("data", () => undefined);',
    );
    const manager = managerFor(provider);
    const controller = new AbortController();
    const starting = manager.start(
      { path: artifact, expectedSha256: "0".repeat(64) },
      controller.signal,
    );
    setTimeout(() => controller.abort(), 50);

    const started = await starting;

    expect(started.ok).toBe(false);
    if (started.ok) return;
    expect(started.error._tag).toBe("AnalysisCancelledError");
  },
);

it.skipIf(process.platform === "win32")(
  "reports stderr-only command failures as command errors",
  async () => {
    const provider = await makeProvider(`
process.stdout.write("\\0");
let input = "";
process.stdin.setEncoding("utf8");
process.stdin.on("data", (chunk) => {
  input += chunk;
  for (;;) {
    const boundary = input.indexOf("\\n");
    if (boundary < 0) break;
    const line = input.slice(0, boundary);
    input = input.slice(boundary + 1);
    if (line.startsWith("echo ")) {
      process.stderr.write("ERROR: injected failure\\n");
      process.stdout.write(line.slice(5) + "\\0");
    } else process.stdout.write("ok\\0");
  }
});`);
    const manager = managerFor(provider);
    const sessionId = await start(manager);

    const result = await manager.execute(sessionId, "ij");

    expect(result.ok).toBe(true);
    if (result.ok) expect(result.value.result.command_error).toBe(true);
  },
);

it.skipIf(process.platform === "win32")(
  "bounds command stderr while preserving overflow detection",
  async () => {
    const provider = await makeProvider(`
process.stdout.write("\\0");
let input = "";
process.stdin.setEncoding("utf8");
process.stdin.on("data", (chunk) => {
  input += chunk;
  for (;;) {
    const boundary = input.indexOf("\\n");
    if (boundary < 0) break;
    const line = input.slice(0, boundary);
    input = input.slice(boundary + 1);
    if (line.startsWith("echo ")) {
      process.stderr.write("x".repeat(200_000));
      process.stdout.write(line.slice(5) + "\\0");
    } else process.stdout.write("ok\\0");
  }
});`);
    const manager = managerFor(provider);
    const sessionId = await start(manager);

    const result = await manager.execute(sessionId, "ij");

    expect(result.ok).toBe(true);
    if (result.ok) {
      expect(result.value.result.command_error).toBe(false);
      expect(result.value.result.command_stderr_truncated).toBe(true);
    }
  },
);

it.skipIf(process.platform === "win32")(
  "counts an in-flight start once against session capacity",
  async () => {
    const provider = await makeProvider(
      'setTimeout(() => process.stdout.write("\\0"), 200); process.stdin.on("data", () => undefined);',
    );
    const manager = managerFor(provider);
    const targetPath = await createSmallRizinTarget();
    const starting = Array.from({ length: 4 }, () =>
      manager.start({ path: targetPath }),
    );
    const fifth = await manager.start({ path: targetPath });

    expect(fifth.ok).toBe(true);
    const settled = await Promise.all(starting);
    for (const result of settled) expect(result.ok).toBe(true);
  },
);

it.skipIf(process.platform === "win32")(
  "rejects commands beyond the pending queue capacity",
  async () => {
    const provider = await makeProvider(`
process.stdout.write("\\0");
let input = "";
let first = true;
process.stdin.setEncoding("utf8");
process.stdin.on("data", (chunk) => {
  input += chunk;
  for (;;) {
    const boundary = input.indexOf("\\n");
    if (boundary < 0) break;
    const line = input.slice(0, boundary);
    input = input.slice(boundary + 1);
    if (!line.startsWith("echo ")) continue;
    const marker = line.slice(5);
    if (first) {
      first = false;
      setTimeout(() => process.stdout.write("ok\\0" + marker + "\\0"), 100);
    } else process.stdout.write("ok\\0" + marker + "\\0");
  }
});`);
    const manager = managerFor(provider);
    const sessionId = await start(manager);
    const results = await Promise.all(
      Array.from({ length: 17 }, (_, index) =>
        manager.execute(sessionId, `command-${String(index)}`),
      ),
    );

    expect(results.filter((result) => !result.ok)).toHaveLength(1);
  },
);

it.skipIf(process.platform === "win32")(
  "does not reuse a session after a command deadline",
  async () => {
    const provider = await makeProvider(
      'process.stdout.write("\\0"); process.stdin.on("data", () => undefined);',
    );
    const manager = managerFor(provider);
    const sessionId = await start(manager);

    const timedOut = await manager.execute(sessionId, "slow", undefined, {
      commandTimeoutMs: 50,
    });
    expect(timedOut.ok).toBe(false);

    await expect
      .poll(() => manager.status(sessionId)?.state ?? "closed")
      .toBe("closed");
    expect((await manager.execute(sessionId, "next")).ok).toBe(false);
  },
);

it.skipIf(process.platform === "win32")(
  "fails the pending command when the rizin stdin stream breaks",
  async () => {
    const provider = await makeProvider(
      'import { closeSync } from "node:fs";\nprocess.stdout.write("\\0"); setTimeout(() => closeSync(0), 300); setInterval(() => undefined, 10_000);',
    );
    const manager = new RizinAnalysisSessionManager(
      { ...process.env, REA_RIZIN_COMMAND: provider },
      {
        startupTimeoutMs: 2_000,
        frameTimeoutMs: 10_000,
        spawnProcess: (options) =>
          spawnOwnedProviderProcess({ ...options, expectedCommand: null }),
      },
    );
    managers.push(manager);
    const sessionId = await start(manager);
    await new Promise((resolve) => setTimeout(resolve, 600));

    const executed = await manager.execute(sessionId, "aaa");

    expect(executed.ok).toBe(false);
    if (executed.ok) return;
    expect(executed.error.message).toContain("stdin stream failed");
    expect((await manager.execute(sessionId, "next")).ok).toBe(false);
    expect((await manager.close(sessionId)).ok).toBe(true);
  },
);

it.skipIf(process.platform === "win32")(
  "settles a queued command when its caller aborts before the queue reaches it",
  async () => {
    const provider = await makeProvider(
      `process.stdout.write("\\0");
let input = "";
let lines = [];
let busy = false;
const pump = () => {
  if (busy) return;
  const line = lines.shift();
  if (line === undefined) return;
  if (line === "slow") {
    busy = true;
    setTimeout(() => {
      process.stdout.write("slow\\0");
      busy = false;
      pump();
    }, 300);
    return;
  }
  if (line.startsWith("echo ")) process.stdout.write(line.slice(5) + "\\0");
  pump();
};
process.stdin.setEncoding("utf8");
process.stdin.on("data", (chunk) => {
  input += chunk;
  for (;;) {
    const end = input.indexOf("\\n");
    if (end < 0) break;
    const line = input.slice(0, end);
    input = input.slice(end + 1);
    lines.push(line);
  }
  pump();
});`,
    );
    const manager = managerFor(provider);
    const sessionId = await start(manager);
    const slow = manager.execute(sessionId, "slow");
    await new Promise((resolve) => setTimeout(resolve, 30));
    const controller = new AbortController();
    const startedAt = Date.now();
    const queued = manager.execute(sessionId, "queued", controller.signal);
    setTimeout(() => controller.abort(new Error("cancelled by test")), 20);

    const queuedResult = await queued;

    expect(Date.now() - startedAt).toBeLessThan(200);
    expect(queuedResult.ok).toBe(false);
    if (!queuedResult.ok)
      expect(queuedResult.error._tag).toBe("AnalysisCancelledError");
    expect((await slow).ok).toBe(true);
    expect((await manager.close(sessionId)).ok).toBe(true);
  },
);

it.skipIf(process.platform === "win32")(
  "retains the suffix of an oversized stderr chunk",
  async () => {
    const provider = await makeProvider(
      `process.stdout.write("\\0");
process.stderr.write("a".repeat(5000) + "TAIL-MARKER");
process.stdin.on("data", () => undefined);`,
    );
    const manager = managerFor(provider);
    const sessionId = await start(manager);

    await expect
      .poll(() => manager.status(sessionId)?.recent_stderr ?? "")
      .toContain("TAIL-MARKER");
    expect((await manager.close(sessionId)).ok).toBe(true);
  },
);

it.skipIf(process.platform === "win32")(
  "fails startup when frames overflow the queue after the initial frame",
  async () => {
    const provider = await makeProvider(
      'process.stdout.write("\\0".repeat(5000)); process.stdin.on("data", () => undefined);',
    );
    const manager = managerFor(provider);

    const started = await manager.start({
      path: await createSmallRizinTarget(),
    });

    expect(started.ok).toBe(false);
  },
);

it.skipIf(process.platform === "win32")(
  "marks an oversized command frame as truncated instead of interrupted",
  async () => {
    const provider = await makeProvider(`
process.stdout.write("\\0");
const big = "x".repeat(17 * 1024 * 1024);
let input = "";
process.stdin.setEncoding("utf8");
process.stdin.on("data", (chunk) => {
  input += chunk;
  for (;;) {
    const end = input.indexOf("\\n");
    if (end < 0) break;
    const line = input.slice(0, end);
    input = input.slice(end + 1);
    if (line.startsWith("echo ")) process.stdout.write(line.slice(5) + "\\0");
    else if (line === "big") process.stdout.write(big);
  }
});
`);
    const manager = new RizinAnalysisSessionManager(
      { ...process.env, REA_RIZIN_COMMAND: provider },
      {
        startupTimeoutMs: 2_000,
        frameTimeoutMs: 5_000,
        spawnProcess: (options) =>
          spawnOwnedProviderProcess({ ...options, expectedCommand: null }),
      },
    );
    managers.push(manager);
    const sessionId = await start(manager);

    const executed = await manager.execute(sessionId, "big");

    expect(executed.ok).toBe(true);
    if (!executed.ok) return;
    expect(executed.value.result.output_truncated).toBe(true);
    expect(executed.value.result.completion_status).toBe("unknown");
    expect(executed.value.result.output.length).toBe(16 * 1024 * 1024);
    await expect
      .poll(() => manager.status(sessionId)?.state ?? "closed")
      .toBe("closed");
  },
);
