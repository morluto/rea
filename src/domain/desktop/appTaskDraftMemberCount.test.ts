import { describe, expect, it, vi } from "vitest";

import { xmlView } from "./stateFormats.js";
import { isMemberCount } from "./appTaskDraftMemberCount.js";
import * as viewPointer from "./viewPointer.js";

const view = (text: string) => {
  const parsed = xmlView(text);
  if (parsed === undefined) throw new Error(`not XML: ${text}`);
  return parsed;
};

describe("isMemberCount resolver work", () => {
  it("does not resolve a pointer for an attribute key that cannot name a count", () => {
    const ends = {
      baseline: view('<doc count="1"><item name="a"/></doc>'),
      final: view('<doc count="2"><item name="a"/><item name="b"/></doc>'),
    };
    const spy = vi.spyOn(viewPointer, "resolvePointer");
    try {
      const pointer = "/root/children/[name=item][@name=a]/attributes/name";
      expect(isMemberCount(ends, pointer, "name")).toBe(false);
      expect(spy).not.toHaveBeenCalled();
    } finally {
      spy.mockRestore();
    }
  });

  it("still tallies a count attribute and a count-named child element", () => {
    const ends = {
      baseline: view('<doc count="1"><item name="a"/></doc>'),
      final: view('<doc count="2"><item name="a"/><item name="b"/></doc>'),
    };
    expect(isMemberCount(ends, "/root/attributes/count", "count")).toBe(true);
    const book = {
      baseline: view(
        '<book><count>1</count><account name="Groceries"/></book>',
      ),
      final: view(
        '<book><count>2</count><account name="Groceries"/><account name="Checking"/></book>',
      ),
    };
    expect(
      isMemberCount(book, "/root/children/[name=count]/children/0", undefined),
    ).toBe(true);
  });
});
