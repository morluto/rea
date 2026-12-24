import { describe, expect, it } from "vitest";

import { parseGhidraAddressNameResult } from "./GhidraAddressNameValues.js";

const address = "0x1000";

const duplicateRequesterReply = () => ({
  results: { "0X1000": false, "0x1000": false },
  failures: {
    "0X1000": {
      address,
      reason: "duplicate_requested_name",
      conflict: 0,
    },
    "0x1000": {
      address,
      reason: "duplicate_requested_name",
      conflict: 0,
    },
  },
  conflicts: [
    {
      namespace: null,
      name: "entry",
      requested_by: [address, address],
      held_by: [],
    },
  ],
});

describe("Ghidra address-name batch outcomes", () => {
  it("accepts the bridge's conflict when two keys name the same address", () => {
    const reply = duplicateRequesterReply();
    expect(
      parseGhidraAddressNameResult("set_addresses_names", reply, {
        keys: ["0X1000", "0x1000"],
      }),
    ).toEqual({
      ok: true,
      value: {
        value: { "0X1000": false, "0x1000": false },
        rawResult: {
          failures: reply.failures,
          conflicts: reply.conflicts,
        },
      },
    });
  });
});
