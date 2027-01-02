import { writeFile } from "node:fs/promises";
import { join } from "node:path";
import { setImmediate as nextTurn } from "node:timers/promises";
import { expect, it, onTestFinished } from "vitest";
import { ProviderCleanupError } from "../../../../src/domain/providerCleanupError.js";
import { NativeMacOSProvider } from "../../../../src/native/NativeMacOSProvider.js";
import {
  NativeFixtureRunner,
  nativeMachoTarget,
  nativeMachoTargetForFile,
} from "../../../fixtures/nativeCommands.js";
import { createTestTempDirectory } from "../../../fixtures/temporaryDirectory.js";
import { phaseGate } from "../../../support/lifecycleHarness.js";
import {
  interceptFileHandles,
  interceptHandleClose,
} from "../../../support/interceptFileHandles.js";

const fixture = async (bindActualDigest: boolean, admissionFailure?: Error) => {
  const root = await createTestTempDirectory("rea-native-dispatch-close-");
  const path = join(root, "fixture.macho");
  await writeFile(path, "bound target bytes");
  const target = bindActualDigest
    ? await nativeMachoTargetForFile(path)
    : nativeMachoTarget(path);
  const client = new NativeMacOSProvider(
    {},
    new NativeFixtureRunner({}),
    "darwin",
  ).createClient(target);
  const state = { failing: true, attempts: 0 };
  const stat = interceptFileHandles(
    "stat",
    async ({ handle, args, run }) => {
      interceptHandleClose(handle, async (attempt, close) => {
        state.attempts = attempt;
        if (state.failing) throw new Error("dispatch target close failed");
        await close();
      });
      if (admissionFailure !== undefined) throw admissionFailure;
      return run(...args);
    },
    { once: true },
  );
  onTestFinished(async () => {
    stat.mockRestore();
    state.failing = false;
    await client.close();
  });
  return { client, path, state };
};

it("keeps the integrity failure primary and retains the target descriptor when close rejects", async () => {
  const { client, path, state } = await fixture(false);

  const result = await client.execute("inspect_native_dispatch_metadata", {});
  if (result.ok) throw new Error("Expected integrity and close failures");
  expect(result.error.cleanupIncomplete).toBe(true);
  expect(result.error.cleanupResources).toEqual([path]);
  expect(result.error.cleanupPrimary?._tag).toBe("EvidenceIntegrityError");
  expect(state.attempts).toBe(1);

  const held = await client.close();
  expect(held.ok).toBe(false);
  expect(state.attempts).toBe(2);
  expect(result.error.cleanupIncomplete).toBe(true);

  state.failing = false;
  expect((await client.close()).ok).toBe(true);
  expect(state.attempts).toBe(3);
  expect(result.error.cleanupIncomplete).toBe(false);
});

it("reports a completed read whose close rejects as retained cleanup", async () => {
  const { client, path, state } = await fixture(true);

  const result = await client.execute("inspect_native_dispatch_metadata", {});
  if (result.ok) throw new Error("Expected the close failure");
  expect(result.error).toBeInstanceOf(ProviderCleanupError);
  expect(result.error.cleanupIncomplete).toBe(true);
  expect(result.error.cleanupResources).toEqual([path]);
  expect(result.error.cleanupPrimary).toBeUndefined();

  state.failing = false;
  expect((await client.close()).ok).toBe(true);
  expect(state.attempts).toBe(2);
  expect(result.error.cleanupIncomplete).toBe(false);
});

it("cancels dispatch metadata inspection while a retained target close retries", async () => {
  const root = await createTestTempDirectory("rea-native-dispatch-cancel-");
  const path = join(root, "fixture.macho");
  await writeFile(path, "bound target bytes");
  const target = await nativeMachoTargetForFile(path);
  const client = new NativeMacOSProvider(
    {},
    new NativeFixtureRunner({}),
    "darwin",
  ).createClient(target);
  const retry = phaseGate();
  let firstClose = true;
  interceptFileHandles(
    "stat",
    async ({ handle, args, run }) => {
      interceptHandleClose(handle, async (_attempt, close) => {
        if (firstClose) {
          firstClose = false;
          throw new Error("dispatch target close failed");
        }
        await retry.hold();
        await close();
      });
      return run(...args);
    },
    { once: true },
  );
  onTestFinished(async () => {
    retry.release();
    await client.close();
  });
  const first = await client.execute("inspect_native_dispatch_metadata", {});
  expect(first.ok).toBe(false);
  const controller = new AbortController();
  const reason = new Error("cancel dispatch inspection during cleanup retry");
  const waiting = client.execute(
    "inspect_native_dispatch_metadata",
    {},
    { signal: controller.signal },
  );
  await retry.reached(waiting, "retained dispatch target close retry");
  controller.abort(reason);
  const outcome = await Promise.race([
    waiting,
    nextTurn("waiting for retained dispatch target cleanup" as const),
  ]);
  retry.release();
  if (typeof outcome === "string") throw new Error(outcome);
  if (outcome.ok) throw new Error("Expected cancellation during cleanup");
  expect(outcome.error).toMatchObject({
    _tag: "AnalysisCancelledError",
    cause: reason,
  });
  expect((await client.close()).ok).toBe(true);
});

it.each([
  { code: "ENOENT", tag: "AnalysisArtifactChangedError" },
  { code: "EACCES", tag: "AnalysisAccessDeniedError" },
])(
  "retains the physical $code admission failure through close denial and retry",
  async ({ code, tag }) => {
    const physical = Object.assign(new Error(`admission ${code}`), { code });
    const { client, path, state } = await fixture(true, physical);
    const result = await client.execute("inspect_native_dispatch_metadata", {});
    if (result.ok) throw new Error("Expected admission and cleanup failure");
    expect(result.error.cleanupIncomplete).toBe(true);
    expect(result.error.cleanupResources).toEqual([path]);
    expect(result.error.cleanupPrimary?._tag).toBe(tag);
    expect(result.error.cleanupPrimary?.cause).toBe(physical);
    state.failing = false;
    expect((await client.close()).ok).toBe(true);
    expect(result.error.cleanupIncomplete).toBe(false);
    expect(result.error.cleanupPrimary?._tag).toBe(tag);
  },
);
