import { expect, it } from "vitest";
import { refinedBody } from "./environmentStateWriteCalls.js";

it("unions wide forms in observation order while retaining only common requirements and the earliest defaults", () => {
  const names = Array.from({ length: 4096 }, (_, i) => "field" + i);
  const defaults = names.map((member) => ({ member, value: "first" }));
  const body = {
    accepted: names,
    required: names,
    defaults,
    identity: null,
    kinds: [],
    fixed: [],
  };
  const shared = names.filter((_, i) => i % 2 === 0);
  const later = {
    ...body,
    accepted: ["new", ...names.toReversed()],
    required: shared.toReversed(),
    defaults: [
      ...defaults.map(({ member }) => ({ member, value: "second" })),
      { member: "new", value: "last" },
    ],
  };
  const merged = refinedBody(body, later, {
    observed: {},
    stored: { new: "last" },
  });
  expect(merged.accepted).toEqual([...names, "new"]);
  expect(merged.required).toEqual(shared);
  expect(merged.defaults).toEqual([
    ...defaults,
    { member: "new", value: "last" },
  ]);
  expect(merged.kinds).toEqual([{ member: "new", kind: "string" }]);
});
