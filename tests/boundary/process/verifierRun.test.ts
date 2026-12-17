import { mkdtemp, rm, stat } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { afterEach, describe, expect, it } from "vitest";

import {
  assertVerifierCleanupComplete,
  completeVerifierCommandCleanup,
  createVerifierPhaseTimings,
  finalizeVerifierFixtureRun,
} from "../../../scripts/lib/verifier-run.mjs";
import { VerifierFixture } from "../../../scripts/lib/verifier-fixture.mjs";

it("requires verified empty lineage before claiming verifier cleanup", () => {
  expect(() =>
    assertVerifierCleanupComplete({
      status: "unavailable",
      observed_at: "2026-10-14T00:00:00.000Z",
      launcher_pid: 100,
      launcher_parent_pid: 1,
      process_group_id: null,
      reason: "snapshot unavailable",
    }),
  ).toThrow("Verifier cleanup could not be verified: snapshot unavailable");

  expect(() =>
    assertVerifierCleanupComplete({
      status: "verified",
      observed_at: "2026-10-14T00:00:00.000Z",
      launcher_pid: 100,
      launcher_parent_pid: 1,
      process_group_id: 100,
      descendants: [{ pid: 101, parent_pid: 100, process_group_id: 100 }],
    }),
  ).toThrow("Owned descendants survived verifier cleanup");

  expect(() =>
    assertVerifierCleanupComplete({
      status: "verified",
      observed_at: "2026-10-14T00:00:00.000Z",
      launcher_pid: 100,
      launcher_parent_pid: 1,
      process_group_id: 100,
      descendants: [],
    }),
  ).not.toThrow();
});

it("retains elapsed phase timings when a failed phase is followed by cleanup", () => {
  let now = 100;
  const timings = createVerifierPhaseTimings(() => now);

  timings.begin("pack");
  now += 1200.2;
  timings.begin("install");
  now += 327.8;
  timings.finish("failed");
  now += 10;
  timings.begin("cleanup");
  now += 15;
  timings.finish();

  expect(timings.snapshot()).toEqual([
    { phase: "pack", duration_ms: 1200, status: "completed" },
    { phase: "install", duration_ms: 328, status: "failed" },
    { phase: "cleanup", duration_ms: 15, status: "completed" },
  ]);
});
describe("command-owned verifier completion", () => {
  const scratch: string[] = [];
  const rootAt = async () => {
    const path = await mkdtemp(join(tmpdir(), "rea-verifier-run-test-"));
    scratch.push(path);
    return new VerifierFixture({
      path,
      close: () => rm(path, { recursive: true, force: true }),
    });
  };
  const exists = (path: string) =>
    stat(path).then(
      () => true,
      () => false,
    );
  const absentLauncherRun = {
    run_id: "11111111-1111-4111-8111-111111111111",
    verifier_pid: 2147483646,
    parent_pid: process.ppid,
  };

  afterEach(async () => {
    for (const path of scratch.splice(0))
      await rm(path, { recursive: true, force: true });
  });

  it("accepts the command owner's confirmed close as cleanup evidence on Windows", async () => {
    const fixture = await rootAt();
    let closed = 0;
    const completed = await completeVerifierCommandCleanup(
      {
        run: absentLauncherRun,
        workspaceFixture: fixture,
        closeCommands: async () => {
          closed += 1;
        },
        primaryFailure: undefined,
        label: "test",
        platform: "win32",
      },
      async (verified) => verified,
    );
    expect(closed).toBe(1);
    expect(completed.process_lineage).toMatchObject({ status: "unavailable" });
  });

  it("still fails on Windows when the command owner cannot confirm its close", async () => {
    const fixture = await rootAt();
    await expect(
      completeVerifierCommandCleanup(
        {
          run: absentLauncherRun,
          workspaceFixture: fixture,
          closeCommands: async () => {
            throw new Error("job object survived");
          },
          primaryFailure: undefined,
          label: "test",
          platform: "win32",
        },
        async (verified) => verified,
      ),
    ).rejects.toThrow(
      "test command cleanup failed; retained diagnostic workspace",
    );
  });

  it("requires verified lineage off Windows and retains the workspace when it is unverified", async () => {
    const fixture = await rootAt();
    let completedCallback = false;
    await expect(
      completeVerifierCommandCleanup(
        {
          run: absentLauncherRun,
          workspaceFixture: fixture,
          closeCommands: async () => undefined,
          primaryFailure: undefined,
          label: "test",
          platform: "linux",
        },
        async (verified) => {
          completedCallback = true;
          return verified;
        },
      ),
    ).rejects.toThrow(
      `Cleanup unverified; retained diagnostic workspace: ${fixture.path}`,
    );
    expect(completedCallback).toBe(false);
    await expect(fixture.release()).rejects.toThrow("Verifier cleanup failed");
    expect(await exists(fixture.path)).toBe(true);
  });
});

describe("finalizeVerifierFixtureRun companion roots", () => {
  const scratch: string[] = [];
  const rootAt = async () => {
    const path = await mkdtemp(join(tmpdir(), "rea-verifier-companion-test-"));
    scratch.push(path);
    return new VerifierFixture({
      path,
      close: () => rm(path, { recursive: true, force: true }),
    });
  };
  const exists = (path: string) =>
    stat(path).then(
      () => true,
      () => false,
    );
  const expectRetained = async (fixture: VerifierFixture) => {
    await expect(fixture.release()).rejects.toThrow("Verifier cleanup failed");
    expect(await exists(fixture.path)).toBe(true);
  };
  const absentLauncherRun = {
    run_id: "22222222-2222-4222-8222-222222222222",
    verifier_pid: 2147483646,
    parent_pid: process.ppid,
  };

  afterEach(async () => {
    for (const path of scratch.splice(0))
      await rm(path, { recursive: true, force: true });
  });

  it("releases the input root after a confirmed success", async () => {
    const primary = await rootAt();
    const companion = await rootAt();
    const completed = await finalizeVerifierFixtureRun({
      run: absentLauncherRun,
      workspaceFixture: primary,
      companionFixtures: [companion],
      closeCommands: async () => undefined,
      primaryFailure: undefined,
      label: "test",
      platform: "win32",
    });
    expect(completed.process_lineage).toMatchObject({ status: "unavailable" });
    expect(await exists(primary.path)).toBe(false);
    expect(await exists(companion.path)).toBe(false);
  });

  it("retains and names the input root when the run fails", async () => {
    const primary = await rootAt();
    const companion = await rootAt();
    await expect(
      finalizeVerifierFixtureRun({
        run: absentLauncherRun,
        workspaceFixture: primary,
        companionFixtures: [companion],
        closeCommands: async () => undefined,
        primaryFailure: new Error("case 3 failed"),
        label: "test",
        platform: "win32",
      }),
    ).rejects.toThrow(
      `test verification did not finish; retained companion workspace: ${companion.path}`,
    );
    await expectRetained(companion);
  });

  it("retains and names the input root when lineage stays unverified", async () => {
    const primary = await rootAt();
    const companion = await rootAt();
    await expect(
      finalizeVerifierFixtureRun({
        run: absentLauncherRun,
        workspaceFixture: primary,
        companionFixtures: [companion],
        closeCommands: async () => undefined,
        primaryFailure: undefined,
        label: "test",
        platform: "linux",
      }),
    ).rejects.toThrow(`retained companion workspace: ${companion.path}`);
    await expectRetained(companion);
  });
});
