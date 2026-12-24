import { describe, expect, it } from "vitest";

import {
  inspectRasm2Provider,
  parseRasm2Version,
} from "../../../src/radare2/Rasm2Doctor.js";

it("parses the rasm2 version banner", () => {
  expect(parseRasm2Version("rasm2 6.2.6 +0 abi:174 @ darwin-arm_64\n")).toBe(
    "6.2.6",
  );
  expect(parseRasm2Version("rabin2 6.2.6\n")).toBeNull();
});

describe("rasm2 doctor inspection", () => {
  it("reports the selected executable and its version", async () => {
    const inspection = await inspectRasm2Provider(
      { REA_R2_COMMAND: "/opt/r2/bin/radare2" },
      {
        platform: "linux",
        runVersion: async () => ({
          ok: true,
          stdout: "rasm2 6.2.6 +0 abi:174 @ darwin-arm_64\n",
        }),
      },
    );
    expect(inspection).toMatchObject({
      id: "rasm2",
      configured: true,
      available: true,
      providerVersion: "6.2.6",
      checks: [],
    });
  });

  it("reports a missing executable as a missing dependency", async () => {
    const inspection = await inspectRasm2Provider(
      {},
      {
        platform: "linux",
        runVersion: async () => ({ ok: false, code: "ENOENT" }),
      },
    );
    expect(inspection).toMatchObject({
      id: "rasm2",
      configured: false,
      available: false,
      providerVersion: null,
      checks: [
        {
          name: "rasm2-executable",
          ok: false,
          code: "ENOENT",
          classification: "missing_dependency",
        },
      ],
    });
  });
});
