import { describe, expect, it, vi } from "vitest";
import type {
  ProcessIdentityObservation,
  ProcessOwnershipHost,
  ProcessTableEntry,
} from "../ProcessOwnership.js";
import { observeOwnedProcessGroups } from "../ProcessOwnershipObservation.js";
import { ProcessOwnershipEvidenceOwner } from "../ProcessOwnershipEvidence.js";
import {
  observeSettlement,
  ProcessCaptureResourceScope,
} from "./ProcessCaptureLifecycle.js";
import { cleanupOwnedProcessGroup } from "../ProcessOwnership.js";
import { byPid, processRow } from "../ProcessOwnership.fixture.js";

const runId = "capture-run";
const root: ProcessTableEntry = processRow(100, 1, 100, "capture-root");
const helper: ProcessTableEntry = processRow(101, 100, 100, "capture-helper");

describe("capture ownership evidence lifetime", () => {
  it("retains a same-generation helper that moves groups before its token is withheld", async () => {
    const owner = new ProcessOwnershipEvidenceOwner();
    let helperMoved = false;
    let rootAlive = true;
    let helperIdentity = "start-101";
    const processRows = (): readonly ProcessTableEntry[] => [
      ...(rootAlive ? [root] : []),
      helperMoved ? { ...helper, parentPid: 1, processGroupId: 200 } : helper,
    ];
    const host: ProcessOwnershipHost = {
      listProcesses: async () => processRows(),
      environment: async () => ({}),
      processIdentities: async (members) =>
        byPid(members, ({ pid }): ProcessIdentityObservation => {
          if (!rootAlive && pid === root.pid)
            return {
              state: "absent",
              reason: "not-found-in-caller-pid-namespace",
            };
          const moved = pid === helper.pid && helperMoved;
          return {
            state: "readable",
            identity: pid === helper.pid ? helperIdentity : "start-100",
            relation: {
              state: "observed",
              parentPid: pid === root.pid || moved ? 1 : 100,
              processGroupId: moved ? 200 : 100,
            },
          };
        }),
      runTokens: async (members) =>
        byPid(members, ({ pid }) =>
          pid === helper.pid && helperMoved
            ? {
                state: "unavailable" as const,
                reason: "platform_binary_environment_withheld",
              }
            : { state: "readable" as const, runId },
        ),
      signalGroup: vi.fn(),
    };

    await expect(
      observeSettlement({
        runId,
        processGroupIds: [100],
        ownershipEvidence: owner,
        settleMs: 0,
        platform: "linux",
        ownershipHost: host,
      }),
    ).resolves.toMatchObject({ state: "alive_at_deadline" });
    expect(owner.candidates.map(({ pid }) => pid)).toEqual([100, 101]);

    helperMoved = true;
    await observeOwnedProcessGroups(runId, [100], host, undefined, owner);

    expect(owner.candidates).toContainEqual(
      expect.objectContaining({
        pid: 101,
        identity: "start-101",
        applicability: "token-verified",
        relation: {
          state: "observed",
          parentPid: 1,
          processGroupId: 200,
        },
        token: {
          state: "unavailable",
          reason: "platform_binary_environment_withheld",
        },
      }),
    );

    rootAlive = false;
    const resources = new ProcessCaptureResourceScope();
    const removeTemporaryRoot = vi.fn(async () => undefined);
    const cleanup = await resources.release({
      timers: new Set(),
      terminal: { pid: 100 },
      renderer: undefined,
      runId,
      temporaryRoot: "authored-root",
      ownershipEvidence: owner,
      host: {
        platform: "linux",
        cleanupProcessGroup: (ownership) =>
          cleanupOwnedProcessGroup(ownership, host),
        removeTemporaryRoot,
      },
    });
    expect(cleanup.report.owned_process_group).toMatchObject({
      state: "unverified",
    });
    expect(cleanup.report.temporary_root).toMatchObject({
      state: "unverified",
    });
    expect(removeTemporaryRoot).not.toHaveBeenCalled();
    expect(host.signalGroup).not.toHaveBeenCalled();

    helperIdentity = "replacement-101";
    await observeOwnedProcessGroups(runId, [100], host, undefined, owner);
    expect(owner.candidates).toEqual([]);
    await resources.close();
    expect(host.signalGroup).not.toHaveBeenCalled();
    expect(removeTemporaryRoot).toHaveBeenCalledExactlyOnceWith(
      "authored-root",
    );
  });
});

it.each([
  "absent",
  "absent-after-unavailable",
  "zombie",
  "unavailable",
] as const)(
  "classifies a stale process row with %s identity evidence",
  async (native) => {
    const row = processRow(321, 1, 321, "completed child");
    const observation: ProcessIdentityObservation =
      native === "absent" || native === "absent-after-unavailable"
        ? { state: "absent", reason: "not-in-snapshot" }
        : native === "zombie"
          ? {
              state: "readable",
              identity: "fixture-start",
              lifecycle: { state: "observed", lifecycle: "zombie" },
              relation: {
                state: "observed",
                parentPid: row.parentPid,
                processGroupId: row.processGroupId,
              },
            }
          : { state: "unavailable", reason: "native identity unavailable" };
    let identityReads = 0;
    const signalGroup = vi.fn();
    const host: ProcessOwnershipHost = {
      listProcesses: async () => [row],
      processIdentities: async (rows) => {
        identityReads += 1;
        return byPid(rows, () =>
          native === "absent-after-unavailable" && identityReads === 1
            ? {
                state: "unavailable" as const,
                reason: "initial native read unavailable",
              }
            : observation,
        );
      },
      runTokens: async (rows) =>
        byPid(rows, () => ({
          state: "unavailable" as const,
          reason: "completed child has no token",
        })),
      environment: async () => ({}),
      signalGroup,
    };
    const settled = await observeSettlement({
      runId: "inert-run",
      processGroupIds: [row.processGroupId],
      ownershipEvidence: new ProcessOwnershipEvidenceOwner(),
      settleMs: 100,
      platform: "darwin",
      ownershipHost: host,
    });
    expect(settled.state).toBe(
      native === "unavailable" ? "unverifiable" : "quiesced",
    );
    expect(signalGroup).not.toHaveBeenCalled();
  },
);
