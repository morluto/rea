import assert from "node:assert/strict";
import { lstat, mkdir, readFile, rename, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { setTimeout } from "node:timers/promises";
import { cleanupOwnedProcessGroup } from "../../dist/process/ProcessOwnership.js";
import { observeOwnedProcessGroups } from "../../dist/process/ProcessOwnershipObservation.js";

export const describeError = (error) => ({
  name: error?.name ?? "Error",
  message: error?.message ?? String(error),
  ...(error?.stack ? { stack: error.stack } : {}),
});

export async function attemptAll(actions) {
  const failures = [];
  for (const [name, action] of actions) {
    try {
      await action();
    } catch (error) {
      failures.push({ action: name, ...describeError(error) });
    }
  }
  return failures;
}

function attemptId(value) {
  if (typeof value !== "string" || !/^[a-z0-9][a-z0-9-]*$/u.test(value))
    throw new Error("Invalid HTTP/3 verification attempt ID");
  return value;
}

async function latest(root, report) {
  const temporary = join(root, `.verification-${attemptId(report.run_id)}.tmp`);
  await writeFile(temporary, JSON.stringify(report, null, 2), { flag: "wx" });
  await rename(temporary, join(root, "verification-latest.json"));
}

async function withLatestLock(root, action) {
  const database = new DatabaseSync(join(root, ".verification-lock.sqlite"));
  try {
    for (;;) {
      try {
        database.exec("BEGIN EXCLUSIVE");
        break;
      } catch (error) {
        if (
          error.code !== "ERR_SQLITE_ERROR" ||
          (error.errcode !== 5 && error.errcode !== 6)
        )
          throw error;
        await setTimeout(10);
      }
    }
    return await action();
  } finally {
    database.close();
  }
}

export async function prepareAttempt(root, inspectExisting, run) {
  const runId = attemptId(run.run_id);
  if (!inspectExisting) await mkdir(root, { mode: 0o700 });
  const attempts = join(root, "verifications");
  await mkdir(attempts, { recursive: true, mode: 0o700 });
  if (!(await lstat(attempts)).isDirectory())
    throw new Error("HTTP/3 verifications must use a local directory");
  const directory = join(attempts, runId);
  await mkdir(directory, { mode: 0o700 });
  await withLatestLock(root, async () => {
    try {
      await rename(
        join(root, "verification.json"),
        join(directory, "legacy-verification.json"),
      );
    } catch (error) {
      if (error.code !== "ENOENT") throw error;
    }
    await latest(root, {
      run_id: runId,
      status: "running",
      started_at: new Date().toISOString(),
      directory,
    });
  });
  return { directory, captureRoot: join(root, "captures") };
}

export async function publishAttempt(root, directory, report) {
  await writeFile(
    join(directory, "result.json"),
    JSON.stringify(report, null, 2),
    { flag: "wx" },
  );
  if (report.status === "passed")
    await writeFile(
      join(directory, "verification.json"),
      JSON.stringify(report, null, 2),
      { flag: "wx" },
    );
  await withLatestLock(root, async () => {
    const current = JSON.parse(
      await readFile(join(root, "verification-latest.json"), "utf8"),
    );
    if (current.run_id !== report.run_id) return;
    await latest(root, {
      run_id: report.run_id,
      status: report.status,
      directory,
      finished_at: report.finished_at,
    });
  });
}

export async function finishProducerGroups(captureRoot, runId) {
  let leases;
  try {
    leases = (await readFile(join(captureRoot, "process-groups.jsonl"), "utf8"))
      .trim()
      .split("\n")
      .filter(Boolean)
      .map(JSON.parse);
  } catch (error) {
    if (error.code === "ENOENT") return { groups: [], observation: [] };
    throw error;
  }
  for (const lease of leases) assert.equal(lease.runId, runId);
  const failures = await attemptAll(
    leases.map((lease) => [
      `producer-group-${lease.processGroupId}`,
      async () => {
        const result = await cleanupOwnedProcessGroup(lease);
        assert.equal(result.cleaned, true, JSON.stringify(result));
      },
    ]),
  );
  const observation = [
    ...(await observeOwnedProcessGroups(
      runId,
      leases.map((lease) => lease.processGroupId),
    )),
  ];
  return { groups: leases, failures, observation };
}
