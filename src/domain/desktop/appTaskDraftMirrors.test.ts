import { expect, it } from "vitest";

import type { JsonValue } from "../jsonValue.js";
import { mirrorsOf } from "./appTaskDraftMirrors.js";

it("reads record fields once for several changed mirrors", () => {
  const COUNT = 256;
  const CHANGED = 16;
  let fieldReads = 0;
  const field = (index: number, text: string): JsonValue => {
    const children = new Proxy([text], {
      get(target, key, receiver) {
        if (typeof key === "string" && /^\d+$/u.test(key)) fieldReads += 1;
        return Reflect.get(target, key, receiver) as unknown;
      },
    });
    return {
      name: "Field",
      attributes: { name: `f${String(index)}` },
      children,
    };
  };
  const record = (textFor: (index: number) => string): JsonValue => ({
    name: "Record",
    attributes: { id: "r1" },
    children: Array.from({ length: COUNT }, (_, index) =>
      field(index, textFor(index)),
    ),
  });
  const ends = {
    baseline: {
      root: {
        name: "root",
        attributes: {},
        children: [record((index) => (index < CHANGED ? "old" : "same"))],
      },
    },
    final: {
      root: {
        name: "root",
        attributes: {},
        children: [record((index) => (index < CHANGED ? "new" : "same"))],
      },
    },
  };
  const changed = Array.from(
    { length: CHANGED },
    (_, index) =>
      `/root/children/0/children/[name=Field][@name=f${String(index)}]/children/0`,
  );

  const mirrored = mirrorsOf({ changed }, ends);

  expect(mirrored(changed[0]!)).toBe(false);
  expect(fieldReads).toBeLessThanOrEqual(COUNT * 2);
});
