import { afterEach, expect, it, vi } from "vitest";
import { stopOwnedDebuggerProcess } from "../../../src/process/ownedDebuggerSession.js";
import {
  createInjectedProcess,
  createRizinCoverageHarness,
} from "./RizinDebugSessionCoverage.fixtures.js";

// Inferior identity is read from Linux /proc. These fixture PIDs are not real
// processes, so the test supplies their start times on every host.
const startTimes = vi.hoisted(() => new Map<string, string>());
vi.mock(
  "../../../src/process/ownedDebuggerSession.js",
  async (importOriginal) => {
    const actual =
      await importOriginal<
        typeof import("../../../src/process/ownedDebuggerSession.js")
      >();
    const readLinuxProcessStartTime = async (pid: string) =>
      startTimes.get(pid) ?? null;
    return {
      ...actual,
      readLinuxProcessStartTime,
      verifyOwnedInferiorsEnded: (
        identities: Parameters<typeof actual.verifyOwnedInferiorsEnded>[0],
      ) =>
        actual.verifyOwnedInferiorsEnded(identities, readLinuxProcessStartTime),
    };
  },
);

const { cleanup, startInjected } = createRizinCoverageHarness();
afterEach(async () => {
  startTimes.clear();
  await cleanup();
});

const IDENTIFIED = "424242";
const UNIDENTIFIED = "424243";

it.skipIf(process.platform === "win32")(
  "keeps inferior disposition unverified after exit when the inferior inventory was incomplete",
  async () => {
    startTimes.set(IDENTIFIED, "1000");
    const injected = createInjectedProcess({
      onWrite: (text, control) => {
        for (const line of text.trimEnd().split("\n")) {
          if (line === "olj")
            control.output(
              JSON.stringify([
                { raised: true, fd: 3, uri: `ptrace://${IDENTIFIED}` },
                {
                  raised: true,
                  fd: 4,
                  uri: `ptrace://${UNIDENTIFIED}`,
                },
              ]) + "\0",
            );
          else if (line.startsWith("!echo "))
            control.output(`${line.slice(6)}\0`);
        }
      },
    });
    const { manager, started } = await startInjected(injected.spawnProcess, {
      stopProcess: stopOwnedDebuggerProcess,
    });
    if (!started.ok) throw started.error;
    const sessionId = started.value.session_id;

    // The second inferior ends before its identity is read, so the inventory
    // stays incomplete with only the first identity recorded.
    const first = await manager.close(sessionId);
    expect(first.ok).toBe(false);
    if (first.ok) return;
    expect(first.error.diagnostics).toMatchObject({
      debugger_cleanup: "detach-failed",
    });

    // The identified inferior then ends and Rizin exits. That one identity
    // ending does not prove the unidentified inferior ended.
    startTimes.set(IDENTIFIED, "2000");
    injected.control.exit();
    const retried = await manager.close(sessionId);
    expect(retried.ok).toBe(false);
    if (retried.ok) return;
    expect(retried.error.cleanupIncomplete).toBe(true);
    expect(retried.error.diagnostics).toMatchObject({
      debugger_cleanup: "inferior-disposition-unverified",
    });
    expect(manager.status(sessionId)).toBeDefined();
  },
);
