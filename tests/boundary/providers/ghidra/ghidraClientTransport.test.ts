import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import { readFile } from "node:fs/promises";
import { basename } from "node:path";
import { afterEach, expect, it, vi } from "vitest";

import { err } from "../../../../src/domain/result.js";
import { GhidraClient } from "../../../../src/ghidra/GhidraClient.js";
import {
  GhidraLaunchError,
  type GhidraLauncher,
} from "../../../../src/ghidra/GhidraLauncher.js";
import type { GhidraTransportKind } from "../../../../src/ghidra/GhidraTransport.js";
import { readWindowsPrivateRuntimeFile } from "../../../../src/windows/WindowsPrivateRuntime.js";
import { waitForExit } from "../../../support/process/processFixture.js";
import { expectRemoved } from "../../../support/expectRemoved.js";
import {
  GhidraFixtureLauncher,
  ghidraFixturePath as fixturePath,
} from "./ghidraClient.fixture.js";

const PROFILE_DIGEST = "a".repeat(64);
const PROVIDER_VERSION = "12.2";
const TARGET_SHA256 = createHash("sha256")
  .update(readFileSync(fixturePath))
  .digest("hex");
const HOST_TRANSPORT: GhidraTransportKind =
  process.platform === "win32" ? "authenticated-loopback-tcp" : "unix-socket";
const clients: GhidraClient[] = [];

afterEach(async () => {
  await Promise.all(clients.splice(0).map((client) => client.close()));
});

it.each([
  { name: "implicit host", options: {}, expected: HOST_TRANSPORT },
  {
    name: "explicit host",
    options: { platform: process.platform },
    expected: HOST_TRANSPORT,
  },
  {
    name: "explicit TCP override",
    options: { transport: "authenticated-loopback-tcp" },
    expected: "authenticated-loopback-tcp",
  },
] as const)("passes the $name transport to the launcher", async (row) => {
  const launch = vi.fn<GhidraLauncher["launch"]>(async () =>
    err(new GhidraLaunchError("controlled transport probe")),
  );
  const client = new GhidraClient({
    launcher: { launch },
    targetPath: fixturePath,
    targetSha256: TARGET_SHA256,
    providerVersion: PROVIDER_VERSION,
    profileDigest: PROFILE_DIGEST,
    ...row.options,
  });
  clients.push(client);
  const result = await client.start();
  if (result.ok) throw new Error("Expected controlled launcher refusal");
  expect(result.error.message).toContain("controlled transport probe");
  expect(launch).toHaveBeenCalledOnce();
  const session = launch.mock.calls[0]?.[0];
  if (session === undefined) throw new Error("Launcher was not reached");
  expect(session.transport).toBe(row.expected);
  if (row.expected === "authenticated-loopback-tcp")
    expect(basename(session.endpointPath)).toBe("bridge-endpoint.json");
  else expect(["bridge.sock", "s"]).toContain(basename(session.endpointPath));
});

it.each(["publish", "cancel"] as const)(
  "keeps ownership through a pending TCP endpoint write on %s",
  async (action) => {
    const fixture = new GhidraFixtureLauncher("gated_endpoint");
    let launchReturned = false;
    const client = new GhidraClient({
      launcher: {
        async launch(session, options) {
          const result = await fixture.launch(session, options);
          launchReturned = true;
          return result;
        },
      },
      targetPath: fixturePath,
      targetSha256: TARGET_SHA256,
      providerVersion: PROVIDER_VERSION,
      profileDigest: PROFILE_DIGEST,
      startupTimeoutMs: 10_000,
      transport: "authenticated-loopback-tcp",
    });
    clients.push(client);
    const controller = new AbortController();
    const started = client.start(controller.signal);
    const child = await fixture.endpointOpen.reached(
      started,
      "TCP endpoint writer",
    );
    const path = fixture.endpointPaths[0];
    if (path === undefined) throw new Error("Missing TCP endpoint path");
    try {
      expect(await readFile(path, "utf8")).toBe("");
      if (process.platform === "win32")
        expect(readWindowsPrivateRuntimeFile(path, 1)).toBe("");
      expect(launchReturned).toBe(false);
      if (action === "publish") {
        child.send("publish-endpoint");
        const result = await started;
        if (!result.ok) throw result.error;
        expect(launchReturned).toBe(true);
        await expect(
          client.callTool("list_strings", {}),
        ).resolves.toMatchObject({ ok: true });
      } else {
        controller.abort();
        await expect(started).resolves.toMatchObject({
          ok: false,
          error: { kind: "cancelled" },
        });
      }
    } finally {
      controller.abort();
      await started;
      await expect(client.close()).resolves.toMatchObject({ ok: true });
    }
    await expect(waitForExit(child, 5_000)).resolves.toBe(true);
    await expectRemoved(fixture.runtimeRoots[0]);
  },
);
