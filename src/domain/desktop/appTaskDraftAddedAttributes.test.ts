import { expect, it } from "vitest";

import type { JsonValue } from "../jsonValue.js";
import { attributeChecks, type AddedContext } from "./appTaskDraftAdded.js";
import { expectedValueCheck, xml } from "./appTaskDraft.fixture.js";
import { withPointerCache } from "./viewPointer.js";

it.each([false, true])(
  "reads shared sibling attributes once with nested=%s",
  (nested) => {
    const COUNT = 128;
    const FIELDS = 32;
    const shared = Array.from(
      { length: FIELDS },
      (_, index) =>
        [
          index === 0 ? "title" : `s${String(index)}`,
          `v${String(index)}`,
        ] as const,
    );
    const spelled = (unique: string) =>
      `unique="${unique}" ${shared.map(([key, value]) => `${key}="${value}"`).join(" ")}`;
    const siblings = Array.from(
      { length: COUNT },
      (_, index) => `<item ${spelled(`u${String(index)}`)}/>`,
    ).join("");
    const baseline = xml(`<doc>${siblings}</doc>`) as {
      root: { children: JsonValue[] };
    };
    const child = nested ? "<child/>" : "";
    const final = xml(
      `<doc><item ${spelled("added")}>${child}</item>${siblings}</doc>`,
    ) as {
      root: { children: JsonValue[] };
    };
    let reads = 0;
    for (const view of [baseline, final])
      view.root.children = view.root.children.map((child) => {
        if (child === null || typeof child !== "object") return child;
        if (!("attributes" in child)) return child;
        const attributes = child.attributes as Record<string, JsonValue>;
        return {
          ...child,
          attributes: new Proxy(attributes, {
            get(target, key, receiver) {
              if (typeof key === "string") reads += 1;
              return Reflect.get(target, key, receiver) as unknown;
            },
          }),
        } as JsonValue;
      });
    const context: AddedContext = {
      file: "Documents/doc.xml",
      ends: { baseline, final },
      named: () => true,
      chars: 2000,
      referenceRoots: () => [],
    };

    const suggested = withPointerCache(() =>
      attributeChecks(
        context,
        "/root/children/0",
        final.root.children[0] as Parameters<typeof attributeChecks>[2],
      ),
    );

    const expected = [
      expectedValueCheck(
        context.file,
        "/root/children/0/attributes/unique",
        "added",
      ),
      ...(nested
        ? []
        : shared
            .slice(0, 5)
            .map(([key, value]) =>
              expectedValueCheck(
                context.file,
                `/root/children/0/attributes/${key}`,
                value,
              ),
            )),
    ];
    expect(suggested).toEqual(expected);
    expect(reads).toBeLessThanOrEqual(FIELDS * COUNT + 3 * COUNT);
  },
);
