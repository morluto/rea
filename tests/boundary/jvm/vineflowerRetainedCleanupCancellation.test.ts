import { chmod, lstat, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { setImmediate as nextTurn } from "node:timers/promises";
import { expect, it, vi } from "vitest";
import { SafeOutputTree } from "../../../src/resources/index.js";
import { VineflowerProvider } from "../../../src/jvm/VineflowerProvider.js";
import { createTestTempDirectory } from "../../fixtures/temporaryDirectory.js";
import { phaseGate } from "../../support/lifecycleHarness.js";
import { waitFor } from "../../support/testWait.js";

const fixture = async () => {
  const root = await createTestTempDirectory(
    "rea-vineflower-retained-cleanup-",
  );
  const path = join(root, "Probe.class");
  await writeFile(path, Buffer.from("cafebabe000000340001", "hex"));
  const command = join(root, "vineflower");
  await writeFile(
    command,
    `#!${process.execPath}\nif (process.argv.includes('--help')) { console.log('=== Vineflower Decompiler 1.11.2 ==='); process.exit(0); }\nprocess.exit(7);\n`,
    { mode: 0o700 },
  );
  await chmod(command, 0o700);
  const provider = new VineflowerProvider({
    environment: {
      ...process.env,
      REA_VINEFLOWER_COMMAND: command,
    },
  });
  return { path, provider, output: join(root, "sources") };
};

const request = (path: string, output: string) => ({
  operation: "decompile_jvm_artifact" as const,
  input: { path, output_directory: output, classpath: [] },
});

it("cancels a request waiting for retained output cleanup", async () => {
  const f = await fixture();
  const rollback = SafeOutputTree.prototype.rollback;
  const gate = phaseGate();
  let attempts = 0;
  const spy = vi
    .spyOn(SafeOutputTree.prototype, "rollback")
    .mockImplementation(function (this: SafeOutputTree) {
      if (this.outputRoot !== f.output) return rollback.call(this);
      attempts += 1;
      if (attempts === 1)
        return Promise.reject(new Error("fixture retained output cleanup"));
      return gate.hold().then(() => rollback.call(this));
    });
  const controller = new AbortController();
  const reason = { caller: "cancel during retained output cleanup retry" };
  let waiting: ReturnType<VineflowerProvider["execute"]> | undefined;
  try {
    const first = await f.provider.execute(request(f.path, f.output));
    expect(first).toMatchObject({
      ok: false,
      error: { cleanupIncomplete: true, cleanupResources: [f.output] },
    });
    if (first.ok) throw new Error("Expected retained output cleanup");
    waiting = f.provider.execute(request(f.path, f.output), {
      signal: controller.signal,
    });
    await gate.reached(waiting, "vineflower retained output cleanup retry");
    controller.abort(reason);
    const settled = await Promise.race([
      waiting,
      nextTurn("waiting for retained output cleanup" as const),
    ]);
    if (typeof settled === "string") throw new Error(settled);
    expect(settled.ok).toBe(false);
    if (settled.ok) throw new Error("Expected cancelled request");
    expect(settled.error).toMatchObject({
      _tag: "AnalysisCancelledError",
      cause: reason,
      cleanupIncomplete: false,
    });
    expect(attempts).toBe(2);
    expect(first.error.cleanupIncomplete).toBe(true);
    gate.release();
    await waitFor(() => expect(first.error.cleanupIncomplete).toBe(false));
    await f.provider.close();
    await expect(lstat(f.output)).rejects.toMatchObject({ code: "ENOENT" });
  } finally {
    controller.abort(reason);
    gate.release();
    await waiting;
    spy.mockRestore();
    await f.provider.close();
  }
});
