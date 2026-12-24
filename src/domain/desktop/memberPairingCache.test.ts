import { describe, expect, it } from "vitest";

import type { JsonValue } from "../jsonValue.js";
import { pairMembers, withPairingCache } from "./memberPairing.js";

const row = (id: string, label: string): JsonValue => ({
  name: "row",
  attributes: { id },
  children: [{ name: "label", attributes: {}, children: [label] }],
});

const newer: readonly JsonValue[] = [row("r0", "A"), row("r1", "B")];
const older: readonly JsonValue[] = [row("r0", "A"), row("r1", "B")];

describe("draft-scoped member pairing cache", () => {
  it("returns the same pairing for the same arrays and place within one scope", () => {
    const place = { root: true } as const;
    const first = withPairingCache(() => {
      const initial = pairMembers(newer, older, place, "xml");
      const repeated = pairMembers(newer, older, place, "xml");
      expect(repeated).toBe(initial);
      return initial;
    });
    const outside = pairMembers(newer, older, place, "xml");
    expect(outside).toEqual(first);
    expect(outside).not.toBe(first);
  });

  it("keeps pairings separate across formats and list places", () => {
    withPairingCache(() => {
      const asXml = pairMembers(newer, older, undefined, "xml");
      const asJson = pairMembers(newer, older, undefined, "json");
      const rooted = pairMembers(newer, older, { root: true }, "xml");
      const owned = pairMembers(
        newer,
        older,
        { root: false, owner: "Rows" },
        "xml",
      );
      expect(asJson).not.toBe(asXml);
      expect(rooted).not.toBe(asXml);
      expect(owned).not.toBe(rooted);
    });
  });

  it("restores the outer pairing scope after a nested call returns", () => {
    withPairingCache(() => {
      const first = pairMembers(newer, older, undefined, "xml");
      const nested = withPairingCache(() =>
        pairMembers(newer, older, undefined, "xml"),
      );
      const again = pairMembers(newer, older, undefined, "xml");
      expect(nested).not.toBe(first);
      expect(again).toBe(first);
    });
  });

  it("caches non-record members with the same position pairing", () => {
    const left: readonly JsonValue[] = ["a", "b"];
    const right: readonly JsonValue[] = ["a"];
    const first = pairMembers(left, right, undefined, "xml");
    withPairingCache(() => {
      const cached = pairMembers(left, right, undefined, "xml");
      expect(cached).toBe(pairMembers(left, right, undefined, "xml"));
      expect(cached).toEqual(first);
      expect(first.newer.partners).toEqual([0, undefined]);
      expect(first.older.partners).toEqual([0]);
    });
  });
});
