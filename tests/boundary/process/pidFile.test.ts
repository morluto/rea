import { writeFile } from "node:fs/promises";
import { join } from "node:path";
import { setTimeout as delay } from "node:timers/promises";

import { expect, it, vi } from "vitest";

import { createTestTempDirectory } from "../../fixtures/temporaryDirectory.js";
import { waitForTestPidFile } from "../../support/process/pidFile.js";
import { testWaitDeadline } from "../../support/testWait.js";

vi.mock("node:timers/promises", { spy: true });

it("waits through a missing file and an empty file before accepting its PID", async () => {
  const directory = await createTestTempDirectory("rea-pid-file-");
  const path = join(directory, "pid");
  const retry = vi
    .mocked(delay)
    .mockClear()
    .mockImplementationOnce(() => writeFile(path, ""))
    .mockImplementationOnce(() => writeFile(path, String(process.pid)));
  try {
    await expect(waitForTestPidFile(path, testWaitDeadline())).resolves.toBe(
      process.pid,
    );
    expect(retry).toHaveBeenCalledTimes(2);
  } finally {
    retry.mockReset();
  }
});

it.each(["", "0", "-1", "1e3", "12x", "9007199254740992"])(
  "refuses a PID file containing %j when its deadline expires",
  async (text) => {
    const directory = await createTestTempDirectory("rea-invalid-pid-file-");
    const path = join(directory, "pid");
    await writeFile(path, text);
    await expect(waitForTestPidFile(path, 30)).rejects.toThrow(
      "did not publish a valid PID",
    );
  },
);
