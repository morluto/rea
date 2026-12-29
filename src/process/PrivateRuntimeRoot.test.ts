import { access, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, expect, it, vi } from "vitest";

const windowsKeepFiles = vi.hoisted(() => vi.fn());
const windowsClose = vi.hoisted(() => vi.fn());

vi.mock("../windows/WindowsPrivateRuntime.js", () => ({
  WindowsPrivateRuntime: {
    create: () => ({
      observation: { path: "/tmp/rea-runtime-keep-windows" },
      keepFiles: windowsKeepFiles,
      close: windowsClose,
    }),
  },
}));

vi.mock("./WindowsAuthority.js", async (importOriginal) => {
  const actual = await importOriginal<typeof import("./WindowsAuthority.js")>();
  return {
    ...actual,
    windowsNativeCapabilities: (platform: NodeJS.Platform) =>
      platform === "win32"
        ? {
            job_object_process_ownership: {
              available: true,
              reason: null,
              proof: "native-authority",
            },
            private_runtime_dacl: {
              available: true,
              reason: null,
              proof: "native-authority",
            },
            reparse_safe_path_admission: {
              available: true,
              reason: null,
              proof: "native-authority",
            },
          }
        : actual.windowsNativeCapabilities(platform),
  };
});

import { PrivateRuntimeRoot } from "./PrivateRuntimeRoot.js";

const retained: string[] = [];
afterEach(async () => {
  windowsKeepFiles.mockReset();
  windowsClose.mockReset();
  for (const path of retained.splice(0))
    await rm(path, { recursive: true, force: true });
});

it("keeps the POSIX directory after keepFiles and does not delete it on a later close", async () => {
  const root = await PrivateRuntimeRoot.create({
    platform: "linux",
    parent: tmpdir(),
    prefix: "rea-runtime-keep-",
  });
  retained.push(root.path);
  const marker = join(root.path, "kept");
  await writeFile(marker, "retained");
  await root.keepFiles();
  await access(marker);
  await root.close();
  await access(marker);
});

it("retries a failed Windows keep on the next close without deleting the directory", async () => {
  windowsKeepFiles
    .mockRejectedValueOnce(new Error("keep failed"))
    .mockResolvedValueOnce(undefined);
  const root = await PrivateRuntimeRoot.create({
    platform: "win32",
    parent: "C:\\",
    prefix: "rea-",
  });

  await expect(root.keepFiles()).rejects.toThrow("keep failed");
  await root.close();

  expect(windowsKeepFiles).toHaveBeenCalledTimes(2);
  expect(windowsClose).not.toHaveBeenCalled();
});
