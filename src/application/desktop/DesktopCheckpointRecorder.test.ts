import { chmod, mkdir, rename, symlink, writeFile } from "node:fs/promises";
import { join } from "node:path";

import { expect, it, vi } from "vitest";

import { createTestTempDirectory } from "../../../tests/fixtures/temporaryDirectory.js";
import { closedAfterTest } from "../../../tests/support/closedAfterTest.js";
import { DesktopContentStore } from "../../desktop/DesktopContentStore.js";
import { walkHomeState } from "../../desktop/HomeStateWalker.js";
import { CheckpointRecorder } from "./DesktopCheckpointRecorder.js";

const unprivileged = process.platform !== "win32" && process.getuid?.() !== 0;

const applicationRecorder = async (scope: "app" | "document" = "app") => {
  const root = await createTestTempDirectory("desktop-recorder-");
  const home = join(root, "home");
  const directory = join(home, "app");
  await mkdir(directory, { recursive: true });
  const store = closedAfterTest(new DesktopContentStore(root, 1024, 4096));
  await store.prepare();
  const file = join(home, "document");
  const single = scope === "document";
  const recorder = new CheckpointRecorder(
    {
      roots: [single ? file : home],
      contentRoots: [single ? file : directory],
      stateDirectories: single ? [] : [directory],
      excluded: [],
      maxEntries: 100,
    },
    store,
    walkHomeState,
  );
  return { recorder, directory, file, store, root };
};

it("records a replaced state directory once without retaining file bytes", async () => {
  const { recorder, directory, root } = await applicationRecorder();
  await recorder.record("baseline", "baseline", 0);
  await rename(directory, join(root, "previous-app"));
  await mkdir(directory);
  const replaced = await recorder.record("replaced", "request", 1);
  expect(replaced.changes).toMatchObject([
    {
      path: directory,
      kind: "modified",
      in_state_directory: true,
      before: { type: "directory", sha256: null },
      after: { type: "directory", sha256: null },
    },
  ]);
  expect(replaced.retained).toEqual([]);
  expect((await recorder.record("stable", "request", 2)).changes).toEqual([]);
});

it.skipIf(process.platform === "win32")(
  "records baseline non-file paths without following symlinks",
  async () => {
    const { directory, recorder } = await applicationRecorder();
    const link = join(directory, "state.db-wal");
    await symlink("elsewhere", link);
    await recorder.record("baseline", "baseline", 0);
    expect(recorder.baselineNonFiles).toContainEqual({
      path: link,
      type: "symlink",
    });
  },
);

it.skipIf(!unprivileged)(
  "does not pair a later file version with a digest read from an earlier one",
  async () => {
    const { directory, recorder } = await applicationRecorder();
    const file = join(directory, "state.txt");
    await writeFile(file, "v1");
    await recorder.record("baseline", "baseline", 0);
    await writeFile(file, "version two");
    await chmod(directory, 0o000);
    try {
      await recorder.record("hidden", "request", 1);
    } finally {
      await chmod(directory, 0o755);
    }
    await recorder.record("visible", "request", 2);
    recorder.openedFiles = new Set([file]);
    await writeFile(file, "version three!");
    await recorder.record("edited", "request", 3);

    const [, hidden, visible, edited] = recorder.checkpoints;
    expect(hidden?.unconfirmed_changes).toBe(1);
    expect(visible?.changes).toMatchObject([
      {
        path: directory,
        kind: "modified",
        before: { type: "directory", mode: 0o000 },
        after: { type: "directory", mode: 0o755 },
      },
    ]);
    expect(edited?.changes).toMatchObject([
      {
        path: file,
        kind: "modified",
        opened_by_application: true,
        in_state_directory: true,
        before: { sha256: null },
      },
    ]);
  },
);

it("keeps the last committed digest when a changed file fails to retain", async () => {
  const { recorder, file, store } = await applicationRecorder("document");
  await writeFile(file, "old");
  const baseline = await recorder.record("baseline", "baseline", 0);
  const digest = baseline.retained[0]!.sha256;
  await writeFile(file, "changed");
  const failure = new Error("write interrupted");
  vi.spyOn(store, "retain").mockRejectedValueOnce(failure);
  await expect(recorder.record("failed", "request", 1)).rejects.toBe(failure);
  const retry = await recorder.record("retry", "request", 2);
  expect(retry.changes).toMatchObject([
    {
      path: file,
      before: { sha256: digest },
      opened_by_application: false,
      in_state_directory: false,
    },
  ]);
  expect(recorder.checkpoints).toHaveLength(2);
});
