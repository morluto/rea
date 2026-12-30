import { describe, expect, it } from "vitest";

import { passing, xml, xmlDraft } from "./appTaskDraft.fixture.js";

describe("count guards across many edited records", () => {
  it("counts rows in each view separately, then offers one stable count guard", () => {
    const rows = (count: number, changed: number) =>
      Array.from(
        { length: count },
        (_, index) =>
          `<row id="r${index}" kind="${index < changed ? "b" : "a"}"><v>${index}</v></row>`,
      ).join("");
    const seed = `<doc><table>${rows(30, 0)}</table></doc>`;
    const end = `<doc><table>${rows(30, 12)}</table></doc>`;
    const file = xmlDraft(seed, end);
    expect(file.guards.filter(({ kind }) => kind === "member_count")).toEqual([
      {
        kind: "member_count",
        file: "Documents/doc.xml",
        pointer: "/root/children/[name=table]/children",
        matching: "[name=row]",
        equals: 30,
      },
    ]);
    expect(passing("Documents/doc.xml", xml(end), file.guards)).toEqual(
      file.guards.map(() => true),
    );
  });
});
