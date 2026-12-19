import { expect, it, vi } from "vitest";

import { xmlDraft } from "./appTaskDraft.fixture.js";

it("checks covered text elements without rescanning the covered list", () => {
  const COUNT = 300;
  const doc = (first: string) =>
    `<SCRIBUSUTF8NEW><DOCUMENT>${Array.from(
      { length: COUNT },
      (_, index) =>
        `<PAGEOBJECT ANNAME="Frame ${String(index)}"><StoryText><ITEXT CH="${first} ${String(index)}"/><ITEXT CH="Fair"/></StoryText></PAGEOBJECT>`,
    ).join("")}</DOCUMENT></SCRIBUSUTF8NEW>`;
  const some = vi.spyOn(Array.prototype, "some");
  let file;
  let coveredScans = 0;
  try {
    file = xmlDraft(doc("Spring"), doc("Summer"));
    for (let index = 0; index < some.mock.calls.length; index += 1) {
      const receiver = some.mock.instances[index] as unknown[] | undefined;
      const first = receiver?.[0] as
        | { element?: unknown; key?: unknown }
        | undefined;
      if (
        receiver !== undefined &&
        first !== undefined &&
        typeof first === "object" &&
        "element" in first &&
        "key" in first
      )
        coveredScans += receiver.length;
    }
  } finally {
    some.mockRestore();
  }
  expect(file.suggested[0]).toEqual({
    kind: "text_equals",
    file: "Documents/doc.xml",
    pointer:
      "/root/children/[name=DOCUMENT]/children/[name=PAGEOBJECT][@ANNAME=Frame 0]",
    value: "Summer 0Fair",
    text_attribute: "CH",
  });
  expect(coveredScans).toBeLessThanOrEqual(COUNT);
});
