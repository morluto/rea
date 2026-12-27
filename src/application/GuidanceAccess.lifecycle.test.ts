import { expect, it, vi } from "vitest";

import { closedAfterTest } from "../../tests/support/closedAfterTest.js";
import {
  controlledCleanup,
  phaseGate,
  settledCause,
} from "../../tests/support/lifecycleHarness.js";
import {
  ArtifactResourceScope,
  ArtifactReaderFailure,
  AnalysisCleanupLease,
} from "../resources/index.js";
import { RegularFileCleanupFailure } from "../filesystem/OwnedRegularFile.js";
import { RetainedRegularFileCleanupFailure } from "../process/RegularFileRead.js";
import { MANAGED_SKILL_FILES } from "./SetupSkill.js";
import {
  readGuidanceSectionWithReader,
  searchGuidanceWithReader,
} from "./GuidanceAccess.js";

const foreignCleanup = () =>
  new ArtifactReaderFailure("unavailable", "unrelated operation", {
    cleanup: { reason: "previous close failed", resources: ["unrelated file"] },
    cleanupLeases: [
      new AnalysisCleanupLease(async () => undefined, ["unrelated file"]),
    ],
  });

it("keeps an earlier cleanup failure opaque when guidance is cancelled before admission", async () => {
  const reason = foreignCleanup();
  const reader = vi.fn(async () => "");
  const resources = closedAfterTest(new ArtifactResourceScope());
  const result = await searchGuidanceWithReader(
    { query: "needle" },
    reader,
    resources,
    AbortSignal.abort(reason),
  );
  expect(reader).not.toHaveBeenCalled();
  if (result.ok) throw new Error("Expected cancellation");
  expect(result.error._tag).toBe("AnalysisCancelledError");
  expect(result.error.cause).toBe(reason);
  expect(result.error.cleanupIncomplete).toBe(false);
  expect(resources.hasPending).toBe(false);
});

const content = (path: string) =>
  path === MANAGED_SKILL_FILES[0] ? "# needle\nInstructions\n" : "# Other\n";

it.each(["search", "read"] as const)(
  "finishes every guide in an admitted %s while shutdown waits",
  async (action) => {
    const resources = new ArtifactResourceScope();

    const secondRead = phaseGate();
    const paths: string[] = [];
    const reader = (path: string, admitted = resources) =>
      admitted.run(async () => {
        paths.push(path);
        if (path === MANAGED_SKILL_FILES[1]) await secondRead.hold();
        return content(path);
      });
    const launched: Promise<unknown>[] = [];
    try {
      const initial = await searchGuidanceWithReader(
        { query: "needle" },
        async (path) => content(path),
        resources,
      );
      if (!initial.ok || initial.value.status !== "matches")
        throw new Error("Expected match");
      const operation =
        action === "search"
          ? searchGuidanceWithReader({ query: "needle" }, reader, resources)
          : readGuidanceSectionWithReader(
              { locator: initial.value.matches[0]?.locator },
              reader,
              resources,
            );
      launched.push(operation);
      await secondRead.reached(operation, "second guidance read");
      let closed = false;
      const closing = resources.close().then(() => {
        closed = true;
      });
      launched.push(closing);
      await Promise.resolve();
      expect(closed).toBe(false);
      secondRead.release();
      expect(await operation).toMatchObject({
        ok: true,
        value: { status: action === "search" ? "matches" : "section" },
      });
      await closing;
      expect(paths).toEqual(MANAGED_SKILL_FILES);
      expect(closed).toBe(true);
      expect(resources.hasPending).toBe(false);
    } finally {
      secondRead.release();
      await Promise.allSettled(launched);
      await resources.close();
    }
  },
);

it.each(["search", "read"] as const)(
  "stops a cancelled %s after the active guide read and permits a retry",
  async (action) => {
    const resources = new ArtifactResourceScope();
    const secondRead = phaseGate();
    const controller = new AbortController();
    const reason = foreignCleanup();
    const paths: string[] = [];
    const initial = await searchGuidanceWithReader(
      { query: "needle" },
      async (path) => content(path),
      resources,
    );
    if (!initial.ok || initial.value.status !== "matches")
      throw new Error("Expected a guide locator");
    const locator = initial.value.matches[0]?.locator;
    const reader = (path: string, child: ArtifactResourceScope) =>
      child.run(async () => {
        paths.push(path);
        if (path === MANAGED_SKILL_FILES[1]) await secondRead.hold();
        return content(path);
      });
    const run = (signal?: AbortSignal) =>
      action === "search"
        ? searchGuidanceWithReader(
            { query: "needle" },
            reader,
            resources,
            signal,
          )
        : readGuidanceSectionWithReader({ locator }, reader, resources, signal);
    const pending = run(controller.signal);
    try {
      await secondRead.reached(pending, "second guidance read");
      controller.abort(reason);
      secondRead.release();
      expect(await pending).toMatchObject({
        ok: false,
        error: {
          _tag: "AnalysisCancelledError",
          operation:
            action === "search" ? "search_guidance" : "read_guidance_section",
          cause: reason,
          cleanupIncomplete: false,
        },
      });
      expect(paths).toEqual(MANAGED_SKILL_FILES.slice(0, 2));
      expect(resources.hasPending).toBe(false);

      paths.length = 0;
      expect(await run()).toMatchObject({
        ok: true,
        value: { status: action === "search" ? "matches" : "section" },
      });
      expect(paths).toEqual(MANAGED_SKILL_FILES);
    } finally {
      secondRead.release();
      await Promise.allSettled([pending]);
      await resources.close();
    }
  },
);

it("reports cancellation after a completed guidance read finishes closing", async () => {
  const resources = new ArtifactResourceScope();
  const finalClose = phaseGate();
  const controller = new AbortController();
  const reason = new Error("cancel while closing the guidance request");
  const pending = searchGuidanceWithReader(
    { query: "needle" },
    async (path, child) => {
      if (path === MANAGED_SKILL_FILES[0]) {
        const close = child.close.bind(child);
        vi.spyOn(child, "close").mockImplementationOnce(async () => {
          await finalClose.hold();
          await close();
        });
      }
      return content(path);
    },
    resources,
    controller.signal,
  );
  try {
    await finalClose.reached(pending, "final guidance close");
    controller.abort(reason);
    finalClose.release();
    expect(await pending).toMatchObject({
      ok: false,
      error: {
        _tag: "AnalysisCancelledError",
        operation: "search_guidance",
        cause: reason,
      },
    });
    expect(resources.hasPending).toBe(false);
  } finally {
    finalClose.release();
    await Promise.allSettled([pending]);
    await resources.close();
  }
});

it("retains a failed child while another admitted request reaches later reads", async () => {
  const resources = new ArtifactResourceScope();
  const overlappingRead = phaseGate();
  const descriptor = controlledCleanup({
    refused: true,
    failure: new Error("close denied"),
  });
  const paths: string[] = [];
  const failure = new RetainedRegularFileCleanupFailure(
    new RegularFileCleanupFailure({
      path: "owned guidance descriptor",
      owner: { close: () => descriptor.close() } as never,
      outcome: { kind: "failed", cause: new Error("read failed") },
      cleanupCause: new Error("close denied"),
    }),
  );
  const launched: Promise<unknown>[] = [];
  try {
    const active = searchGuidanceWithReader(
      { query: "needle" },
      (path, child) =>
        child.run(async () => {
          paths.push(path);
          if (path === MANAGED_SKILL_FILES[1]) await overlappingRead.hold();
          return content(path);
        }),
      resources,
    );
    launched.push(active);
    await overlappingRead.reached(active, "overlapping guidance read");
    const failedRead = new AbortController();
    const failing = searchGuidanceWithReader(
      { query: "needle" },
      async (_path, child) => {
        failedRead.abort("cancel during descriptor close");
        child.retain(failure.cleanupOwner);
        throw failure;
      },
      resources,
      failedRead.signal,
    );
    launched.push(failing);
    const failed = await failing;
    if (failed.ok) throw new Error("Expected cleanup failure");
    expect(failed.error.cleanupResources).toEqual([
      "owned guidance descriptor",
    ]);
    expect(failed.error.cleanupIncomplete).toBe(true);
    const closing = settledCause(resources.close());
    launched.push(closing);
    overlappingRead.release();
    expect(await active).toMatchObject({
      ok: true,
      value: { status: "matches" },
    });
    expect(paths).toEqual(MANAGED_SKILL_FILES);
    expect(await closing).toMatchObject({
      cleanup: { resources: ["owned guidance descriptor"] },
    });
    expect(resources.hasPending).toBe(true);
    expect(failed.error.cleanupIncomplete).toBe(true);
    descriptor.allow();
    await resources.close();
    expect(resources.hasPending).toBe(false);
    expect(failed.error.cleanupIncomplete).toBe(false);
  } finally {
    overlappingRead.release();
    descriptor.allow();
    await Promise.allSettled(launched);
    await resources.close();
  }
});

it("refuses new work after shutdown without reporting a missing bundle", async () => {
  const resources = new ArtifactResourceScope();
  await resources.close();
  let reads = 0;
  await expect(
    searchGuidanceWithReader(
      { query: "needle" },
      async (path) => {
        reads += 1;
        return content(path);
      },
      resources,
    ),
  ).rejects.toMatchObject({ reason: "unavailable" });
  expect(reads).toBe(0);
});
