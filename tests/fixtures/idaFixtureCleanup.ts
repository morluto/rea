import { rm } from "node:fs/promises";
import { afterEach, beforeEach, vi } from "vitest";
import { WindowsPrivateRuntime } from "../../src/windows/WindowsPrivateRuntime.js";

/** Release fixture-owned Windows workspaces before removing their roots. */
export const registerIdaFixtureCleanup = (roots: string[]): void => {
  const runtimes = new Set<WindowsPrivateRuntime>();
  beforeEach(() => {
    if (process.platform !== "win32") return;
    const create = WindowsPrivateRuntime.create;
    vi.spyOn(WindowsPrivateRuntime, "create").mockImplementation(
      (parent, prefix) => {
        const runtime = create(parent, prefix);
        runtimes.add(runtime);
        return runtime;
      },
    );
  });
  afterEach(async () => {
    try {
      for (const runtime of runtimes) {
        await runtime.close();
        runtimes.delete(runtime);
      }
      for (const root of roots.splice(0))
        await rm(root, { recursive: true, force: true });
    } finally {
      vi.restoreAllMocks();
    }
  });
};
