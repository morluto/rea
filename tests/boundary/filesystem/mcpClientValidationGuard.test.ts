import { expect, it } from "vitest";

import { countDefaultValidationClients } from "../../../scripts/verify/mcp-client-validation.mjs";

const source = (text: string) => text.replaceAll("NEW(", "new " + "Client(");

it.each([
  ["NEW(info)", 1],
  ["NEW(info, { jsonSchemaValidator: validation })", 0],
  ["NEW(info, {\n  capabilities: {},\n  jsonSchemaValidator,\n})", 0],
  ["[NEW(a), NEW(b, { jsonSchemaValidator })]", 1],
  ["const a = NEW(a);\nconst b = NEW(b, { jsonSchemaValidator });", 1],
  ["NEW(make(a), options(b))", 1],
  ["NEW(a); NEW(b);", 2],
  ['NEW({ name: "fixture )" }, { jsonSchemaValidator })', 0],
  ["NEW({ name: 'a)' }, { jsonSchemaValidator })", 0],
  ["NEW({ name: `a)` }, { jsonSchemaValidator })", 0],
  ['NEW({ name: "\\")" }, { jsonSchemaValidator })', 0],
  ['NEW({ name: "(" })', 1],
  ["NEW(info, {\n  capabilities: {}, // add jsonSchemaValidator\n})", 1],
  ["NEW(info /* jsonSchemaValidator */)", 1],
  ['NEW({ name: "jsonSchemaValidator-client" })', 1],
  ["NEW(info, { note: `jsonSchemaValidator` })", 1],
  ["NEW({ jsonSchemaValidator }, {})", 1],
  ["NEW(info, {}, { jsonSchemaValidator })", 1],
  ['NEW(info, { "jsonSchemaValidator": validation })', 0],
  ["// NEW(info)\nNEW(info, { jsonSchemaValidator })", 0],
  ["new /* fixture */ Client(info)", 1],
  ["new Client /* fixture */ (info)", 1],
  ["new /* a */ Client /* b */ (info, { jsonSchemaValidator })", 0],
  ["new Client<Options>", 0],
  ["new Client<Options>(info)", 1],
  ["new Client<Options>(info, { jsonSchemaValidator })", 0],
  ["new Client<Record<string, { note: '>' }>>(info)", 1],
  ["new Client<() => void>(info)", 1],
  ["NEW(info, ({ jsonSchemaValidator }))", 1],
  ["NEW(info, enabled ? { jsonSchemaValidator } : {})", 1],
  ["NEW(info, { ...{ jsonSchemaValidator } })", 1],
  ["NEW(info, { capabilities: { jsonSchemaValidator } })", 1],
  ["NEW(info, { jsonSchemaValidator: validation } as ClientOptions)", 0],
  ["NEW(info, { jsonSchemaValidator } satisfies ClientOptions)", 0],
  ["NEW(info, { jsonSchemaValidator } as unknown as ClientOptions)", 0],
  ["NEW(info, { jsonSchemaValidator } as const)", 0],
  ["NEW(info, { jsonSchemaValidator } as Options<A, B>, ...extra)", 0],
  ["NEW(info, { jsonSchemaValidator } satisfies (typeof options),)", 0],
  [
    "NEW(info, { capabilities: {}, jsonSchemaValidator } satisfies ClientOptions)",
    0,
  ],
  ["NEW(info, { capabilities: {} } as ClientOptions)", 1],
  ["NEW(info, { capabilities: {} } satisfies ClientOptions)", 1],
  ["NEW(info, { capabilities: { jsonSchemaValidator } } as ClientOptions)", 1],
  ["NEW(info, { jsonSchemaValidator } as ClientOptions && fallback())", 1],
  ["NEW(info, { jsonSchemaValidator } satisfies ClientOptions && {})", 1],
  ["NEW(info, { jsonSchemaValidator } as ClientOptions ? a : b)", 1],
] as const)("counts default-validation clients in %j", (text, expected) => {
  expect(countDefaultValidationClients(source(text))).toBe(expected);
});
