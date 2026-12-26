import { byPid } from "./ProcessOwnership.fixture.js";
import { expect, it, vi } from "vitest";

import {
  cleanupOwnedProcessGroup,
  verifyNoTokenOwnedProcesses,
  type ProcessIdentityObservation,
  type ProcessOwnershipHost,
  type ProcessTableEntry,
} from "./ProcessOwnership.js";
import { ProcessOwnershipEvidenceOwner } from "./ProcessOwnershipEvidence.js";
import { observeOwnedProcessLineage } from "./ProcessOwnershipObservation.js";

const launcher: ProcessTableEntry = {
  pid: 100,
  parentPid: 1,
  processGroupId: 100,
  state: "S",
  command: "launcher",
};
const child: ProcessTableEntry = {
  ...launcher,
  pid: 101,
  parentPid: 100,
  command: "child",
};
const grandchild: ProcessTableEntry = {
  ...child,
  pid: 102,
  parentPid: 101,
  command: "grandchild",
};

const nativeIdentity = (
  row: ProcessTableEntry,
): Extract<ProcessIdentityObservation, { readonly state: "readable" }> => ({
  state: "readable",
  identity: `start-${String(row.pid)}`,
  lifecycle: { state: "observed", lifecycle: "non-zombie" },
  relation: {
    state: "observed",
    parentPid: row.parentPid,
    processGroupId: row.processGroupId,
  },
});

const relationDenied = (row: ProcessTableEntry) => ({
  ...nativeIdentity(row),
  relation: { state: "unavailable" as const, reason: "relation denied" },
});
const ABSENT = { state: "absent", reason: "not-in-snapshot" } as const;
const IDENTITY_DENIED = {
  state: "unavailable",
  reason: "identity denied",
} as const;
const TOKEN_DENIED = { state: "unavailable", reason: "token denied" } as const;

const identitiesOf =
  (
    table: readonly ProcessTableEntry[],
    observe: (row: ProcessTableEntry) => ProcessIdentityObservation,
  ): NonNullable<ProcessOwnershipHost["processIdentities"]> =>
  async (rows) =>
    new Map(
      rows.map(({ pid }) => {
        const row = table.find((candidate) => candidate.pid === pid);
        if (row === undefined)
          throw new Error(`Unexpected identity read of PID ${String(pid)}`);
        return [pid, observe(row)];
      }),
    );
type RunToken =
  Awaited<
    ReturnType<NonNullable<ProcessOwnershipHost["runTokens"]>>
  > extends ReadonlyMap<number, infer Token>
    ? Token
    : never;
const tokensOf =
  (
    observe: (pid: number) => RunToken,
  ): NonNullable<ProcessOwnershipHost["runTokens"]> =>
  async (rows) =>
    byPid(rows, ({ pid }) => observe(pid));

const ownedRun = (options: { sweepTokenOwnedProcesses?: true } = {}) => {
  const evidenceOwner = new ProcessOwnershipEvidenceOwner();
  return {
    evidenceOwner,
    ownership: {
      runId: "run",
      leaderPid: launcher.pid,
      processGroupId: launcher.processGroupId,
      evidenceOwner,
      ...options,
    },
  };
};

const detachedRunTokens = (
  detached: ProcessTableEntry,
): NonNullable<ProcessOwnershipHost["runTokens"]> =>
  tokensOf((pid) =>
    pid === detached.pid
      ? TOKEN_DENIED
      : {
          state: "readable",
          runId: pid === launcher.pid ? "run" : "foreign",
        },
  );

it.each(
  [false, true].flatMap((native) =>
    ([undefined, "foreign"] as const).map((runId) => ({ native, runId })),
  ),
)(
  "keeps missing ownership distinct from an observed foreign token, native=$native, runId=$runId",
  async ({ native, runId }) => {
    const signalGroup = vi.fn();
    const host: ProcessOwnershipHost = {
      platform: "linux",
      listProcesses: async () => [launcher],
      environment: async () =>
        runId === undefined ? {} : { REA_PROCESS_RUN_ID: runId },
      ...(native
        ? {
            processIdentities: identitiesOf([launcher], (row) =>
              nativeIdentity(row),
            ),
          }
        : {}),
      signalGroup,
    };
    const ownership = {
      runId: "owned",
      leaderPid: launcher.pid,
      processGroupId: launcher.processGroupId,
      expectedParentPid: launcher.parentPid,
      expectedCommand: launcher.command,
    };
    await expect(
      observeOwnedProcessLineage(ownership, host),
    ).resolves.toMatchObject({
      status: "unavailable",
      reason:
        runId === undefined
          ? expect.stringMatching(/REA_PROCESS_RUN_ID.*PID 100.*unverified/iu)
          : expect.stringMatching(/unowned.*PID.reused/iu),
    });
    await expect(
      cleanupOwnedProcessGroup(ownership, host),
    ).resolves.toMatchObject({
      cleaned: false,
    });
    expect(signalGroup).not.toHaveBeenCalled();
  },
);

it.each(
  (["parent", "group", "command"] as const).flatMap((mismatch) =>
    (
      ["foreign", "missing", "unavailable", "identity-unavailable"] as const
    ).map((token) => ({ mismatch, token })),
  ),
)(
  "does not enroll a $token descendant through a launcher with mismatching $mismatch identity",
  async ({ mismatch, token }) => {
    const foreign = { ...child, processGroupId: child.pid };
    const independentlyOwned = {
      ...grandchild,
      parentPid: launcher.pid,
      processGroupId: grandchild.pid,
    };
    const listedLauncher = {
      ...launcher,
      command: mismatch === "command" ? "foreign-launcher" : launcher.command,
    };
    const nativeLauncher = {
      ...listedLauncher,
      parentPid: mismatch === "parent" ? 999 : launcher.parentPid,
      processGroupId: mismatch === "group" ? 999 : launcher.processGroupId,
    };
    const evidenceOwner = new ProcessOwnershipEvidenceOwner();
    const ownership = {
      runId: "run",
      leaderPid: launcher.pid,
      processGroupId: launcher.processGroupId,
      expectedParentPid: launcher.parentPid,
      expectedCommand: launcher.command,
      sweepTokenOwnedProcesses: true as const,
      evidenceOwner,
    };
    let observing = true;
    const signalGroup = vi.fn();
    const host: ProcessOwnershipHost = {
      listProcesses: async () =>
        observing
          ? [listedLauncher, foreign, independentlyOwned]
          : [{ ...foreign, parentPid: 1 }],
      environment: async () => ({}),
      runTokens: tokensOf((pid) =>
        observing &&
        pid === foreign.pid &&
        (token === "unavailable" || token === "identity-unavailable")
          ? TOKEN_DENIED
          : {
              state: "readable",
              runId:
                pid === independentlyOwned.pid
                  ? ownership.runId
                  : observing && pid === foreign.pid && token === "missing"
                    ? undefined
                    : "foreign",
            },
      ),
      processIdentities: async (rows) =>
        new Map(
          rows.map(({ pid }): [number, ProcessIdentityObservation] => {
            const row = [
              nativeLauncher,
              observing ? foreign : { ...foreign, parentPid: 1 },
              independentlyOwned,
            ].find((candidate) => candidate.pid === pid)!;
            if (!observing && row.pid !== foreign.pid) return [row.pid, ABSENT];
            if (
              observing &&
              row.pid === foreign.pid &&
              token === "identity-unavailable"
            )
              return [row.pid, IDENTITY_DENIED];
            return [
              row.pid,
              nativeIdentity(row.pid === launcher.pid ? nativeLauncher : row),
            ];
          }),
        ),
      signalGroup,
    };

    await expect(
      observeOwnedProcessLineage(ownership, host),
    ).resolves.toMatchObject({ status: "unavailable" });
    const retained = evidenceOwner.candidates;
    observing = false;

    await expect(cleanupOwnedProcessGroup(ownership, host)).resolves.toEqual({
      cleaned: true,
      signaled: false,
    });
    expect(retained).toEqual([
      expect.objectContaining({
        pid: independentlyOwned.pid,
        applicability: "token-verified",
      }),
    ]);
    expect(evidenceOwner.candidates).toEqual([]);
    expect(signalGroup).not.toHaveBeenCalled();
  },
);

it("preserves independently token-owned ancestry when the launcher identity mismatches", async () => {
  const ownedParent = { ...child, processGroupId: child.pid };
  const unreadableChild = { ...grandchild, processGroupId: grandchild.pid };
  const foreignLauncher = { ...launcher, command: "foreign-launcher" };
  const evidenceOwner = new ProcessOwnershipEvidenceOwner();
  const host: ProcessOwnershipHost = {
    listProcesses: async () => [foreignLauncher, ownedParent, unreadableChild],
    environment: async () => ({}),
    runTokens: tokensOf((pid) =>
      pid === unreadableChild.pid
        ? TOKEN_DENIED
        : {
            state: "readable",
            runId: pid === ownedParent.pid ? "run" : "foreign",
          },
    ),
    processIdentities: identitiesOf(
      [foreignLauncher, ownedParent, unreadableChild],
      (row) => nativeIdentity(row),
    ),
    signalGroup: vi.fn(),
  };

  await expect(
    observeOwnedProcessLineage(
      {
        runId: "run",
        leaderPid: launcher.pid,
        processGroupId: launcher.processGroupId,
        expectedCommand: launcher.command,
        evidenceOwner,
      },
      host,
    ),
  ).resolves.toMatchObject({ status: "unavailable" });
  expect(evidenceOwner.candidates).toEqual([
    expect.objectContaining({
      pid: ownedParent.pid,
      applicability: "token-verified",
    }),
    expect.objectContaining({
      pid: unreadableChild.pid,
      applicability: "related-ownership-unresolved",
      scopeEvidence: "current-token-owned-parent",
    }),
  ]);
});

it.each(["parent", "group"] as const)(
  "preserves observed scope when the same launcher changes its %s during validation",
  async (mismatch) => {
    const detached = { ...child, processGroupId: child.pid };
    const evidenceOwner = new ProcessOwnershipEvidenceOwner();
    let identityReads = 0;
    const host: ProcessOwnershipHost = {
      listProcesses: async () => [launcher, detached],
      environment: async () => ({}),
      runTokens: tokensOf((pid) =>
        pid === detached.pid
          ? TOKEN_DENIED
          : { state: "readable", runId: "foreign" },
      ),
      processIdentities: async (rows) => {
        identityReads += 1;
        return identitiesOf([launcher, detached], (row) =>
          nativeIdentity(
            row.pid === launcher.pid && identityReads > 1
              ? {
                  ...row,
                  parentPid: mismatch === "parent" ? 999 : row.parentPid,
                  processGroupId:
                    mismatch === "group" ? 999 : row.processGroupId,
                }
              : row,
          ),
        )(rows);
      },
      signalGroup: vi.fn(),
    };

    await expect(
      observeOwnedProcessLineage(
        {
          runId: "run",
          leaderPid: launcher.pid,
          processGroupId: launcher.processGroupId,
          expectedParentPid: launcher.parentPid,
          evidenceOwner,
        },
        host,
      ),
    ).resolves.toMatchObject({ status: "unavailable" });
    expect(evidenceOwner.candidates).toContainEqual(
      expect.objectContaining({
        pid: detached.pid,
        applicability: "related-ownership-unresolved",
        scopeEvidence: "capture-leader-pid",
      }),
    );
  },
);

it.each([
  { missing: "identity", token: "matching" },
  { missing: "relation", token: "matching" },
  { missing: "relation", token: "unavailable" },
  { missing: "relation", token: "foreign" },
] as const)(
  "retains descendants with an unreadable native $missing and $token token through table omission",
  async ({ missing, token }) => {
    const { evidenceOwner, ownership } = ownedRun({
      sweepTokenOwnedProcesses: true,
    });
    let phase: "observing" | "omitted" | "exited" = "observing";
    const identityReads: number[][] = [];
    const signalGroup = vi.fn();
    const host: ProcessOwnershipHost = {
      listProcesses: async () =>
        phase === "observing" ? [launcher, child, grandchild] : [],
      environment: async () => ({ REA_PROCESS_RUN_ID: ownership.runId }),
      runTokens: tokensOf((pid) =>
        pid === child.pid && token === "unavailable"
          ? TOKEN_DENIED
          : {
              state: "readable",
              runId:
                pid === child.pid && token === "foreign"
                  ? "foreign"
                  : ownership.runId,
            },
      ),
      processIdentities: async (rows) => {
        identityReads.push(rows.map(({ pid }) => pid));
        return identitiesOf([launcher, child, grandchild], (row) => {
          if (
            phase === "exited" ||
            (phase === "omitted" && row.pid !== child.pid)
          )
            return ABSENT;
          if (row.pid !== child.pid) return nativeIdentity(row);
          if (missing === "identity") return IDENTITY_DENIED;
          return relationDenied(row);
        })(rows);
      },
      signalGroup,
    };

    await expect(
      observeOwnedProcessLineage(ownership, host),
    ).resolves.toMatchObject({
      status: "unavailable",
    });
    expect(evidenceOwner.candidates).toEqual(
      expect.arrayContaining([
        expect.objectContaining({ pid: child.pid }),
        expect.objectContaining({
          pid: grandchild.pid,
          applicability: "token-verified",
        }),
      ]),
    );
    if (token !== "matching")
      expect(evidenceOwner.candidates).toContainEqual(
        expect.objectContaining({
          pid: child.pid,
          identity: "start-101",
          applicability: "related-ownership-unresolved",
          scopeEvidence: "unverified-table-relation",
        }),
      );

    phase = "omitted";
    identityReads.length = 0;
    await expect(
      cleanupOwnedProcessGroup(ownership, host),
    ).resolves.toMatchObject({
      cleaned: false,
      failures: [
        expect.objectContaining({
          pid: child.pid,
          reason:
            token === "unavailable"
              ? "environment-unreadable"
              : token === "foreign"
                ? "run-token-mismatch"
                : "process-identity-unavailable",
        }),
      ],
    });
    expect(identityReads.flat()).toContain(child.pid);
    expect(evidenceOwner.candidates).toHaveLength(1);

    phase = "exited";
    await expect(cleanupOwnedProcessGroup(ownership, host)).resolves.toEqual({
      cleaned: true,
      signaled: false,
    });
    expect(evidenceOwner.candidates).toEqual([]);
    expect(signalGroup).not.toHaveBeenCalled();
  },
);

it("retains a live native descendant behind an exited table ancestor", async () => {
  const { evidenceOwner, ownership } = ownedRun();
  const tokenReads: number[] = [];
  const host: ProcessOwnershipHost = {
    listProcesses: async () => [launcher, child, grandchild],
    environment: async (pid) => {
      tokenReads.push(pid);
      return { REA_PROCESS_RUN_ID: "run" };
    },
    processIdentities: identitiesOf([launcher, child, grandchild], (row) =>
      row.pid === child.pid ? ABSENT : nativeIdentity(row),
    ),
    signalGroup: vi.fn(),
  };

  await expect(
    observeOwnedProcessLineage(ownership, host),
  ).resolves.toMatchObject({ status: "unavailable" });
  expect(tokenReads).toContain(grandchild.pid);
  expect(evidenceOwner.candidates).toContainEqual(
    expect.objectContaining({
      pid: grandchild.pid,
      applicability: "token-verified",
    }),
  );
  expect(evidenceOwner.candidates.map(({ pid }) => pid)).not.toContain(
    child.pid,
  );
});

it.each(["unavailable-relation", "absent"] as const)(
  "retains detached unreadable descendants through an ancestor with %s native facts",
  async (ancestor) => {
    const { evidenceOwner, ownership } = ownedRun();
    const detached = { ...grandchild, processGroupId: grandchild.pid };
    let omitted = false;
    const host: ProcessOwnershipHost = {
      listProcesses: async () => (omitted ? [] : [launcher, child, detached]),
      environment: async () => ({}),
      runTokens: tokensOf((pid) =>
        pid === launcher.pid
          ? { state: "readable", runId: "run" }
          : TOKEN_DENIED,
      ),
      processIdentities: identitiesOf([launcher, child, detached], (row) =>
        (omitted && row.pid === launcher.pid) ||
        (ancestor === "absent" && row.pid === child.pid)
          ? ABSENT
          : row.pid === child.pid
            ? relationDenied(row)
            : nativeIdentity(row),
      ),
      signalGroup: vi.fn(),
    };

    await expect(
      observeOwnedProcessLineage(ownership, host),
    ).resolves.toMatchObject({ status: "unavailable" });
    expect(evidenceOwner.candidates).toContainEqual(
      expect.objectContaining({
        pid: grandchild.pid,
        identity: "start-102",
        applicability: "related-ownership-unresolved",
        scopeEvidence: "unverified-table-relation",
      }),
    );

    omitted = true;
    await expect(
      verifyNoTokenOwnedProcesses("run", host, [], ownership),
    ).resolves.toMatchObject({
      cleaned: false,
      failures: expect.arrayContaining([
        expect.objectContaining({
          pid: grandchild.pid,
          reason: "environment-unreadable",
        }),
      ]),
    });
    expect(host.signalGroup).not.toHaveBeenCalled();
  },
);

it("retains a verified child before rejecting an unreadable launcher identity", async () => {
  const { evidenceOwner, ownership } = ownedRun();
  const host: ProcessOwnershipHost = {
    listProcesses: async () => [launcher, child],
    environment: async () => ({ REA_PROCESS_RUN_ID: "run" }),
    processIdentities: identitiesOf([launcher, child], (row) =>
      row.pid === launcher.pid ? IDENTITY_DENIED : nativeIdentity(row),
    ),
    signalGroup: vi.fn(),
  };

  await expect(
    observeOwnedProcessLineage(ownership, host),
  ).resolves.toMatchObject({ status: "unavailable" });
  expect(evidenceOwner.candidates).toEqual(
    expect.arrayContaining([
      expect.objectContaining({
        pid: launcher.pid,
        applicability: "identity-unresolved",
      }),
      expect.objectContaining({
        pid: child.pid,
        applicability: "token-verified",
      }),
    ]),
  );
});

it("uses a readable native relation to exclude a stale table descendant", async () => {
  const { evidenceOwner, ownership } = ownedRun();
  const tokenReads: number[] = [];
  const host: ProcessOwnershipHost = {
    listProcesses: async () => [launcher, child],
    environment: async (pid) => {
      tokenReads.push(pid);
      return { REA_PROCESS_RUN_ID: pid === launcher.pid ? "run" : "foreign" };
    },
    processIdentities: identitiesOf([launcher, child], (row) =>
      nativeIdentity(
        row.pid === child.pid
          ? { ...row, parentPid: 1, processGroupId: 200 }
          : row,
      ),
    ),
    signalGroup: vi.fn(),
  };

  await expect(
    observeOwnedProcessLineage(ownership, host),
  ).resolves.toMatchObject({
    status: "verified",
    lineage: { descendants: [] },
  });
  expect(tokenReads).toEqual([launcher.pid]);
  expect(evidenceOwner.candidates.map(({ pid }) => pid)).toEqual([
    launcher.pid,
  ]);
});

it("does not retain table scope after a native relation resolves as unrelated", async () => {
  const { evidenceOwner, ownership } = ownedRun();
  let identityReads = 0;
  const host: ProcessOwnershipHost = {
    listProcesses: async () => [launcher, child],
    environment: async (pid) => ({
      REA_PROCESS_RUN_ID: pid === launcher.pid ? "run" : "foreign",
    }),
    processIdentities: async (rows) => {
      identityReads += 1;
      return identitiesOf([launcher, child], (row) =>
        row.pid !== child.pid
          ? nativeIdentity(row)
          : identityReads === 1
            ? relationDenied(row)
            : nativeIdentity({ ...row, parentPid: 1, processGroupId: 200 }),
      )(rows);
    },
    signalGroup: vi.fn(),
  };

  await expect(
    observeOwnedProcessLineage(ownership, host),
  ).resolves.toMatchObject({ status: "unavailable" });
  expect(evidenceOwner.candidates.map(({ pid }) => pid)).toEqual([
    launcher.pid,
  ]);
});

it.each(["none", "unresolved", "known"] as const)(
  "retires a relation-unreadable descendant replaced during observation (prior identity: %s)",
  async (previous) => {
    const replacement = { ...child, parentPid: 1, processGroupId: 200 };
    const { evidenceOwner, ownership } = ownedRun({
      sweepTokenOwnedProcesses: true,
    });
    let phase: "retaining" | "replacing" | "cleanup" =
      previous === "none" ? "replacing" : "retaining";
    let identityReads = 0;
    const signalGroup = vi.fn();
    const host: ProcessOwnershipHost = {
      listProcesses: async () =>
        phase === "cleanup" ? [replacement] : [launcher, child],
      environment: async (pid) => ({
        REA_PROCESS_RUN_ID: pid === launcher.pid ? "run" : "foreign",
      }),
      processIdentities: async (rows) => {
        identityReads += 1;
        return identitiesOf([launcher, child], (row) => {
          if (row.pid === launcher.pid)
            return phase === "cleanup" ? ABSENT : nativeIdentity(row);
          if (phase === "retaining" && previous === "unresolved")
            return IDENTITY_DENIED;
          if (
            phase === "retaining" ||
            (phase === "replacing" && identityReads === 1)
          )
            return relationDenied(row);
          return {
            ...nativeIdentity(replacement),
            identity: "replacement-101",
          };
        })(rows);
      },
      signalGroup,
    };

    if (previous !== "none") {
      await observeOwnedProcessLineage(ownership, host);
      expect(evidenceOwner.candidates).toContainEqual(
        expect.objectContaining({
          pid: child.pid,
          identity: previous === "known" ? "start-101" : undefined,
        }),
      );
      phase = "replacing";
      identityReads = 0;
    }
    const lineage = await observeOwnedProcessLineage(ownership, host);
    const retained = evidenceOwner.candidates;
    phase = "cleanup";

    await expect(cleanupOwnedProcessGroup(ownership, host)).resolves.toEqual({
      cleaned: true,
      signaled: false,
    });
    expect(lineage.status).toBe("unavailable");
    expect(retained.map(({ pid }) => pid)).not.toContain(child.pid);
    expect(evidenceOwner.candidates).toEqual([]);
    expect(signalGroup).not.toHaveBeenCalled();
  },
);

it.each(["replaced", "relation-unavailable-replaced", "unavailable"] as const)(
  "retains an omitted descendant when its ancestor's generation is %s",
  async (ancestorGeneration) => {
    const { evidenceOwner, ownership } = ownedRun({
      sweepTokenOwnedProcesses: true,
    });
    const detached = { ...grandchild, processGroupId: grandchild.pid };
    let phase: "observing" | "omitted" | "exited" = "observing";
    let identityReads = 0;
    const signalGroup = vi.fn();
    const host: ProcessOwnershipHost = {
      listProcesses: async () =>
        phase === "observing" ? [launcher, child, detached] : [],
      environment: async () => ({}),
      runTokens: detachedRunTokens(detached),
      processIdentities: async (rows) => {
        identityReads += 1;
        return identitiesOf([launcher, child, detached], (row) => {
          const replacedAncestor =
            row.pid === child.pid && ancestorGeneration !== "unavailable";
          if (
            !replacedAncestor &&
            (phase === "exited" ||
              (phase === "omitted" && row.pid !== detached.pid))
          )
            return ABSENT;
          if (row.pid !== child.pid) return nativeIdentity(row);
          if (identityReads === 1)
            return ancestorGeneration === "unavailable"
              ? IDENTITY_DENIED
              : ancestorGeneration === "relation-unavailable-replaced"
                ? relationDenied(row)
                : nativeIdentity(row);
          return {
            ...nativeIdentity({
              ...row,
              parentPid: 1,
              processGroupId: 200,
            }),
            identity: "replacement-101",
          };
        })(rows);
      },
      signalGroup,
    };

    const lineage = await observeOwnedProcessLineage(ownership, host);
    const retained = evidenceOwner.candidates;
    phase = "omitted";
    await expect(
      cleanupOwnedProcessGroup(ownership, host),
    ).resolves.toMatchObject({
      cleaned: false,
      failures: [
        expect.objectContaining({
          pid: detached.pid,
          reason: "environment-unreadable",
        }),
      ],
    });
    expect(lineage.status).toBe("unavailable");
    expect(retained).toContainEqual(
      expect.objectContaining({
        pid: detached.pid,
        identity: "start-102",
        applicability: "related-ownership-unresolved",
        scopeEvidence: "unverified-table-relation",
      }),
    );
    if (ancestorGeneration !== "unavailable")
      expect(retained.map(({ pid }) => pid)).not.toContain(child.pid);

    phase = "exited";
    await expect(cleanupOwnedProcessGroup(ownership, host)).resolves.toEqual({
      cleaned: true,
      signaled: false,
    });
    expect(evidenceOwner.candidates).toEqual([]);
    expect(signalGroup).not.toHaveBeenCalled();
  },
);

const exitedIdentity = (
  row: ProcessTableEntry,
  exit: "absent" | "zombie" | "dead",
): ProcessIdentityObservation =>
  exit === "absent"
    ? ABSENT
    : {
        ...nativeIdentity(row),
        lifecycle: { state: "observed", lifecycle: exit },
      };

it("keeps an exiting descendant whose termination cannot be confirmed", async () => {
  const { evidenceOwner, ownership } = ownedRun({
    sweepTokenOwnedProcesses: true,
  });
  let omitted = false;
  let identityReads = 0;
  const signalGroup = vi.fn();
  const host: ProcessOwnershipHost = {
    listProcesses: async () => (omitted ? [] : [launcher, child]),
    environment: async () => ({ REA_PROCESS_RUN_ID: "run" }),
    processIdentities: async (rows) => {
      identityReads += 1;
      return identitiesOf([launcher, child], (row) =>
        row.pid === launcher.pid
          ? omitted
            ? ABSENT
            : nativeIdentity(row)
          : identityReads === 1
            ? {
                ...nativeIdentity(row),
                lifecycle: { state: "observed", lifecycle: "exiting" },
              }
            : IDENTITY_DENIED,
      )(rows);
    },
    signalGroup,
  };

  await expect(
    observeOwnedProcessLineage(ownership, host),
  ).resolves.toMatchObject({
    status: "unavailable",
  });
  omitted = true;
  await expect(
    cleanupOwnedProcessGroup(ownership, host),
  ).resolves.toMatchObject({
    cleaned: false,
    failures: [
      expect.objectContaining({
        pid: child.pid,
        reason: "process-identity-unavailable",
      }),
    ],
  });
  expect(evidenceOwner.candidates).toEqual([
    expect.objectContaining({ pid: child.pid, identity: undefined }),
  ]);
  expect(signalGroup).not.toHaveBeenCalled();
});

it.each(
  (["absent", "zombie", "dead"] as const).flatMap((exit) =>
    (
      [
        { target: "launcher", retained: false, reparented: false },
        { target: "launcher", retained: true, reparented: false },
        { target: "descendant", retained: false, reparented: false },
        { target: "descendant", retained: true, reparented: false },
        { target: "descendant", retained: true, reparented: true },
      ] as const
    ).map((scenario) => ({ ...scenario, exit })),
  ),
)(
  "does not retain a reused PID after native $exit of a $target (previously retained: $retained, reparented: $reparented)",
  async ({ target, retained, reparented, exit }) => {
    const stale = target === "launcher" ? launcher : child;
    const replacement = { ...stale, parentPid: 1, processGroupId: 200 };
    const { evidenceOwner, ownership } = ownedRun({
      sweepTokenOwnedProcesses: true,
    });
    let phase: "unavailable" | "absent" | "reused" = retained
      ? "unavailable"
      : "absent";
    let identityReads = 0;
    const tokenReads: number[] = [];
    const signalGroup = vi.fn();
    const host: ProcessOwnershipHost = {
      listProcesses: async () =>
        phase === "reused"
          ? []
          : [launcher, phase === "absent" && reparented ? replacement : child],
      environment: async (pid) => {
        tokenReads.push(pid);
        return { REA_PROCESS_RUN_ID: pid === stale.pid ? "foreign" : "run" };
      },
      processIdentities: async (rows) => {
        identityReads += 1;
        return identitiesOf([launcher, child], (row) => {
          if (row.pid !== stale.pid)
            return phase === "reused" ? ABSENT : nativeIdentity(row);
          if (phase === "unavailable") return IDENTITY_DENIED;
          if (phase === "absent" && identityReads === 1)
            return exitedIdentity(row, exit);
          return { ...nativeIdentity(replacement), identity: "replacement" };
        })(rows);
      },
      signalGroup,
    };

    if (retained) {
      await observeOwnedProcessLineage(ownership, host);
      expect(evidenceOwner.candidates).toContainEqual(
        expect.objectContaining({ pid: stale.pid, identity: undefined }),
      );
      phase = "absent";
      identityReads = 0;
      tokenReads.length = 0;
    }
    const lineage = await observeOwnedProcessLineage(ownership, host);
    const retainedAfterAbsence = evidenceOwner.candidates;
    const tokenReadsAfterAbsence = [...tokenReads];
    phase = "reused";

    await expect(cleanupOwnedProcessGroup(ownership, host)).resolves.toEqual({
      cleaned: true,
      signaled: false,
    });
    expect(retainedAfterAbsence.map(({ pid }) => pid)).not.toContain(stale.pid);
    expect(tokenReadsAfterAbsence).not.toContain(stale.pid);
    expect(lineage.status).toBe(
      target === "launcher" ? "unavailable" : "verified",
    );
    expect(evidenceOwner.candidates).toEqual([]);
    expect(signalGroup).not.toHaveBeenCalled();
  },
);

it.each(["absent", "zombie", "dead"] as const)(
  "retains an omitted descendant through a native %s ancestor whose PID is reused",
  async (exit) => {
    const detached = { ...grandchild, processGroupId: grandchild.pid };
    const replacement = { ...child, parentPid: 1, processGroupId: 200 };
    const { evidenceOwner, ownership } = ownedRun({
      sweepTokenOwnedProcesses: true,
    });
    let phase: "observing" | "omitted" | "exited" = "observing";
    let identityReads = 0;
    const signalGroup = vi.fn();
    const host: ProcessOwnershipHost = {
      listProcesses: async () =>
        phase === "observing" ? [launcher, child, detached] : [replacement],
      environment: async () => ({}),
      runTokens: detachedRunTokens(detached),
      processIdentities: async (rows) => {
        identityReads += 1;
        return identitiesOf([launcher, child, detached], (row) => {
          if (row.pid === child.pid)
            return identityReads === 1
              ? exitedIdentity(row, exit)
              : {
                  ...nativeIdentity(replacement),
                  identity: "replacement",
                };
          if (
            phase === "exited" ||
            (phase === "omitted" && row.pid === launcher.pid)
          )
            return ABSENT;
          return nativeIdentity(row);
        })(rows);
      },
      signalGroup,
    };

    await expect(
      observeOwnedProcessLineage(ownership, host),
    ).resolves.toMatchObject({
      status: "unavailable",
    });
    const retained = evidenceOwner.candidates;
    phase = "omitted";
    await expect(
      cleanupOwnedProcessGroup(ownership, host),
    ).resolves.toMatchObject({
      cleaned: false,
      failures: [
        expect.objectContaining({
          pid: detached.pid,
          reason: "environment-unreadable",
        }),
      ],
    });
    expect(retained).toContainEqual(
      expect.objectContaining({
        pid: detached.pid,
        identity: "start-102",
        applicability: "related-ownership-unresolved",
        scopeEvidence: "unverified-table-relation",
      }),
    );
    expect(retained.map(({ pid }) => pid)).not.toContain(child.pid);

    phase = "exited";
    await expect(cleanupOwnedProcessGroup(ownership, host)).resolves.toEqual({
      cleaned: true,
      signaled: false,
    });
    expect(evidenceOwner.candidates).toEqual([]);
    expect(signalGroup).not.toHaveBeenCalled();
  },
);
