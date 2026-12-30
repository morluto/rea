import { AssertionError } from "node:assert";
import { expect, it } from "vitest";

import {
  assertIdaToolValue,
  assertSettledIdaDossier,
} from "../../../../scripts/lib/ida-tool-values.mjs";

const dossier = {
  procedure: { address: "0x1000", name: "main" },
  pseudocode: "return 42;",
  assembly: ["1000  ret"],
  callees: [{ address: "0x2000" }, { address: "0x3000" }],
};
const settled = { ...dossier, assembly: ["1000  retn"] };
const oracles = { expectedString: "a.b", expectedXref: "0x1004" };
const procedures = [{ address: "0x1000", value: "main" }];
const instructions = {
  procedure: { address: "0x1000" },
  instructions: settled.assembly,
};

it.each([
  ["list_procedures", procedures, []],
  [
    "search_procedures",
    procedures,
    [
      { address: "0x1000", value: "helper" },
      { address: "0x2000", value: "main" },
    ],
  ],
  ["procedure_address", "0x1000", "0x2000"],
  ["procedure_assembly", "1000  retn", "1000  ret"],
  ["procedure_pseudo_code", "return 42;", "return 43;"],
  ["procedure_callees", ["0x3000", "0x2000"], ["0x2000"]],
  [
    "read_function_instructions",
    instructions,
    { ...instructions, instructions: dossier.assembly },
  ],
  ["list_strings", [{ value: "x a.b" }], []],
  ["search_strings", [{ value: "a.b" }], [{ value: "aXb" }]],
  ["xrefs", ["0x1004"], []],
])("accepts only the expected %s value", (name, expected, wrong) => {
  const facts = { dossier, settled, ...oracles };
  expect(() => assertIdaToolValue(name, expected, facts)).not.toThrow();
  expect(() => assertIdaToolValue(name, wrong, facts)).toThrow(AssertionError);
});

it.each(["list_strings", "search_strings", "xrefs"])(
  "leaves %s unjudged without an expected value",
  (name) => {
    expect(() =>
      assertIdaToolValue(name, [], { dossier, settled }),
    ).not.toThrow();
  },
);

it.each([
  { pseudocode: "return 43;" },
  { procedure: { address: "0x2000", name: "main" } },
  { procedure: { address: "0x1000", name: "helper" } },
])("rejects a repeated dossier that changes %j", (change) => {
  expect(() => assertSettledIdaDossier(settled, dossier)).not.toThrow();
  expect(() =>
    assertSettledIdaDossier({ ...settled, ...change }, dossier),
  ).toThrow(AssertionError);
});
