import { AnalysisCancelledError } from "../domain/analysisErrorCore.js";
import { expect, it } from "vitest";

import { ProviderCleanupError } from "../domain/providerCleanupError.js";
import {
  AnalysisCleanupLease,
  AnalysisCleanupLeaseGroup,
} from "./AnalysisCleanupLease.js";

it.each(["before release", "after release"])(
  "resolves its originating error bound %s without erasing the cause",
  async (binding) => {
    const cause = new Error("first close failed");
    const error = new ProviderCleanupError(
      "fixture",
      ["owned resource"],
      { reason: cause.message },
      { cause },
    );
    let releases = 0;
    const lease = new AnalysisCleanupLease(async () => {
      releases += 1;
    });
    if (binding === "before release") lease.bindCleanupError(error);
    await lease.release();
    if (binding === "after release") lease.bindCleanupError(error);
    expect(error.hasCleanupOwner).toBe(true);
    expect(error.cleanupIncomplete).toBe(false);
    expect(error.cleanupResources).toEqual(["owned resource"]);
    expect(error.cause).toBe(cause);
    await lease.release();
    expect(releases).toBe(1);
  },
);

it("lets errors read a group's release instead of having it pushed to them", async () => {
  const error = new ProviderCleanupError("fixture", ["owned resource"], {});
  const lease = new AnalysisCleanupLease(
    async () => undefined,
    ["owned resource"],
  );
  const group = new AnalysisCleanupLeaseGroup(error, [lease]);
  expect(group.cleanupReleased).toBe(false);
  await lease.release();
  expect(group.cleanupReleased).toBe(true);
  // A dependency bound after the release, before any read, cannot reopen it.
  error.bindCleanupDependencies([
    new ProviderCleanupError("fixture", ["later"], {}),
  ]);
  expect(error.cleanupIncomplete).toBe(false);
});

it("deduplicates owners and accounts for owners already released at binding time", async () => {
  const error = new ProviderCleanupError("fixture", ["owned resource"], {});
  const alreadyReleased = new AnalysisCleanupLease(async () => undefined);
  const pending = new AnalysisCleanupLease(async () => undefined);
  await alreadyReleased.release();

  new AnalysisCleanupLeaseGroup(error, [alreadyReleased, pending, pending]);
  expect(error.cleanupIncomplete).toBe(true);
  await pending.release();
  expect(error.cleanupIncomplete).toBe(false);
});

it("does not resolve a cleanup group without exact owners", () => {
  const error = new ProviderCleanupError("fixture", ["unknown owner"], {});
  new AnalysisCleanupLeaseGroup(error, []);
  expect(error.cleanupIncomplete).toBe(true);
});

it("keeps every live error unresolved until their shared lease confirms release", async () => {
  const firstCause = new Error("first admission retry failed");
  const secondCause = new Error("second admission retry failed");
  const firstError = new ProviderCleanupError(
    "fixture",
    ["owned resource"],
    {},
    { cause: firstCause },
  );
  const secondError = new ProviderCleanupError(
    "fixture",
    ["owned resource"],
    {},
    { cause: secondCause },
  );
  const closeFailure = new Error("close still denied");
  let denied = true;
  const lease = new AnalysisCleanupLease(async () => {
    if (denied) throw closeFailure;
  });
  lease.bindCleanupError(firstError);
  lease.bindCleanupError(secondError);

  await expect(lease.release()).rejects.toBe(closeFailure);
  expect(firstError.cleanupIncomplete).toBe(true);
  expect(secondError.cleanupIncomplete).toBe(true);

  denied = false;
  await lease.release();
  expect(firstError.cleanupIncomplete).toBe(false);
  expect(secondError.cleanupIncomplete).toBe(false);
  expect(firstError.cause).toBe(firstCause);
  expect(secondError.cause).toBe(secondCause);
});

it("keeps explicit unknown labels separate from an absent owner label", () => {
  const unknown = AnalysisCleanupLease.forCloseOwner(
    {
      close: async () => {},
      get cleanupResources() {
        return undefined;
      },
    },
    "display-only",
  );
  const absent = AnalysisCleanupLease.forCloseOwner(
    { close: async () => {} },
    "owned-path",
  );
  expect(unknown.asCloseOwner().cleanupResources).toBeUndefined();
  expect(absent.asCloseOwner().cleanupResources).toEqual(["owned-path"]);
});

it.each([false, true])(
  "preserves unknown resource labels in pending lease groups (known peer: %s)",
  (knownPeer) => {
    const unknown = new AnalysisCleanupLease(async () => {});
    const error = new ProviderCleanupError("fixture", [], {});
    const peers = knownPeer
      ? [new AnalysisCleanupLease(async () => {}, ["known"]), unknown]
      : [unknown];
    const group = new AnalysisCleanupLeaseGroup(error, peers);
    expect(group.cleanupResources).toBeUndefined();
  },
);

it("shares an in-flight release and permits one new attempt after failure", async () => {
  const pending: ((failure?: Error) => void)[] = [];
  let attempts = 0;
  const lease = new AnalysisCleanupLease(() => {
    attempts++;
    return new Promise<void>((resolve, reject) => {
      pending.push((failure) =>
        failure === undefined ? resolve() : reject(failure),
      );
    });
  }, ["owned control"]);
  const owner = lease.asCloseOwner();
  try {
    const first = owner.close();
    const shared = lease.release();
    const rejected = Promise.allSettled([first, shared]);
    await Promise.resolve();
    expect(attempts).toBe(1);
    const failure = new Error("controlled release failure");
    pending[0]!(failure);
    for (const outcome of await rejected)
      expect(outcome).toEqual({ status: "rejected", reason: failure });
    expect(owner.cleanupResources).toEqual(["owned control"]);
    expect(lease.released).toBe(false);
    const retry = owner.close();
    const sharedRetry = lease.release();
    await Promise.resolve();
    expect(attempts).toBe(2);
    pending[1]!();
    await Promise.all([retry, sharedRetry]);
    expect(lease.released).toBe(true);
    expect(owner.cleanupResources).toEqual([]);
    await owner.close();
    expect(attempts).toBe(2);
  } finally {
    for (const settle of pending) settle();
  }
});

it("preserves a producer's live attribution when binding direct completion", async () => {
  const error = new ProviderCleanupError("fixture", ["initial resource"], {});
  let resources = ["first resource", "second resource"];
  error.bindCleanupResourceOwner({
    get cleanupResources() {
      return resources;
    },
  });
  const lease = new AnalysisCleanupLease(async () => {
    resources = [];
  });
  lease.bindCleanupError(error);
  expect(error.hasCleanupOwner).toBe(true);
  expect(error.cleanupResources).toEqual(["first resource", "second resource"]);
  resources = ["second resource"];
  expect(error.cleanupResources).toEqual(["second resource"]);
  await lease.release();
  expect(error.cleanupIncomplete).toBe(false);
  expect(error.cleanupResources).toEqual([]);
});

it("takes a single live reading per lease and keeps unknown attribution until release", async () => {
  let reads = 0;
  const owner = new AnalysisCleanupLease(async () => {}, {
    get cleanupResources() {
      reads++;
      return reads === 1 ? ["workspace", "workspace"] : undefined;
    },
  });
  const other = new AnalysisCleanupLease(async () => {}, ["log"]);
  const group = new AnalysisCleanupLeaseGroup(
    new AnalysisCancelledError("read"),
    [owner, other],
  );
  expect(group.cleanupResources).toEqual(["workspace", "log"]);
  expect(group.cleanupResources).toBeUndefined();
  await owner.release();
  expect(group.cleanupResources).toEqual(["log"]);
  expect(group.cleanupReleased).toBe(false);
  await other.release();
  expect(group.cleanupReleased).toBe(true);
});
