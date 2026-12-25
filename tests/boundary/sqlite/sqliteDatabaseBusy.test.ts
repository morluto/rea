import { access } from "node:fs/promises";
import { expect, it, onTestFinished, vi } from "vitest";

import { projectAnalysisError } from "../../../src/domain/analysisErrorProjection.js";
import { PrivateRuntimeRoot } from "../../../src/process/PrivateRuntimeRoot.js";
import { SqliteDatabaseProvider } from "../../../src/sqlite/SqliteDatabaseProvider.js";
import {
  createSqliteDatabaseFixture,
  SQLITE_NATIVE_LIMITS_AVAILABLE,
} from "../../fixtures/sqlite/database.js";
import { launchSqliteWorker } from "../../fixtures/sqlite/worker.js";
import { withWindowsFilesHeld } from "../../support/process/windowsFileHolder.js";
import {
  createTestWorkspace,
  removeTestWorkspace,
} from "../../support/workspace/workspaceFixture.js";

const busy = vi.hoisted(() => ({ path: "" }));

vi.mock("node:fs/promises", async (importOriginal) => {
  const filesystem = await importOriginal<typeof import("node:fs/promises")>();
  return {
    ...filesystem,
    open: async (...args: Parameters<typeof filesystem.open>) => {
      if (busy.path !== "" && args[0] === busy.path)
        throw Object.assign(
          new Error(`EBUSY: resource busy or locked, open '${busy.path}'`),
          { code: "EBUSY", errno: -4082, syscall: "open", path: busy.path },
        );
      return filesystem.open(...args);
    },
  };
});

const createProvider = (parent: string, roots: string[]) =>
  new SqliteDatabaseProvider(process.env, launchSqliteWorker, async () => {
    const root = await PrivateRuntimeRoot.create({ parent });
    roots.push(root.path);
    return root;
  });

const expectRetryableBusy = (
  error: Parameters<typeof projectAnalysisError>[0],
  path: string,
) => {
  const projected = projectAnalysisError(error);
  expect(projected).toMatchObject({
    code: "capability_unavailable",
    category: "unavailable",
    retryable: true,
    message: expect.stringMatching(
      /held open.*without read sharing.*close.*copy.*retry/i,
    ),
    details: {
      provider_id: "sqlite",
      operation: "inspect_sqlite_database",
      reason: expect.stringContaining(path),
    },
  });
  expect(projected.details?.reason).toEqual(expect.stringContaining("EBUSY"));
};

const expectRootsRemoved = async (roots: string[]) => {
  expect(roots).toHaveLength(1);
  await expect(access(roots[0]!)).rejects.toMatchObject({ code: "ENOENT" });
};

const expectRetryAfterRelease = async (
  provider: SqliteDatabaseProvider,
  path: string,
  roots: string[],
) => {
  const retried = await provider.inspect({ path });
  if (SQLITE_NATIVE_LIMITS_AVAILABLE) {
    if (!retried.ok) throw retried.error;
    expect(retried.value.result).toMatchObject({
      artifact: { path },
      schema: {
        tables: expect.arrayContaining([
          expect.objectContaining({ name: "records" }),
        ]),
      },
    });
  } else {
    if (retried.ok)
      throw new Error("Expected a runtime without native SQLite limits");
    expect(projectAnalysisError(retried.error)).toMatchObject({
      code: "capability_unavailable",
      details: {
        provider_id: "sqlite",
        reason: expect.stringContaining("DatabaseSync.limits"),
      },
    });
  }
  await expectRootsRemoved(roots.slice(1));
};

it("reports a selected database held by another process as retryable and unavailable", async () => {
  const workspace = await createTestWorkspace("rea-sqlite-busy-");
  const database = createSqliteDatabaseFixture(workspace.root);
  database.close();
  const roots: string[] = [];
  const provider = createProvider(workspace.root, roots);
  onTestFinished(async () => {
    busy.path = "";
    await provider.close();
    await removeTestWorkspace(workspace.root);
  });
  busy.path = database.path;

  const result = await provider.inspect({ path: database.path });
  if (result.ok) throw new Error("Expected a busy database rejection");
  expectRetryableBusy(result.error, database.path);
  await expectRootsRemoved(roots);

  busy.path = "";
  await expectRetryAfterRelease(provider, database.path, roots);
});

it("names the WAL when another process holds that member of the file set", async () => {
  const workspace = await createTestWorkspace("rea-sqlite-busy-wal-");
  const database = createSqliteDatabaseFixture(workspace.root, true);
  const roots: string[] = [];
  const provider = createProvider(workspace.root, roots);
  onTestFinished(async () => {
    busy.path = "";
    await provider.close();
    database.close();
    await removeTestWorkspace(workspace.root);
  });
  busy.path = database.walPath;

  const result = await provider.inspect({ path: database.path });
  if (result.ok) throw new Error("Expected a busy WAL rejection");
  expectRetryableBusy(result.error, database.walPath);
  await expectRootsRemoved(roots);

  busy.path = "";
  await expectRetryAfterRelease(provider, database.path, roots);
});

it.runIf(process.platform === "win32")(
  "retries the same database inspection after Windows releases exclusive access",
  async () => {
    const workspace = await createTestWorkspace("rea-sqlite-busy-native-");
    const database = createSqliteDatabaseFixture(workspace.root);
    database.close();
    const roots: string[] = [];
    const provider = createProvider(workspace.root, roots);
    onTestFinished(async () => {
      await provider.close();
      await removeTestWorkspace(workspace.root);
    });
    await withWindowsFilesHeld([database.path], async () => {
      const result = await provider.inspect({ path: database.path });
      if (result.ok) throw new Error("Expected a busy database rejection");
      expectRetryableBusy(result.error, database.path);
      await expectRootsRemoved(roots);
    });
    await expectRetryAfterRelease(provider, database.path, roots);
  },
  20_000,
);
