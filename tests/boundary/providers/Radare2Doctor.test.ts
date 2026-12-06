import { describe, expect, it, vi } from "vitest";

import {
  inspectRadare2Provider,
  parseRadare2Version,
  RADARE2_DOCTOR_SETTINGS,
} from "../../../src/radare2/Radare2Doctor.js";
import { settingAffectsProbe } from "../../../src/doctorRuntime.js";
import { explicitSetupRegistrationEnvironment } from "../../../src/application/SetupRegistrationEnvironment.js";

const versionOutput = "radare2 6.2.4 +0 abi:152 @ darwin-arm_64\n";

describe("parseRadare2Version", () => {
  it("extracts the semantic version from `radare2 -version` output", () => {
    expect(parseRadare2Version(versionOutput)).toBe("6.2.4");
    expect(parseRadare2Version("radare2 5.9.1\n")).toBe("5.9.1");
  });

  it("returns null for unrecognized output", () => {
    expect(parseRadare2Version("not radare2")).toBeNull();
    expect(parseRadare2Version("")).toBeNull();
  });
});

describe("inspectRadare2Provider", () => {
  it("reports a healthy provider with an r2pipe2-capable version", async () => {
    const inspection = await inspectRadare2Provider(
      { REA_R2_COMMAND: "/selected/r2" },
      {
        platform: "linux",
        runVersion: async () => ({ ok: true, stdout: versionOutput }),
      },
    );
    expect(inspection).toMatchObject({
      id: "radare2",
      configured: true,
      available: true,
      providerVersion: "6.2.4",
    });
    expect(inspection.checks).toEqual([]);
  });

  it("reports a missing executable as a missing dependency", async () => {
    const inspection = await inspectRadare2Provider(
      {},
      {
        platform: "linux",
        runVersion: async () => ({
          ok: false as const,
          code: "ENOENT",
        }),
      },
    );
    expect(inspection.available).toBe(false);
    expect(inspection.providerVersion).toBeNull();
    expect(inspection.checks[0]).toMatchObject({
      name: "radare2-executable",
      ok: false,
      classification: "missing_dependency",
    });
  });

  it("reports an unresolved Windows lookup without running the bare name", async () => {
    const runVersion = vi.fn();
    const inspection = await inspectRadare2Provider(
      { REA_R2_COMMAND: "radare2", PATH: "" },
      { platform: "win32", runVersion },
    );
    expect(runVersion).not.toHaveBeenCalled();
    expect(inspection.available).toBe(false);
    expect(inspection.checks[0]).toMatchObject({
      name: "radare2-executable",
      ok: false,
      code: "ENOENT",
      classification: "missing_dependency",
    });
  });

  it("flags a version below the r2pipe2 floor as config drift", async () => {
    const inspection = await inspectRadare2Provider(
      {},
      {
        platform: "linux",
        runVersion: async () => ({ ok: true, stdout: "radare2 5.8.9\n" }),
      },
    );
    expect(inspection.available).toBe(true);
    expect(inspection.checks[0]).toMatchObject({
      name: "radare2-r2pipe2",
      ok: false,
      classification: "config_drift",
    });
  });
});

describe("radare2 doctor settings", () => {
  it("declares the executable search settings the probe reads", () => {
    expect(RADARE2_DOCTOR_SETTINGS).toContain("REA_R2_COMMAND");
    expect(RADARE2_DOCTOR_SETTINGS).toContain("PATH");
    expect(RADARE2_DOCTOR_SETTINGS).toContain("PATHEXT");
  });

  it("reads PATH and PATHEXT only while the command is a bare name", () => {
    // A bare name resolves through PATH/PATHEXT, so an unresolved search
    // setting must leave the engine unknown; a recorded path spawns without
    // consulting them, so doctor must not report unknown for it.
    expect(
      settingAffectsProbe(
        "radare2",
        "PATH",
        { REA_R2_COMMAND: "C:\\tools\\r2.exe" },
        "win32",
      ),
    ).toBe(false);
  });

  it("preserves selected radare2 engines in client registrations", () => {
    // Engines selected outside a GUI client's PATH only work through the
    // environment setup records; a registration that loses them makes the
    // MCP tools report missing providers.
    expect(
      explicitSetupRegistrationEnvironment({
        REA_R2_COMMAND: "/opt/r2/bin/radare2",
        REA_RADIFF2_COMMAND: "/opt/r2/bin/radiff2",
        UNRELATED: "not published",
      }),
    ).toEqual({
      REA_R2_COMMAND: "/opt/r2/bin/radare2",
      REA_RADIFF2_COMMAND: "/opt/r2/bin/radiff2",
    });
  });
});
