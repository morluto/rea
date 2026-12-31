import { describe, expect, it } from "vitest";

import {
  inspectRabin2Provider,
  parseRabin2Version,
} from "../../../src/radare2/Rabin2Doctor.js";

it("parses the rabin2 version banner", () => {
  expect(parseRabin2Version("rabin2 6.2.6 +0 abi:174 @ darwin-arm_64\n")).toBe(
    "6.2.6",
  );
  expect(parseRabin2Version("radare2 6.2.6\n")).toBeNull();
});

describe("rabin2 doctor inspection", () => {
  it("reports the selected executable and its version", async () => {
    let probed: string | undefined;
    const inspection = await inspectRabin2Provider(
      { REA_R2_COMMAND: "/opt/r2/bin/radare2" },
      {
        platform: "linux",
        runVersion: async (executable: string) => {
          probed = executable;
          return {
            ok: true,
            stdout: "rabin2 6.2.6 +0 abi:174 @ darwin-arm_64\n",
          };
        },
      },
    );
    expect(probed).toBe("/opt/r2/bin/rabin2");
    expect(inspection).toMatchObject({
      id: "rabin2",
      configured: true,
      available: true,
      providerVersion: "6.2.6",
      checks: [],
    });
  });

  it("reports a banner carried in invalid UTF-8 on stderr", async () => {
    const inspection = await inspectRabin2Provider(
      { REA_R2_COMMAND: "/opt/r2/bin/radare2" },
      {
        platform: "linux",
        runVersion: async () => ({
          ok: true,
          stdout: "rabin2 6.2.6 +0 abi:174 @ darwin-arm_64\n",
          stderrInvalidUtf8: true,
        }),
      },
    );
    expect(inspection).toMatchObject({
      available: true,
      providerVersion: null,
      checks: [
        {
          ok: false,
          code: "unreadable_banner",
          classification: "config_drift",
        },
      ],
    });
  });

  it("reports a missing executable as a missing dependency", async () => {
    const inspection = await inspectRabin2Provider(
      {},
      {
        platform: "linux",
        runVersion: async () => ({ ok: false, code: "ENOENT" }),
      },
    );
    expect(inspection).toMatchObject({
      id: "rabin2",
      configured: false,
      available: false,
      providerVersion: null,
      checks: [
        {
          name: "rabin2-executable",
          ok: false,
          code: "ENOENT",
          classification: "missing_dependency",
        },
      ],
    });
  });

  it("reports a failed version probe as a runtime failure", async () => {
    const inspection = await inspectRabin2Provider(
      { REA_R2_COMMAND: "radare2" },
      {
        platform: "linux",
        runVersion: async () => ({ ok: false, code: "EACCES" }),
      },
    );
    expect(inspection.checks[0]).toMatchObject({
      name: "rabin2-executable",
      ok: false,
      code: "EACCES",
      classification: "runtime_failure",
    });
  });
});
