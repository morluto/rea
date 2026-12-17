import { describe, expect, it, vi } from "vitest";

import * as memberPairing from "./memberPairing.js";
import { draftGuards } from "./appTaskDraftGuards.js";
import { xml } from "./appTaskDraft.fixture.js";

describe("draft guard sibling pairing", () => {
  const sheet = (changed: string) =>
    xml(
      `<doc><group width="100">${Array.from({ length: 6 }, (_, index) => `<row id="r${String(index)}"><label>${index === 3 ? changed : `Keep ${String(index)}`}</label></row>`).join("")}</group></doc>`,
    );
  const context = () => ({
    file: "Documents/doc.xml",
    ends: { baseline: sheet("Old"), final: sheet("Changed") },
    named: () => true,
    noisy: () => false,
    chars: 2000,
  });
  const checks = Array.from({ length: 4 }, (_, index) => ({
    kind: "text_equals" as const,
    file: "Documents/doc.xml",
    pointer: `/root/children/[name=group]/children/[name=row][@id=r${String(index)}]/children/[name=label]`,
    value: index === 3 ? "Changed" : `Keep ${String(index)}`,
  }));

  it("pairs each sibling list once for all suggested checks", () => {
    const paired = vi.spyOn(memberPairing, "pairMembers");
    try {
      const guards = draftGuards(context(), checks);
      expect(guards.length).toBeGreaterThan(0);
      expect(paired.mock.calls.length).toBe(1);
    } finally {
      paired.mockRestore();
    }
  });

  it("does not reuse a pairing between separate draftGuards calls", () => {
    const paired = vi.spyOn(memberPairing, "pairMembers");
    try {
      const snapshot = context();
      const selected = [checks[3]!];
      const first = draftGuards(snapshot, selected);
      const second = draftGuards(snapshot, selected);
      expect(second).toEqual(first);
      expect(paired.mock.calls.length).toBe(2);
    } finally {
      paired.mockRestore();
    }
  });
});
