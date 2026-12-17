import { describe, expect, it, vi } from "vitest";

import { xmlDraft } from "./appTaskDraft.fixture.js";

describe("a renamed member list paired once per draft", () => {
  const rows = (count: number, renamed: boolean) =>
    `<data>${Array.from(
      { length: count },
      (_, index) =>
        `<row id="${renamed ? "n" : "r"}${String(index)}" x="${String(index)}" y="100">text ${String(index)}</row>`,
    ).join("")}</data>`;

  it("pairs each sibling list once instead of once per renamed member attribute", () => {
    const members = 6;
    const trailingDigits = /(?<n>\d+)\D*$/u;
    let inspected = 0;
    const { exec } = RegExp.prototype;
    const counted = function (this: RegExp, text: string) {
      if (
        this.source === trailingDigits.source &&
        this.flags === trailingDigits.flags
      )
        inspected += 1;
      return exec.call(this, text);
    };
    const spy = vi
      .spyOn(RegExp.prototype, "exec")
      .mockImplementation(counted as typeof exec);
    let file: ReturnType<typeof xmlDraft>;
    try {
      file = xmlDraft(rows(members, false), rows(members, true));
    } finally {
      spy.mockRestore();
    }
    expect(file.values.length).toBeGreaterThan(0);
    expect(inspected).toBeLessThanOrEqual(720);
  });

  it("still reports the same draft for a list paired once per draft", () => {
    const file = xmlDraft(rows(4, false), rows(4, true));

    expect(file.suggested).toEqual(
      Array.from({ length: 4 }, (_, index) => ({
        kind: "value_equals",
        file: "Documents/doc.xml",
        pointer: `/root/children/[name=row][@id=n${String(index)}]/attributes/id`,
        value: `n${String(index)}`,
      })).flatMap((check, index) => [
        check,
        {
          kind: "value_absent",
          file: "Documents/doc.xml",
          pointer: `/root/children/[name=row][@id=r${String(index)}]`,
        },
      ]),
    );
    expect(file.values).toMatchObject(
      Array.from({ length: 4 }, (_, index) => ({
        kind: "changed",
        pointer: `/root/children/[name=row][@id=n${String(index)}]/attributes/id`,
        before: `r${String(index)}`,
        after: `n${String(index)}`,
      })),
    );
  });
});
