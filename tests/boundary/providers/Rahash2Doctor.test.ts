import { describe, expect, it } from "vitest";

import {
  inspectRahash2Provider,
  parseRahash2Version,
} from "../../../src/radare2/Rahash2Doctor.js";

it("parses the rahash2 version banner", () => {
  expect(
    parseRahash2Version("rahash2 6.2.6 +0 abi:174 @ darwin-arm_64\n"),
  ).toBe("6.2.6");
  expect(parseRahash2Version("rabin2 6.2.6\n")).toBeNull();
});

describe("rahash2 doctor inspection", () => {
  it("reports the selected executable and its version", async () => {
    const inspection = await inspectRahash2Provider(
      { REA_R2_COMMAND: "/opt/r2/bin/radare2" },
      {
        platform: "linux",
        runVersion: async () => ({
          ok: true,
          stdout: "rahash2 6.2.6 +0 abi:174 @ darwin-arm_64\n",
        }),
      },
    );
    expect(inspection).toMatchObject({
      id: "rahash2",
      configured: true,
      available: true,
      providerVersion: "6.2.6",
      checks: [],
    });
  });

  it("reports a missing executable as a missing dependency", async () => {
    const inspection = await inspectRahash2Provider(
      {},
      {
        platform: "linux",
        runVersion: async () => ({ ok: false, code: "ENOENT" }),
      },
    );
    expect(inspection.checks[0]).toMatchObject({
      name: "rahash2-executable",
      ok: false,
      code: "ENOENT",
      classification: "missing_dependency",
    });
  });
});
