import { EventEmitter } from "node:events";
import { PassThrough } from "node:stream";
import { expect, it, vi } from "vitest";
import { withVerifierCleanup } from "../../../scripts/lib/verifier-cleanup.mjs";

const start = vi.hoisted(() => vi.fn());

vi.mock("../../../scripts/lib/windows-owned-command.mjs", async (load) => ({
  ...(await load<
    typeof import("../../../scripts/lib/windows-owned-command.mjs")
  >()),
  loadWindowsOwnedProcessClass: async () => undefined,
  createWindowsOwnedCommand: start,
}));
vi.mock(
  "../../../scripts/verify/android/windows-guardian-isolation.mjs",
  () => ({}),
);
vi.mock("../../../scripts/lib/jadx-configuration-inspection.mjs", () => ({}));
vi.mock("../../../dist/android/JadxConfiguration.js", () => ({}));
vi.mock("../../../dist/platform/HostPlatform.js", () => ({}));

const { withJavaObserver } = await vi.importActual<{
  withJavaObserver<T>(
    verify: (observer: {
      acquire(ownerPid: number): Promise<unknown>;
      verifyExit(): Promise<void>;
    }) => Promise<T>,
  ): Promise<T>;
}>("../../../scripts/verify/android/windows-lifecycle.mjs");

const fixture = (
  failAt: "cleanup" | "acquire" | "verify" | "none",
  cause: unknown,
) => {
  const child = Object.assign(new EventEmitter(), {
    stdin: new PassThrough(),
    stdout: new PassThrough(),
    stderr: new PassThrough(),
    cleanup: vi.fn(() => {
      if (failAt === "cleanup") child.emit("error", cause);
      child.stdin.destroy();
      child.emit("close", 1, null);
      return { cleaned: true };
    }),
  });
  child.stdout.write("ready\n");
  child.stdin.on("data", (bytes: Buffer) => {
    const verifying = bytes.toString() === "verify\n";
    if (failAt === (verifying ? "verify" : "acquire")) {
      child.emit("error", cause);
      return;
    }
    if (!verifying) {
      child.stdout.write('{"pid":17}\n');
      return;
    }
    child.stdout.end('{"exited":true}\n');
    child.emit("close", 0, null);
  });
  start.mockReturnValueOnce(child);
  return child;
};

it.each([new Error("observer stream failed"), undefined])(
  "retains the verification error and observer cleanup rejection (%s)",
  async (cause) => {
    const primary = new Error("connection failed");
    const child = fixture("cleanup", cause);
    const failed = withJavaObserver(async () => {
      throw primary;
    });
    await expect(failed).rejects.toMatchObject({
      cause: primary,
      errors: [primary, cause],
    });
    expect(child.cleanup).toHaveBeenCalledOnce();
  },
);

it.each([
  ["acquire", new Error("observer failed")],
  ["acquire", undefined],
  ["verify", new Error("observer failed")],
  ["verify", undefined],
] as const)(
  "reports the observer failure once during %s for %s",
  async (phase, cause) => {
    const child = fixture(phase, cause);
    await expect(
      withJavaObserver(async (observer) => {
        await observer.acquire(42);
        await observer.verifyExit();
      }),
    ).rejects.toBe(cause);
    expect(child.cleanup).toHaveBeenCalledOnce();
  },
);

it("keeps a nested transport cleanup error without repeating the observer error", async () => {
  const primary = new Error("observer failed");
  const close = new Error("transport close failed");
  fixture("acquire", primary);
  const failed = withJavaObserver((observer) =>
    withVerifierCleanup(
      () => observer.acquire(42),
      [
        () => {
          throw close;
        },
      ],
    ),
  );
  await expect(failed).rejects.toMatchObject({
    cause: primary,
    errors: [primary, close],
  });
});

it("finishes verification after successful acquisition and exit", async () => {
  const child = fixture("none", undefined);
  await withJavaObserver(async (observer) => {
    expect(await observer.acquire(42)).toEqual({ pid: 17 });
    await observer.verifyExit();
  });
  expect(child.cleanup).not.toHaveBeenCalled();
});
