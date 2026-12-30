import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import { isAbsolute } from "node:path";
import { pathToFileURL } from "node:url";
import { parseSolidityAbi } from "../dist/domain/evm/solidityAbi.js";

const compilerModule = process.env.REA_VERIFY_SOLC_MODULE;
if (!isAbsolute(compilerModule ?? ""))
  throw new Error(
    "Select an absolute caller-installed solc 0.8.30 module with REA_VERIFY_SOLC_MODULE.",
  );
const solc = (await import(pathToFileURL(compilerModule).href)).default;
assert.equal(solc.version(), "0.8.30+commit.73712a01.Emscripten.clang");
const content = await readFile(
  new URL("./fixtures/solidity-abi.sol", import.meta.url),
  "utf8",
);
const compiled = JSON.parse(
  solc.compile(
    JSON.stringify({
      language: "Solidity",
      sources: { "fixture.sol": { content } },
      settings: {
        outputSelection: {
          "*": {
            "*": ["abi", "metadata", "evm.methodIdentifiers"],
            "": ["ast"],
          },
        },
      },
    }),
  ),
);
assert.ok(
  !(compiled.errors ?? []).some((error) => error.severity === "error"),
  JSON.stringify(compiled.errors),
);
const { abi, metadata, evm } = compiled.contracts["fixture.sol"].AbiFixture;
const declarations = compiled.sources["fixture.sol"].ast.nodes.find(
  ({ name }) => name === "AbiFixture",
).nodes;
const declared = (type, value) =>
  Object.fromEntries(
    declarations
      .filter(({ nodeType }) => nodeType === type)
      .map((node) => [node.name, value(node)]),
  );
const errors = declared(
  "ErrorDefinition",
  ({ errorSelector }) => `0x${errorSelector}`,
);
const events = declared("EventDefinition", ({ anonymous, eventSelector }) =>
  anonymous ? null : `0x${eventSelector}`,
);
const functions = Object.fromEntries(
  Object.entries(evm.methodIdentifiers).map(([signature, selector]) => [
    signature,
    `0x${selector}`,
  ]),
);
assert.equal(Object.keys(functions).length, 4);
assert.equal(Object.keys(errors).length, 2);
assert.deepEqual(Object.keys(events).sort(), ["Hidden", "Moved"]);

for (const [shape, text] of [
  ["array", JSON.stringify(abi)],
  ["artifact", JSON.stringify({ contractName: "AbiFixture", abi })],
  ["solc-metadata", metadata],
]) {
  const parsed = parseSolidityAbi(text);
  assert.ok(parsed.ok, JSON.stringify(parsed));
  assert.equal(parsed.value.shape, shape);
  assert.deepEqual(parsed.value.rejected, []);
  const identities = (kind, entry) =>
    Object.fromEntries(
      parsed.value.items.filter((item) => item.kind === kind).map(entry),
    );
  assert.deepEqual(
    identities("function", (item) => [item.signature, item.selector]),
    functions,
  );
  assert.deepEqual(
    identities("error", (item) => [item.name, item.selector]),
    errors,
  );
  assert.deepEqual(
    identities("event", (item) => [item.name, item.topic0]),
    events,
  );
}
console.log(
  JSON.stringify({ compiler: solc.version(), functions, errors, events }),
);
