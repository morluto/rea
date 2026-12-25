import { access, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { expect, it, vi } from "vitest";

import { withEvmVerifierCli } from "../../../scripts/lib/evm-verifier-cancellation.mjs";
import { VerifierFixture } from "../../../scripts/lib/verifier-fixture.mjs";
import type { ProviderProcessSupervisor } from "../../../src/process/ProviderProcess.js";

it.skipIf(process.platform === "win32")(
  "retains the Solidity fixture until CLI cleanup can be confirmed",
  async () => {
    const fixture = await VerifierFixture.open({
      prefix: "rea-solc-cli-cleanup-",
    });
    const input = join(fixture.path, "fixture.json");
    const failure = new Error("controlled observation failure");
    let allowCleanup = false;
    let stopAttempts = 0;

    try {
      await writeFile(input, "{}");
      await expect(
        withEvmVerifierCli(
          ["-e", "setInterval(() => undefined, 1000)"],
          process.env,
          (_pid: number, owner: ProviderProcessSupervisor) => {
            const stop = owner.stop.bind(owner);
            vi.spyOn(owner, "stop").mockImplementation(async () => {
              stopAttempts += 1;
              if (allowCleanup) return stop();
              return {
                status: "incomplete",
                reason: "controlled stop refusal",
              };
            });
            throw failure;
          },
          fixture,
        ),
      ).rejects.toMatchObject({
        errors: [
          failure,
          expect.objectContaining({
            message: expect.stringContaining("controlled stop refusal"),
          }),
        ],
      });
      expect(stopAttempts).toBe(1);

      await expect(fixture.release()).rejects.toMatchObject({
        cleanupLeases: [fixture],
      });
      await expect(access(input)).resolves.toBeUndefined();
      expect(stopAttempts).toBe(2);

      allowCleanup = true;
      await fixture.release();
      expect(stopAttempts).toBe(3);
      await expect(access(input)).rejects.toMatchObject({ code: "ENOENT" });
    } finally {
      allowCleanup = true;
      await fixture.release();
    }
  },
);
