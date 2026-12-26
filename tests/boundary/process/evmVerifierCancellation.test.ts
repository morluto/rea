import { access, readFile, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { expect, it, vi } from "vitest";

import {
  createEvmVerifierGate,
  withEvmVerifierCli,
} from "../../../scripts/lib/evm-verifier-cancellation.mjs";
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

it.skipIf(process.platform === "win32")(
  "publishes worker readiness only after the full PID is written",
  async () => {
    const fixture = await VerifierFixture.open({
      prefix: "rea-solc-worker-readiness-",
    });
    const request = join(fixture.path, "request.json");
    const ready = request + ".ready";
    const observation = join(fixture.path, "observation");
    const preload = join(fixture.path, "observe-receipt-write.mjs");

    try {
      await createEvmVerifierGate(fixture.path, process.env);
      await writeFile(
        request,
        JSON.stringify({
          snapshot_path: join(fixture.path, "snapshot.hex"),
          reply_path: join(fixture.path, "reply.json"),
          failure_marker_path: join(fixture.path, "failure"),
        }),
      );
      await writeFile(
        preload,
        `
        import fs from "node:fs/promises";
        import { syncBuiltinESMExports } from "node:module";
        const writeFile = fs.writeFile;
        fs.writeFile = async (file, data, options) => {
          if (!file.startsWith(${JSON.stringify(ready)}))
            return writeFile(file, data, options);
          await writeFile(file, "", options);
          let visible = null;
          try {
            visible = await fs.readFile(${JSON.stringify(ready)}, "utf8");
          } catch (cause) {
            if (cause.code !== "ENOENT") throw cause;
          }
          await writeFile(${JSON.stringify(observation)}, JSON.stringify(visible));
          return writeFile(file, data);
        };
        syncBuiltinESMExports();
        `,
      );
      await withEvmVerifierCli(
        [
          "--import",
          preload,
          "--import",
          join(fixture.path, "worker-gate.mjs"),
          "-e",
          "",
          "--",
          request,
        ],
        process.env,
        async (pid: number) => {
          await expect.poll(() => readFile(ready, "utf8")).toBe(String(pid));
          await expect(readFile(observation, "utf8")).resolves.toBe("null");
        },
        fixture,
      );
    } finally {
      await fixture.release();
    }
  },
);
