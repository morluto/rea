import { fileURLToPath } from "node:url";
import { expect, it, vi } from "vitest";
import { javaScriptWorkerLaunch } from "./JavaScriptWorkerLaunch.js";

it("keeps the worker budget independent of inherited Node flags", ({
  onTestFinished,
}) => {
  onTestFinished(() => {
    vi.unstubAllEnvs();
  });
  vi.stubEnv("NODE_OPTIONS", "--max-old-space-size=4096");
  vi.stubEnv("UV_THREADPOOL_SIZE", "6");
  const signal = new AbortController().signal;
  const entry = new URL("./worker with spaces.js", import.meta.url);
  const options = { entry: entry.href, runId: "fixture", heapMb: 192, signal };
  const launch = javaScriptWorkerLaunch({ ...options, memoryLimitBytes: null });
  expect(launch.arguments).toContain("--max-old-space-size=192");
  expect(launch.arguments.at(-1)).toBe(fileURLToPath(entry));
  expect(launch.signal).toBe(signal);
  expect(launch.hostEnvironment).not.toHaveProperty("NODE_OPTIONS");
  expect(launch.hostEnvironment?.UV_THREADPOOL_SIZE).toBe("1");
  expect(process.env.NODE_OPTIONS).toBe("--max-old-space-size=4096");
  expect(process.env.UV_THREADPOOL_SIZE).toBe("6");
  expect(launch).not.toHaveProperty("memoryLimitBytes");
  const memoryLimitBytes = 704 * 1024 * 1024;
  expect(
    javaScriptWorkerLaunch({ ...options, memoryLimitBytes }).memoryLimitBytes,
  ).toBe(memoryLimitBytes);
});
