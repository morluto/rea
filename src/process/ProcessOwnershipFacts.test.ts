import { expect, it, vi } from "vitest";

import type {
  ProcessIdentityObservation,
  ProcessOwnershipFact,
  ProcessOwnershipHost,
  ProcessTableEntry,
  ProcessRunTokenObservation,
  ProcessNativeRelationObservation,
} from "./ProcessOwnership.js";
import { readProcessOwnershipFacts } from "./ProcessOwnershipObservation.js";
import { ProcessOwnershipEvidenceOwner } from "./ProcessOwnershipEvidence.js";

const row: ProcessTableEntry = {
  pid: 42,
  parentPid: 1,
  processGroupId: 42,
  state: "S",
  command: "fixture",
};

const identity = (
  value: string,
  lifecycle: "non-zombie" | "zombie" | "dead" = "non-zombie",
  relation: ProcessNativeRelationObservation = {
    state: "observed",
    parentPid: row.parentPid,
    processGroupId: row.processGroupId,
  },
): ProcessIdentityObservation => ({
  state: "readable",
  identity: value,
  lifecycle: { state: "observed", lifecycle },
  relation,
});

const hostFor = (
  identities: readonly ReadonlyMap<number, ProcessIdentityObservation>[],
  token: ProcessRunTokenObservation = { state: "readable", runId: "run" },
): ProcessOwnershipHost => {
  let identityRead = 0;
  return {
    platform: "linux",
    listProcesses: vi.fn(async () => {
      throw new Error(
        "ownership fact owner must not enumerate the process table",
      );
    }),
    environment: async () => ({}),
    processIdentities: async () => {
      const result = identities[identityRead];
      identityRead += 1;
      return result ?? new Map();
    },
    runTokens: async () => new Map([[row.pid, token]]),
    signalGroup: () => undefined,
  };
};

it("binds owned, missing, and foreign tokens only to the same identity generation", async () => {
  for (const token of [
    { state: "readable", runId: "run" },
    { state: "readable", runId: undefined },
    { state: "readable", runId: "foreign" },
  ] as const) {
    const host = hostFor(
      [
        new Map([[row.pid, identity("start:42")]]),
        new Map([[row.pid, identity("start:42")]]),
      ],
      token,
    );
    const [fact] = await readProcessOwnershipFacts([row], host);
    expect(fact).toMatchObject({
      state: "same-generation",
      token,
      identityBefore: { state: "readable", identity: "start:42" },
      identityAfter: { state: "readable", identity: "start:42" },
    });
  }
});

const listedScope = {
  runId: "run",
  listedRows: 1,
  listedPids: new Set([row.pid]),
  leaderPid: row.pid,
  processGroupIds: new Set([row.processGroupId]),
};

const readGeneration = (
  before: ProcessIdentityObservation,
  after = before,
  runId = "run",
) =>
  readProcessOwnershipFacts(
    [row],
    hostFor([new Map([[row.pid, before]]), new Map([[row.pid, after]])], {
      state: "readable",
      runId,
    }),
  );

const old = identity("start:old");
const nextIdentity = identity("start:new");

const withPreviousCandidate = async (
  applicability: "token-verified" | "identity-unresolved",
) => {
  const owner = new ProcessOwnershipEvidenceOwner();
  const previous = await readGeneration(
    applicability === "token-verified"
      ? old
      : { state: "unavailable", reason: "native identity denied" },
  );
  expect(owner.reconcile(previous, listedScope)).toMatchObject([
    { pid: row.pid, applicability },
  ]);
  return owner;
};

it.each(["none", "token-verified", "identity-unresolved"] as const)(
  "withholds authority from a token-matching replacement until verified (previous candidate: %s)",
  async (previous) => {
    const owner =
      previous === "none"
        ? new ProcessOwnershipEvidenceOwner()
        : await withPreviousCandidate(previous);
    const facts = await readGeneration(old, nextIdentity);
    expect(facts[0]).toMatchObject({
      state: "replaced",
      token: { state: "readable", runId: "run" },
    });
    expect(owner.reconcile(facts, listedScope)).toMatchObject([
      {
        pid: row.pid,
        identity: undefined,
        applicability: "identity-unresolved",
        scopeEvidence: "native-identity-unresolved",
        relation: undefined,
      },
    ]);
    expect(owner.rowsForObservation([])).toEqual([row]);
    expect(owner.coverage).toMatchObject({
      retainedOwned: 0,
      retainedUnresolved: 1,
      uncertainPids: [row.pid],
    });
    expect(
      owner.reconcile(await readGeneration(nextIdentity), listedScope),
    ).toMatchObject([
      { pid: row.pid, identity: "start:new", applicability: "token-verified" },
    ]);
  },
);

it.each(["token-verified", "identity-unresolved"] as const)(
  "retires a %s candidate when its replacement has a foreign token",
  async (applicability) => {
    const owner = await withPreviousCandidate(applicability);
    const foreign = await readGeneration(
      old,
      identity("start:foreign"),
      "foreign",
    );
    expect(owner.reconcile(foreign, listedScope)).toEqual([]);
    expect(owner.rowsForObservation([])).toEqual([]);
    expect(
      new ProcessOwnershipEvidenceOwner().reconcile(foreign, listedScope),
    ).toEqual([]);
  },
);

it.each(["absent", "zombie", "dead"] as const)(
  "settles a token-matching replacement when its final native state is %s",
  async (state) => {
    const owner = await withPreviousCandidate("token-verified");
    const terminalIdentity: ProcessIdentityObservation =
      state === "absent"
        ? { state: "absent", reason: "not-in-snapshot" }
        : identity("start:new", state);
    const replacement = await readGeneration(old, terminalIdentity);
    expect(owner.reconcile(replacement, listedScope)).toEqual([]);
    expect(owner.rowsForObservation([])).toEqual([]);
    expect(
      new ProcessOwnershipEvidenceOwner().reconcile(replacement, listedScope),
    ).toEqual([]);
  },
);

it("keeps omitted identities uncertain and native absence distinct", async () => {
  const omitted = hostFor([new Map(), new Map()]);
  const [uncertain] = await readProcessOwnershipFacts([row], omitted);
  expect(uncertain).toMatchObject({
    state: "unavailable",
    identityBefore: {
      state: "unavailable",
      reason: "process identity was not returned during before observation",
    },
  });

  const absent: ProcessIdentityObservation = {
    state: "absent",
    reason: "not-in-snapshot",
  };
  const absentHost = hostFor([
    new Map([[row.pid, absent]]),
    new Map([[row.pid, absent]]),
  ]);
  const [gone] = await readProcessOwnershipFacts([row], absentHost);
  expect(gone).toMatchObject({
    state: "absent",
    token: { state: "readable", runId: "run" },
  });
  expect(absentHost.listProcesses).not.toHaveBeenCalled();

  const appeared = hostFor([
    new Map([[row.pid, absent]]),
    new Map([[row.pid, identity("start:appeared")]]),
  ]);
  const [replacement] = await readProcessOwnershipFacts([row], appeared);
  expect(replacement?.state).toBe("replaced");
});

it("keeps zombie lifecycle separate from identity and token diagnostics intact", async () => {
  const zombie = hostFor(
    [
      new Map([[row.pid, identity("start:zombie", "zombie")]]),
      new Map([[row.pid, identity("start:zombie", "zombie")]]),
    ],
    { state: "unavailable", reason: "environment denied" },
  );
  const [fact] = await readProcessOwnershipFacts([row], zombie);
  expect(fact).toMatchObject({
    state: "same-generation",
    token: { state: "unavailable", reason: "environment denied" },
  });
  expect(fact?.identityBefore).toEqual(
    expect.objectContaining({
      identity: "start:zombie",
      lifecycle: { state: "observed", lifecycle: "zombie" },
    }),
  );
});

const staleRow = { ...row, pid: 101, parentPid: 100, processGroupId: 100 };
const moved = { state: "observed", parentPid: 1, processGroupId: 102 } as const;

it.each([
  ["before", moved],
  ["during", { state: "observed", parentPid: 100, processGroupId: 100 }],
] as const)(
  "keeps table ancestry and both native relations when membership changes %s the read",
  async (_when, before) => {
    const host = hostFor(
      [before, moved].map(
        (relation) =>
          new Map([
            [
              staleRow.pid,
              identity("start:same", "non-zombie", { ...relation }),
            ],
          ]),
      ),
    );
    const [fact] = await readProcessOwnershipFacts([{ ...staleRow }], host);
    expect(fact?.state).toBe("same-generation");
    expect(fact?.process).toEqual(staleRow);
    expect(fact?.identityBefore).toMatchObject({ relation: before });
    expect(fact?.identityAfter).toMatchObject({ relation: moved });
  },
);

const sameGeneration = (
  id: string,
  process = row,
  token: ProcessRunTokenObservation = { state: "readable", runId: "run" },
): ProcessOwnershipFact => {
  const relation = {
    state: "observed",
    parentPid: process.parentPid,
    processGroupId: process.processGroupId,
  } as const;
  return {
    process,
    state: "same-generation",
    identityBefore: identity(id, "non-zombie", relation),
    token,
    identityAfter: identity(id, "non-zombie", relation),
  };
};

it("retains owned generations across retries after their token becomes unreadable", () => {
  const owner = new ProcessOwnershipEvidenceOwner();
  const owned = sameGeneration("start:owned");
  const scope = { ...listedScope, leaderPid: 1 };
  owner.reconcile([owned], scope);

  const later = {
    ...owned,
    token: { state: "unavailable", reason: "environment denied" },
    identityAfter: identity("start:owned", "non-zombie", {
      state: "observed",
      parentPid: 1,
      processGroupId: 55,
    }),
  } satisfies ProcessOwnershipFact;
  const retained = owner.reconcile([later], {
    ...scope,
    listedRows: 0,
    listedPids: new Set(),
  });

  expect(retained).toMatchObject([
    {
      pid: row.pid,
      identity: "start:owned",
      applicability: "token-verified",
      relation: { parentPid: 1, processGroupId: 55 },
    },
  ]);
  expect(owner.coverage).toMatchObject({
    listedRows: 0,
    retainedOnlyPids: 1,
    retainedOwned: 1,
    processTableCoverage: "unreported-by-host",
  });
});

it("upgrades an identity-unresolved candidate only after a same-generation token match", () => {
  const owner = new ProcessOwnershipEvidenceOwner();
  const unavailable: ProcessIdentityObservation = {
    state: "unavailable",
    reason: "native identity denied",
  };
  const first: ProcessOwnershipFact = {
    process: row,
    state: "unavailable",
    identityBefore: unavailable,
    token: { state: "unavailable", reason: "EPERM" },
    identityAfter: unavailable,
  };
  expect(owner.reconcile([first], listedScope)).toMatchObject([
    {
      pid: row.pid,
      identity: undefined,
      applicability: "identity-unresolved",
    },
  ]);

  const current = sameGeneration("start:current");
  expect(owner.reconcile([current], listedScope)).toMatchObject([
    {
      pid: row.pid,
      identity: "start:current",
      applicability: "token-verified",
      scopeEvidence: "run-token",
    },
  ]);
});

it("lets a successful native absence snapshot retire a token-matching old generation", () => {
  const owner = new ProcessOwnershipEvidenceOwner();
  const owned = sameGeneration("start:owned");
  const scope = { ...listedScope, leaderPid: 1 };
  owner.reconcile([owned], scope);

  const snapshotAbsence: ProcessIdentityObservation = {
    state: "absent",
    reason: "not-in-snapshot",
  };
  const contradictory = {
    ...owned,
    state: "absent" as const,
    identityBefore: snapshotAbsence,
    identityAfter: snapshotAbsence,
  } satisfies ProcessOwnershipFact;

  expect(owner.reconcile([contradictory], scope)).toEqual([]);
  expect(owner.coverage.retainedOwned).toBe(0);
});

it("retains a newly verified replacement generation after retiring the old one", () => {
  const owner = new ProcessOwnershipEvidenceOwner();
  const scope = { ...listedScope, leaderPid: 1 };
  owner.reconcile([sameGeneration("start:old")], scope);

  const replacement = sameGeneration("start:new");
  expect(owner.reconcile([replacement], scope)).toMatchObject([
    {
      pid: row.pid,
      identity: "start:new",
      applicability: "token-verified",
      scopeEvidence: "run-token",
    },
  ]);
});

it("retains only related unresolved rows and retires them on replacement", () => {
  const owner = new ProcessOwnershipEvidenceOwner();
  const candidate: ProcessTableEntry = {
    ...row,
    pid: 77,
    parentPid: 42,
    processGroupId: 55,
  };
  const denied = { state: "unavailable", reason: "permission denied" } as const;
  const unreadable = sameGeneration("start:maybe-owned", candidate, denied);
  const options = {
    ...listedScope,
    listedPids: new Set([candidate.pid]),
  };
  expect(owner.reconcile([unreadable], options)).toMatchObject([
    {
      pid: 77,
      applicability: "related-ownership-unresolved",
      scopeEvidence: "capture-leader-pid",
    },
  ]);

  const reparented = sameGeneration(
    "start:maybe-owned",
    { ...candidate, parentPid: 1, processGroupId: 100 },
    denied,
  );
  expect(
    owner.reconcile([reparented], {
      ...options,
      listedRows: 0,
      listedPids: new Set(),
    }),
  ).toMatchObject([
    {
      pid: 77,
      applicability: "related-ownership-unresolved",
      scopeEvidence: "previously-related-generation",
      relation: { processGroupId: 100 },
    },
  ]);

  const replacement = {
    ...reparented,
    state: "replaced" as const,
    identityAfter: identity("start:replacement"),
  };
  expect(owner.reconcile([replacement], options)).toEqual([]);
});

it("requires a retained owned parent to be present as the same native generation", () => {
  const owner = new ProcessOwnershipEvidenceOwner();
  const parent: ProcessTableEntry = {
    ...row,
    pid: 70,
    parentPid: 1,
    processGroupId: 70,
  };
  const child: ProcessTableEntry = {
    ...row,
    pid: 71,
    parentPid: 70,
    processGroupId: 71,
  };
  const parentFact = sameGeneration("start:parent", parent);
  const options = {
    ...listedScope,
    listedPids: new Set([parent.pid]),
  };
  owner.reconcile([parentFact], options);

  const unreadableChild = sameGeneration("start:child", child, {
    state: "unavailable",
    reason: "permission denied",
  });
  expect(
    owner.reconcile([unreadableChild], {
      ...options,
      listedRows: 1,
      listedPids: new Set([child.pid]),
    }),
  ).toMatchObject([{ pid: parent.pid, applicability: "token-verified" }]);

  const currentParent = {
    ...parentFact,
    token: { state: "unavailable", reason: "permission denied" },
  } satisfies ProcessOwnershipFact;
  expect(
    owner.reconcile([currentParent, unreadableChild], {
      ...options,
      listedRows: 2,
      listedPids: new Set([parent.pid, child.pid]),
    }),
  ).toMatchObject([
    { pid: parent.pid, applicability: "token-verified" },
    {
      pid: child.pid,
      applicability: "related-ownership-unresolved",
      scopeEvidence: "current-token-owned-parent",
    },
  ]);
});

it("does not retain unrelated transient rows and reports table coverage as unknown", () => {
  const owner = new ProcessOwnershipEvidenceOwner();
  const unrelated = sameGeneration(
    "start:unrelated",
    { ...row, pid: 88, processGroupId: 88 },
    { state: "unavailable", reason: "temporary permission error" },
  );
  expect(
    owner.reconcile([unrelated], {
      ...listedScope,
      listedPids: new Set([88]),
    }),
  ).toEqual([]);
  expect(owner.coverage).toMatchObject({
    listedRows: 1,
    examinedPids: 1,
    retainedUnresolved: 0,
    processTableCoverage: "unreported-by-host",
  });
});

it("preserves the caller's cancellation reason after the final identity read", async () => {
  const controller = new AbortController();
  const reason = new Error("caller stopped final identity read");
  let identityRead = 0;
  const host: ProcessOwnershipHost = {
    ...hostFor([]),
    processIdentities: async () => {
      identityRead += 1;
      if (identityRead === 2) controller.abort(reason);
      return new Map([[row.pid, identity("start:42")]]);
    },
  };
  await expect(
    readProcessOwnershipFacts([row], host, controller.signal),
  ).rejects.toMatchObject({
    _tag: "ProcessOwnershipInspectionCancelled",
    reason,
    cause: reason,
  });
});
