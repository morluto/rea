import { spawn } from "node:child_process";
import { randomUUID } from "node:crypto";

import { expect, it } from "vitest";

import { cleanupOwnedProcessGroup } from "../../../src/process/ProcessOwnership.js";
import { ProcessOwnershipEvidenceOwner } from "../../../src/process/ProcessOwnershipEvidence.js";
import { createSystemProcessOwnershipHost } from "../../../src/process/ProcessOwnershipObservation.js";
import { processGroupHasStopped } from "../../support/process/observePosixProcess.js";
import { waitForDetachedProviderChild } from "../../fixtures/providerProcess.js";

const descendantSource = `
setInterval(() => {}, 1000);
process.stdout.write('ready\\n');
`;

const leaderSource = `
const { spawn } = require('node:child_process');
const child = spawn(process.execPath, ['-e', ${JSON.stringify(descendantSource)}], {
  stdio: ['ignore', 'pipe', 'inherit'],
});
child.once('error', () => process.exit(1));
child.stdout.once('data', () => {
  process.stdout.write('ready:' + child.pid + '\\n');
});
setInterval(() => {}, 1000);
`;

it.skipIf(process.platform !== "linux")(
  "cleans a Termux-identified process group through the Linux ownership path",
  async () => {
    const termux = createSystemProcessOwnershipHost("android", {
      ...process.env,
      TERMUX_VERSION: "0.118.3",
      PREFIX: "/data/data/com.termux/files/usr",
    });
    expect(termux.platform).toBe("linux");
    await termux.prepare?.();
    const captureBaseline = await termux.captureBaseline?.();
    const runId = randomUUID();
    const leader = spawn(process.execPath, ["-e", leaderSource], {
      detached: true,
      env: { ...process.env, REA_PROCESS_RUN_ID: runId },
      stdio: ["ignore", "pipe", "inherit"],
    });
    const leaderExited = new Promise<NodeJS.Signals | null>(
      (resolve, reject) => {
        leader.once("exit", (_code, signal) => resolve(signal));
        leader.once("error", reject);
      },
    );
    try {
      if (leader.pid === undefined) throw new Error("Expected a leader PID");
      const descendantPid = await waitForDetachedProviderChild(leader);
      const rows = await termux.listProcesses();
      expect(rows.find(({ pid }) => pid === descendantPid)).toMatchObject({
        parentPid: leader.pid,
        processGroupId: leader.pid,
      });
      expect((await termux.environment(descendantPid)).REA_PROCESS_RUN_ID).toBe(
        runId,
      );
      expect(
        (await termux.processIdentities?.([{ pid: descendantPid }]))?.get(
          descendantPid,
        ),
      ).toMatchObject({ state: "readable" });

      const ownership = {
        runId,
        leaderPid: leader.pid,
        processGroupId: leader.pid,
        expectedParentPid: process.pid,
        sweepTokenOwnedProcesses: true as const,
        evidenceOwner: new ProcessOwnershipEvidenceOwner(),
        ...(captureBaseline === undefined ? {} : { captureBaseline }),
      };
      await expect(
        cleanupOwnedProcessGroup(ownership, termux),
      ).resolves.toMatchObject({ cleaned: true, signaled: true });
      expect(await leaderExited).not.toBeNull();
      await expect
        .poll(() => processGroupHasStopped(leader.pid ?? 0))
        .toBe(true);
      expect(ownership.evidenceOwner.candidates).toEqual([]);
    } finally {
      if (
        leader.pid !== undefined &&
        !(await processGroupHasStopped(leader.pid))
      )
        process.kill(-leader.pid, "SIGKILL");
      await termux.close?.();
    }
  },
);
