import { expect, it } from "vitest";
import {
  TOOL_REGISTRATION_OWNERS,
  toolRegistrationCount,
} from "../../scripts/verify/tool-registration-guard.mjs";

it.each([
  ["a plain registration", "server.registerTool(contract.name, options, run);"],
  [
    "a typed registration",
    "server.registerTool<typeof output, typeof input>(name, options, run);",
  ],
  ["a spaced typed registration", "super.registerTool <Out, In> (name, o, r);"],
  [
    "a multi-line registration",
    "server\n  .registerTool(\n    contract.name,\n    options,\n    run,\n  );",
  ],
  [
    "a generic function-type argument",
    "server.registerTool<() => void>(name, options, run);",
  ],
  [
    "a generic object-type argument with a method signature",
    "server.registerTool<{ run(): void }>(name, options, run);",
  ],
  [
    "a nested generic function-type argument",
    "server.registerTool<Wrapper<() => void>>(name, options, run);",
  ],
  [
    "a parenthesized registration callee",
    "(server.registerTool)(name, options, run);",
  ],
  [
    "a registration callee in nested parentheses",
    "(((server.registerTool)))(name, options, run);",
  ],
  [
    "a parenthesized typed registration",
    "(server.registerTool)<Out, In>(name, options, run);",
  ],
  [
    "a type argument list inside a grouped callee",
    "(server.registerTool<Out, In>)(name, options, run);",
  ],
  [
    "a grouped callee after a control statement's condition",
    "if (ready) (server.registerTool)(name, options, run);",
  ],
  [
    "a grouped callee after a control statement's block",
    "if (ready) {} (server.registerTool)(name, options, run);",
  ],
])("counts %s", (_name, content) => {
  expect(toolRegistrationCount(content)).toBe(1);
});

it.each([
  ["a declaration", "override registerTool<Out, In>(name: string) {}"],
  ["a mention in text", 'const name = "registerTool";'],
  ["another method", "server.registerTools(bindings);"],
  [
    "a call result that receives a registration method reference",
    "f(server.registerTool)(value);",
  ],
  [
    "a generic call result that receives a registration method reference",
    "f<T>(server.registerTool)(value);",
  ],
  [
    "an optional call result that receives a registration method reference",
    "f?.(server.registerTool)(value);",
  ],
  ["a parenthesized reference", "(server.registerTool);"],
])("ignores %s", (_name, content) => {
  expect(toolRegistrationCount(content)).toBe(0);
});

it("states why each owner may register tools", () => {
  for (const reason of TOOL_REGISTRATION_OWNERS.values())
    expect(reason).not.toBe("");
});
