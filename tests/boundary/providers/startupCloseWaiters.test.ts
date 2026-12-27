import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import { access } from "node:fs/promises";

import { expect, it, vi } from "vitest";
import { phaseGate } from "../../support/lifecycleHarness.js";
import { withVerifierCleanup } from "../../../scripts/lib/verifier-cleanup.mjs";

import { GhidraClient } from "../../../src/ghidra/GhidraClient.js";
import { HopperClient } from "../../../src/hopper/HopperClient.js";
import { PrivateRuntimeRoot } from "../../../src/process/PrivateRuntimeRoot.js";
import {
  GhidraFixtureLauncher,
  ghidraFixturePath,
} from "./ghidra/ghidraClient.fixture.js";
import { HopperFixtureLauncher } from "./hopper/hopperClient.fixture.js";
import { waitFor } from "../../support/testWait.js";
import { expectRemoved } from "../../support/expectRemoved.js";

const providers = [
  {
    name: "Ghidra",
    cancelled: { kind: "cancelled" },
    create() {
      const fixture = new GhidraFixtureLauncher();
      const client = new GhidraClient({
        launcher: fixture,
        targetPath: ghidraFixturePath,
        targetSha256: createHash("sha256")
          .update(readFileSync(ghidraFixturePath))
          .digest("hex"),
        providerVersion: "12.1.4",
        profileDigest: "a".repeat(64),
        startupTimeoutMs: 10_000,
      });
      return {
        client,
        roots: fixture.runtimeRoots,
        children: fixture.processes,
      };
    },
  },
  {
    name: "Hopper",
    cancelled: { _tag: "HopperCancelledError" },
    create() {
      const fixture = new HopperFixtureLauncher();
      const client = new HopperClient({
        launcher: fixture,
        startupTimeoutMs: 10_000,
      });
      return {
        client,
        roots: fixture.directories,
        children: fixture.processes,
      };
    },
  },
];

it.for(providers)(
  "cancels a $name restart wait without taking ownership of pending close",
  async ({ name, create, cancelled }, context) => {
    if (name === "Hopper" && process.platform === "win32") context.skip();
    const { client, roots, children } = create();
    const providerClose = phaseGate();
    const originalClose = PrivateRuntimeRoot.prototype.close;
    const close = vi
      .spyOn(PrivateRuntimeRoot.prototype, "close")
      .mockImplementation(async function (this: PrivateRuntimeRoot) {
        if (this.path === roots[0]) {
          await providerClose.hold();
        }
        await originalClose.call(this);
      });
    let closing: ReturnType<typeof client.close> | undefined;
    let retry: ReturnType<typeof client.start> | undefined;
    const controller = new AbortController();
    await withVerifierCleanup(async () => {
      await expect(client.start()).resolves.toMatchObject({ ok: true });
      closing = client.close();
      await providerClose.reached(closing, "provider close");
      retry = client.start(controller.signal);
      let settled: Awaited<typeof retry> | undefined;
      void retry.then(
        (result) => {
          settled = result;
        },
        () => undefined,
      );
      controller.abort();
      await waitFor(() =>
        expect(settled).toMatchObject({ ok: false, error: cancelled }),
      );
      await expect(access(roots[0] ?? "")).resolves.toBeUndefined();
      expect(children).toHaveLength(1);
      providerClose.release();
      await expect(closing).resolves.toMatchObject({ ok: true });
      await retry;
      await expectRemoved(roots[0]);
      await expect(client.start()).resolves.toMatchObject({ ok: true });
      expect(children).toHaveLength(2);
    }, [
      () => providerClose.release(),
      () => controller.abort(),
      async () => {
        await retry;
      },
      async () => {
        await closing;
      },
      async () => {
        await expect(client.close()).resolves.toMatchObject({ ok: true });
      },
      () => close.mockRestore(),
    ]);
  },
);
