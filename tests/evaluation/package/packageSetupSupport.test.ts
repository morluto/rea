import { setImmediate } from "node:timers/promises";
import { describe, expect, it } from "vitest";

import { runSettledConcurrent } from "../../../scripts/lib/verify-package-core.mjs";
import {
  packageSetupSupport,
  verifyPackageDiscovery,
} from "../../../scripts/verify-package-discovery.mjs";
import { parseLinuxDistribution } from "../../../src/application/LinuxHopper.js";

const ubuntuRelease = "ID=ubuntu\nVERSION_ID=24.04";
const ubuntuX64 = parseLinuxDistribution(ubuntuRelease, "x64");

const checks = ({ node = true, host = true } = {}) => [
  { name: "node", ok: node },
  { name: "host", ok: host },
];

it("waits for the other active verifier and skips queued work after a failure", async () => {
  const failure = new Error("first worker failed");
  const events: string[] = [];
  const result = runSettledConcurrent([1, 2, 3, 4], 2, async (item) => {
    events.push(`start:${String(item)}`);
    if (item === 1) throw failure;
    await setImmediate();
    events.push(`done:${String(item)}`);
  });
  await expect(result).rejects.toBe(failure);
  expect(events).toEqual(["start:1", "start:2", "done:2"]);
});

it("settles both failed discovery commands before returning their errors", async () => {
  const help = new Error("help failed");
  const doctor = new Error("doctor failed");
  const started: string[] = [];
  const result = verifyPackageDiscovery({
    cli: "rea",
    environment: {},
    commands: {
      async run(_cli, args) {
        started.push(args.join(" "));
        throw help;
      },
      async runWithStatus(_cli, args) {
        started.push(args.join(" "));
        await Promise.resolve();
        throw doctor;
      },
    },
  });
  await expect(result).rejects.toMatchObject({
    errors: expect.arrayContaining([help, doctor]),
  });
  expect(started.toSorted()).toEqual(["--help", "doctor --json"]);
});

describe("packaged setup support derivation", () => {
  it.each([
    [
      "untested Kali on x64",
      "ID=kali\nVERSION_ID=2026.3\nID_LIKE=debian",
      "x64",
    ],
    ["tested Ubuntu on arm64", ubuntuRelease, "arm64"],
  ] as const)(
    "keeps %s out of the automated Hopper path",
    (_label, release, architecture) => {
      expect(
        packageSetupSupport(checks(), {
          platform: "linux",
          linuxDistribution: parseLinuxDistribution(release, architecture),
        }),
      ).toEqual({
        supportedSetupHost: true,
        hopperReadinessRequired: false,
        hopperSetupSupported: false,
      });
    },
  );

  it("follows the distribution's own applicability, not host readiness", () => {
    expect(
      packageSetupSupport(checks({ host: false }), {
        platform: "linux",
        linuxDistribution: ubuntuX64,
      }),
    ).toEqual({
      supportedSetupHost: true,
      hopperReadinessRequired: false,
      hopperSetupSupported: true,
    });
  });

  it("keeps unreadable Linux applicability unknown", () => {
    expect(packageSetupSupport(checks(), { platform: "linux" })).toEqual({
      supportedSetupHost: true,
      hopperReadinessRequired: false,
      hopperSetupSupported: undefined,
    });
  });

  it("uses the owner's macOS predicate and excludes Windows", () => {
    expect(
      packageSetupSupport(checks(), { platform: "darwin" })
        .hopperSetupSupported,
    ).toBe(true);
    expect(
      packageSetupSupport(checks({ host: false }), { platform: "darwin" })
        .hopperSetupSupported,
    ).toBe(false);
    expect(
      packageSetupSupport([], { platform: "darwin" }).hopperSetupSupported,
    ).toBeUndefined();
    expect(
      packageSetupSupport(checks(), { platform: "win32" }).hopperSetupSupported,
    ).toBe(false);
  });

  it("reports agent setup support from the node check alone", () => {
    expect(
      packageSetupSupport(checks({ node: false }), {
        platform: "linux",
        linuxDistribution: ubuntuX64,
      }),
    ).toEqual({
      supportedSetupHost: false,
      hopperReadinessRequired: true,
      hopperSetupSupported: true,
    });
  });
});
