import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import { basename } from "node:path";
import { afterEach, expect, it, vi } from "vitest";

import { err } from "../../../../src/domain/result.js";
import { GhidraClient } from "../../../../src/ghidra/GhidraClient.js";
import {
  GhidraLaunchError,
  type GhidraLauncher,
} from "../../../../src/ghidra/GhidraLauncher.js";
import type { GhidraTransportKind } from "../../../../src/ghidra/GhidraTransport.js";
import { ghidraFixturePath as fixturePath } from "./ghidraClient.fixture.js";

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
