import { writeFile } from "node:fs/promises";
import { join } from "node:path";
import { afterEach, expect, it, vi } from "vitest";

import { OwnedFileHandle } from "../filesystem/OwnedFileHandle.js";
import { ProviderCleanupError } from "../domain/providerCleanupError.js";
import { createTestTempDirectory } from "../../tests/fixtures/temporaryDirectory.js";

afterEach(() => {
  vi.restoreAllMocks();
});

vi.mock("./ExecFileOutput.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("./ExecFileOutput.js")>()),
  execFileOutput: async (command: string) => {
    if (command !== "/bin/ls") throw new Error("Unexpected command");
    return { stdout: "", stderr: "", stdoutBytes: 0, stderrBytes: 0 };
  },
}));

import { createDarwinHelperCache } from "./DarwinHelperCache.js";

it.skipIf(process.platform === "win32")(
  "retains distinct failed-close owners after both descriptors become invalidated",
  async () => {
    const failures = [
      new Error("first native close failed"),
      new Error("second native close failed"),
    ];
    const owners: OwnedFileHandle[] = [];
    const close = OwnedFileHandle.prototype.close;
    const closes = vi.spyOn(OwnedFileHandle.prototype, "close");
    for (const failure of failures)
      closes.mockImplementationOnce(function (this: OwnedFileHandle) {
        owners.push(this);
        const release = this.handle.close.bind(this.handle);
        vi.spyOn(this.handle, "close").mockImplementationOnce(async () => {
          await release();
          throw failure;
        });
        return close.call(this);
      });
    const root = await createTestTempDirectory("rea-darwin-cache-owners-");
    const compiled = join(root, "compiled");
    await writeFile(compiled, "fixture helper");
    const cache = createDarwinHelperCache({
      directory: join(root, "cache"),
      sources: [],
      xcrun: "/unused",
      environment: {},
    });
    expect(await cache.publish("a".repeat(64), compiled)).toBeUndefined();
    expect(await cache.publish("b".repeat(64), compiled)).toBeUndefined();
    expect(owners.map(({ handle }) => handle.fd)).toEqual([-1, -1]);
    const cleanupFailure = async (attempts: number) => {
      const failure = await cache.close().catch((cause: unknown) => cause);
      if (
        !(failure instanceof ProviderCleanupError) ||
        !(failure.cause instanceof AggregateError)
      )
        throw new Error("Expected retained aggregate cleanup causes");
      expect(failure.cleanupIncomplete).toBe(true);
      const causes = failure.cause.errors;
      expect(causes).toHaveLength(failures.length);
      failures.forEach((cause, index) => expect(causes[index]).toBe(cause));
      for (const owner of owners)
        expect(
          closes.mock.contexts.filter((context) => context === owner),
        ).toHaveLength(attempts);
      return failure;
    };
    const first = await cleanupFailure(2);
    await cleanupFailure(3);
    expect(first.cleanupIncomplete).toBe(true);
  },
);
