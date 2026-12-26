import { expect, it } from "vitest";
import { writeFile } from "node:fs/promises";
import { join } from "node:path";
import { elf } from "../../domain/binaryTarget.fixture.js";
import { createFixtureProviderIdentity } from "../../../tests/fixtures/analysisExecution.js";
import { createTestBinarySession } from "../../../tests/fixtures/binarySession.js";
import { createTestTempDirectory } from "../../../tests/fixtures/temporaryDirectory.js";
import {
  AnalysisCancelledError,
  AnalysisOutputError,
} from "../../domain/analysisErrorCore.js";
import { projectAnalysisError } from "../../domain/analysisErrorProjection.js";
import { createAnalysisProfile } from "../../domain/analysisProfile.js";
import {
  analysisSnapshotSchema,
  snapshotBinding,
  snapshotTarget,
} from "../../domain/analysisSnapshot.js";
import { createEvidenceBundle } from "../../domain/evidenceBundle.js";
import { AnalysisSnapshotMismatchError } from "../../domain/evidenceErrors.js";
import { ProviderCleanupError } from "../../domain/providerCleanupError.js";
import { err, ok } from "../../domain/result.js";
import { createAnalysisExecution } from "../../ports/AnalysisProvider.js";
import { AnalysisProviderRegistry } from "./AnalysisProviderRegistry.js";
import { BinarySession } from "./BinarySession.js";
import { binaryTargetSummary } from "./BinaryTargetSummary.js";
import {
  SessionProviderRouter,
  type SessionProviderRoute,
} from "./SessionProviderRouter.js";
import { releaseOwnedCleanup } from "../../../tests/support/cleanupRelease.js";

it.each([false, true])(
  "refreshes state published by close on alias switch (incoming fails: %s)",
  async (failIncoming) => {
    const directory = await createTestTempDirectory("rea-published-profile-");
    const first = join(directory, "first.elf"),
      alias = join(directory, "alias.elf");
    await writeFile(first, elf(2, 1, 62));
    await writeFile(alias, elf(2, 1, 62));
    const identity = createFixtureProviderIdentity();
    let generation = 0,
      dirty = false;
    const starts: number[] = [];
    const failure = new AnalysisOutputError(
      "health",
      "Incoming target refused",
    );
    const session = createTestBinarySession(
      (_target, profile) => ({
        execute: async () => {
          const selected = profile?.parameters.generation;
          starts.push(Number(selected));
          if (selected !== generation)
            return err(
              new AnalysisOutputError("health", "Stale published profile"),
            );
          return ok(createAnalysisExecution(null, identity));
        },
        close: async () => {
          if (dirty) {
            generation++;
            dirty = false;
          }
          return ok(null);
        },
      }),
      {
        resolveAnalysisProfile: async (target) =>
          failIncoming && generation > 0 && target.path === alias
            ? err(failure)
            : ok({
                profile: createAnalysisProfile(identity, { generation }),
                refreshAfterRetirement: true,
              }),
      },
    );
    try {
      expect((await session.open(first)).ok).toBe(true);
      expect((await session.execute("list_strings", {})).ok).toBe(true);
      dirty = true;
      const switched = await session.open(alias);
      if (failIncoming) {
        expect(switched.ok).toBe(false);
        expect(session.activeTarget()?.path).toBe(first);
      } else {
        expect(switched.ok).toBe(true);
        expect(session.activeTarget()?.path).toBe(alias);
      }
      expect(session.analysisProfile()?.parameters.generation).toBe(1);
      expect(await session.status()).toMatchObject({
        analysis_provider_binding: {
          selection_source: "auto-single-candidate",
        },
        analysis_provider_candidates: [
          { selected: true, selection_source: "auto-single-candidate" },
        ],
      });
      expect((await session.execute("list_strings", {})).ok).toBe(true);
      expect(starts).toEqual([0, 1]);
    } finally {
      expect((await session.close()).ok).toBe(true);
    }
  },
);

const identity = {
  id: "restoration-test",
  name: "Restoration test",
  version: "1",
};
const switchFailure = new AnalysisOutputError(
  "health",
  "Selected target could not start",
);
const restorationFailure = new AnalysisOutputError(
  "health",
  "Previous target could not restart",
);
const closeFailure = (resource: string) =>
  new ProviderCleanupError(identity.id, [resource], { reason: "close failed" });

const started = async () => ok(createAnalysisExecution(null, identity));
const closed = async () => ok(null);
const healthyClient = () => ({ execute: started, close: closed });

const routeTo = (
  fixture: string,
  createClient: SessionProviderRoute["createClient"],
): SessionProviderRoute => ({
  identity,
  capabilities: new Map(),
  profile: createAnalysisProfile(identity, { fixture }),
  binding: null,
  selection: undefined,
  createClient,
});

const restorationSession = async () => {
  const session = new BinarySession(
    SessionProviderRouter.selectable(new AnalysisProviderRegistry([]), []),
  );
  const target = await session.resolveTarget(process.execPath);
  if (!target.ok) throw target.error;
  return {
    session,
    target: target.value,
    open: (route: SessionProviderRoute, options?: { signal: AbortSignal }) =>
      session.openResolvedTarget({ target: target.value, route }, options),
  };
};

it("reports the previous selection after a failed switch restores its provider", async () => {
  const { session, open, target } = await restorationSession();
  let previousStarts = 0;
  let previousCloses = 0;
  let failedCloses = 0;
  const route = routeTo("original", () => {
    previousStarts += 1;
    return {
      execute: started,
      close: async () => {
        previousCloses += 1;
        return ok(null);
      },
    };
  });
  try {
    expect((await open(route)).ok).toBe(true);
    const result = await open(
      routeTo("selected", () => ({
        execute: async () => err(switchFailure),
        close: async () => {
          failedCloses += 1;
          return ok(null);
        },
      })),
    );
    if (result.ok) throw new Error("Expected failed switch");
    expect(result.error).toBe(switchFailure);
    expect(result.targetAtCompletion).toEqual(binaryTargetSummary(target));
    expect(session.activeTarget()).toEqual(target);
    expect({ previousStarts, previousCloses, failedCloses }).toEqual({
      previousStarts: 2,
      previousCloses: 1,
      failedCloses: 1,
    });
    expect((await session.close()).ok).toBe(true);
    expect(result.targetAtCompletion).toEqual(binaryTargetSummary(target));
  } finally {
    await session.close();
  }
});

it.each([
  { cancelled: false, cleanupFails: false },
  { cancelled: true, cleanupFails: false },
  { cancelled: false, cleanupFails: true },
  { cancelled: true, cleanupFails: true },
])(
  "retains failed restoration after switch cancellation=$cancelled, cleanup failure=$cleanupFails",
  async ({ cancelled, cleanupFails }) => {
    const { session, open, target } = await restorationSession();
    const controller = new AbortController();
    const cleanupFailure = closeFailure("restored-client");
    let created = 0;
    let restorationCloseCalls = 0;
    const route = routeTo("original", () => {
      const restoring = created++ > 0;
      return {
        execute: async () =>
          restoring
            ? err(restorationFailure)
            : ok(createAnalysisExecution(null, identity)),
        close: async () => {
          if (!restoring) {
            if (cancelled) controller.abort("cancel switch");
            return ok(null);
          }
          restorationCloseCalls += 1;
          if (cleanupFails && restorationCloseCalls === 1)
            return err(cleanupFailure);
          releaseOwnedCleanup(cleanupFailure);
          return ok(null);
        },
      };
    });
    try {
      expect((await open(route)).ok).toBe(true);
      expect(session.activeTarget()).toEqual(target);
      const result = await open(
        routeTo("selected", () => ({
          execute: async () => err(switchFailure),
          close: closed,
        })),
        { signal: controller.signal },
      );
      expect(result.ok).toBe(false);
      if (result.ok) return;
      expect(result.targetAtCompletion).toBeNull();
      expect(result.providerIdAtCompletion).toBeNull();
      expect(result.selection).toEqual({ kind: "none" });
      expect(session.activeTarget()).toBeUndefined();
      expect(await session.status()).toMatchObject({
        open: false,
        cleanup_pending: cleanupFails,
      });
      expect(projectAnalysisError(result.error)).toMatchObject({
        code: cleanupFails
          ? "cleanup_incomplete"
          : cancelled
            ? "cancelled"
            : "unreadable_output",
      });
      expect((await session.close()).ok).toBe(true);
      expect(restorationCloseCalls).toBe(cleanupFails ? 2 : 1);
      expect(result.targetAtCompletion).toBeNull();
      expect(await session.status()).toMatchObject({
        open: false,
        cleanup_pending: false,
      });
      expect(projectAnalysisError(result.error).code).toBe(
        cancelled ? "cancelled" : "unreadable_output",
      );
      expect(result.selection).toEqual({ kind: "none" });
      expect(projectAnalysisError(result.error)).toMatchObject({
        details: {
          diagnostics: {
            restoration_error: projectAnalysisError(restorationFailure),
          },
        },
      });
      if (cancelled) {
        const primary = result.error.cleanupPrimary ?? result.error;
        expect(primary).toBeInstanceOf(AnalysisCancelledError);
      } else {
        expect(result.error.cleanupPrimary ?? result.error).toBe(switchFailure);
      }
    } finally {
      await session.close();
    }
  },
);

it("opens another target after a failed switch cannot restore the previous one", async () => {
  const { session, open, target } = await restorationSession();
  let created = 0;
  const route = routeTo("original", () => {
    const restoring = created++ > 0;
    return {
      execute: async () =>
        restoring
          ? err(restorationFailure)
          : ok(createAnalysisExecution(null, identity)),
      close: closed,
    };
  });
  try {
    expect((await open(route)).ok).toBe(true);
    const failed = await open(
      routeTo("selected", () => ({
        execute: async () => err(switchFailure),
        close: closed,
      })),
    );
    expect(failed.ok).toBe(false);
    if (failed.ok) return;
    expect(session.activeTarget()).toBeUndefined();
    expect(failed.error.cleanupPrimary ?? failed.error).toBe(switchFailure);
    const recovered = await open(routeTo("recovered", healthyClient));
    expect(
      recovered.ok ? "opened" : projectAnalysisError(recovered.error).code,
    ).toBe("opened");
    expect(session.activeTarget()).toEqual(target);
    expect(session.analysisProfile()?.parameters.fixture).toBe("recovered");
  } finally {
    await session.close();
  }
});

it("keeps an imported snapshot when the first open fails and its cleanup fails", async () => {
  const { session, open, target } = await restorationSession();
  const profile = createAnalysisProfile(identity, { fixture: "imported" });
  const cleanupFailure = closeFailure("first-client");
  let closes = 0;
  const route = routeTo("imported", () => ({
    execute: async () => err(new AnalysisOutputError("health", "Open failed")),
    close: async () => {
      closes += 1;
      if (closes === 1) return err(cleanupFailure);
      releaseOwnedCleanup(cleanupFailure);
      return ok(null);
    },
  }));
  try {
    expect(
      session.importAnalysisSnapshot(
        analysisSnapshotSchema.parse({
          target: snapshotTarget(target),
          binding: snapshotBinding(profile),
          entries: [],
          workflow_entries: [],
          evidence_bundle: createEvidenceBundle([]),
        }),
      ).ok,
    ).toBe(true);
    const failed = await open(route);
    expect(failed.ok).toBe(false);
    if (failed.ok) return;
    expect(session.activeTarget()).toBeUndefined();
    const other = await open(routeTo("other", route.createClient));
    expect(other.ok).toBe(false);
    if (other.ok) return;
    expect(other.error).toBeInstanceOf(AnalysisSnapshotMismatchError);
  } finally {
    await session.close();
  }
});

it("opens another profile after a failed switch whose cleanup later succeeds", async () => {
  const { session, open } = await restorationSession();
  const cleanupFailure = closeFailure("incoming-client");
  let incomingCloses = 0;
  const route = routeTo("original", healthyClient);
  try {
    expect((await open(route)).ok).toBe(true);
    const failed = await open(
      routeTo("selected", () => ({
        execute: async () => err(switchFailure),
        close: async () => {
          incomingCloses += 1;
          if (incomingCloses < 3) return err(cleanupFailure);
          releaseOwnedCleanup(cleanupFailure);
          return ok(null);
        },
      })),
    );
    expect(failed.ok).toBe(false);
    if (failed.ok) return;
    expect(session.activeTarget()).toBeUndefined();
    const blocked = await open(routeTo("recovered", healthyClient));
    expect(blocked.ok).toBe(false);
    if (blocked.ok) return;
    expect(projectAnalysisError(blocked.error).code).toBe("cleanup_incomplete");
    expect(session.activeTarget()).toBeUndefined();
    const recovered = await open(routeTo("recovered", healthyClient));
    expect(
      recovered.ok ? "opened" : projectAnalysisError(recovered.error).code,
    ).toBe("opened");
    expect(session.analysisProfile()?.parameters.fixture).toBe("recovered");
  } finally {
    await session.close();
  }
});
