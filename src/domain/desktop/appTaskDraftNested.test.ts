import { describe, expect, it } from "vitest";

import type { JsonValue } from "../jsonValue.js";
import { nestedRecordChecks } from "./appTaskDraftNested.js";

const row = (attributes: Record<string, string>): JsonValue => ({
  name: "row",
  attributes,
  children: [],
});

const checksFor = (
  local: readonly JsonValue[],
  other: readonly JsonValue[],
): readonly { readonly pointer: string; readonly value: string }[] => {
  const table: JsonValue = {
    name: "table",
    attributes: {},
    children: [...local],
  };
  const root: JsonValue = {
    name: "root",
    attributes: {},
    children: [table, { name: "table", attributes: {}, children: [...other] }],
  };
  const view: JsonValue = { root, truncated: false };
  return nestedRecordChecks(
    {
      file: "doc.xml",
      final: view,
      named: () => true,
      chars: 200,
      long: [],
    },
    "/root/children/0",
    table,
  ).map((check) => ({
    pointer: "pointer" in check ? check.pointer : "",
    value: "value" in check ? String(check.value) : "",
  }));
};

describe("nested record checks", () => {
  it("names a record by an attribute unique among its siblings and not repeated in cousins", () => {
    const local = [
      row({ id: "a0", label: "First", title: "Title 0" }),
      row({ id: "a1", label: "Second", title: "Title 1" }),
    ];
    const other = [
      row({ id: "b0", label: "First", title: "Elsewhere 0" }),
      row({ id: "b1", label: "Second", title: "Elsewhere 1" }),
    ];
    expect(checksFor(local, other).map(({ pointer }) => pointer)).toEqual([
      "/root/children/0/children/[name=row][@id=a0]/attributes/label",
      "/root/children/0/children/[name=row][@id=a0]/attributes/title",
      "/root/children/0/children/[name=row][@id=a1]/attributes/label",
      "/root/children/0/children/[name=row][@id=a1]/attributes/title",
    ]);
  });

  it("still checks attributes beside a record key and keeps each record's selection", () => {
    const local = [
      row({ id: "a0", label: "First", code: "X1" }),
      row({ id: "a1", label: "Second", code: "X2" }),
    ];
    const other = [
      row({ id: "b0", label: "First", code: "Y1" }),
      row({ id: "b1", label: "Second", code: "Y2" }),
    ];
    expect(checksFor(local, other).map(({ pointer }) => pointer)).toEqual([
      "/root/children/0/children/[name=row][@id=a0]/attributes/label",
      "/root/children/0/children/[name=row][@id=a0]/attributes/code",
      "/root/children/0/children/[name=row][@id=a1]/attributes/label",
      "/root/children/0/children/[name=row][@id=a1]/attributes/code",
    ]);
  });

  it("skips a record key that repeats in a cousin and keeps the remaining records", () => {
    const local = [
      row({ id: "a0", label: "First" }),
      row({ id: "a1", label: "Second" }),
    ];
    const other = [
      row({ id: "a0", label: "Elsewhere" }),
      row({ id: "b1", label: "Other" }),
    ];
    expect(checksFor(local, other)).toEqual([
      {
        pointer:
          "/root/children/0/children/[name=row][@id=a1]/attributes/label",
        value: "Second",
      },
    ]);
  });
});
