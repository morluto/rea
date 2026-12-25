import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import { isAbsolute } from "node:path";
import { pathToFileURL } from "node:url";
import { decodeSoliditySourceMap } from "../dist/domain/evm/soliditySourceMap.js";
import { ipfsFileCid } from "../dist/evm/IpfsFileHash.js";

const compilerModule = process.env.REA_VERIFY_SOLC_MODULE;
if (!isAbsolute(compilerModule ?? ""))
  throw new Error(
    "Select an absolute caller-installed solc 0.8.30 module with REA_VERIFY_SOLC_MODULE.",
  );
const solc = (await import(pathToFileURL(compilerModule).href)).default;
assert.equal(solc.version(), "0.8.30+commit.73712a01.Emscripten.clang");

const UNIT = "fixture.sol";
const CONTRACT = "SourceMapFixture";
const source = await readFile(
  new URL("./fixtures/solidity-source-map.sol", import.meta.url),
);

const functionSpans = (ast) => {
  const spans = new Map();
  const visit = (node) => {
    if (node === null || typeof node !== "object") return;
    if (node.nodeType === "FunctionDefinition") {
      const [start, length] = node.src.split(":").map(Number);
      spans.set(node.id, { start, end: start + length });
    }
    Object.values(node).forEach(visit);
  };
  visit(ast);
  return spans;
};

const decode = async (compiled, code, supplied) => {
  const { object } =
    compiled.contracts[UNIT][CONTRACT].evm[
      code === "creation" ? "bytecode" : "deployedBytecode"
    ];
  const result = await decodeSoliditySourceMap(compiled, {
    sourceUnit: UNIT,
    contract: CONTRACT,
    code,
    artifactBinding: "matched",
    pcs: Array.from({ length: object.length / 2 }, (_, pc) => pc),
    suppliedSources: new Map([[UNIT, supplied]]),
    ipfsCid: ipfsFileCid,
    maxSnippetBytes: Number.MAX_SAFE_INTEGER,
    checkpoint: async () => {},
    parseMetadata: async (text) => JSON.parse(text),
  });
  assert.ok(result.ok, JSON.stringify(result));
  return result.value;
};

const cases = [];
let entryPoints = 0;
for (const viaIR of [false, true])
  for (const enabled of [false, true]) {
    const compiled = JSON.parse(
      solc.compile(
        JSON.stringify({
          language: "Solidity",
          sources: { [UNIT]: { content: source.toString("utf8") } },
          settings: {
            viaIR,
            optimizer: { enabled },
            outputSelection: {
              "*": {
                "*": ["metadata", "evm.bytecode", "evm.deployedBytecode"],
                "": ["ast"],
              },
            },
          },
        }),
      ),
    );
    assert.ok(
      !(compiled.errors ?? []).some(({ severity }) => severity === "error"),
      JSON.stringify(compiled.errors),
    );
    const spans = functionSpans(compiled.sources[UNIT].ast);
    const generatedTexts = new Set();
    for (const code of ["creation", "deployed"]) {
      const node =
        compiled.contracts[UNIT][CONTRACT].evm[
          code === "creation" ? "bytecode" : "deployedBytecode"
        ];
      const { association, coverage, mappings, sources } = await decode(
        compiled,
        code,
        source,
      );
      assert.equal(association, "aligned");
      assert.equal(sources[0].binding, "verified");
      assert.equal(coverage.entries, node.sourceMap.split(";").length);
      assert.equal(coverage.invalid_entry, 0);
      assert.equal(coverage.unknown_source_id, 0);
      assert.equal(coverage.truncated_instruction, 0);

      const texts = new Map([
        [compiled.sources[UNIT].id, source],
        ...node.generatedSources.map(({ id, contents }) => [
          id,
          Buffer.from(contents),
        ]),
      ]);
      const mapped = mappings.filter(({ status }) => status === "mapped");
      assert.equal(mapped.length, coverage.mapped);
      for (const { span, source: described } of mapped) {
        assert.equal(described.span_status, "verified");
        assert.equal(
          described.snippet.text,
          texts
            .get(span.source_id)
            .subarray(span.start, span.start + span.length)
            .toString("utf8"),
        );
      }

      const jumps = mappings.filter(({ jump }) => jump === "i" || jump === "o");
      assert.ok(jumps.length > 0);
      for (const { instruction } of jumps)
        assert.equal(instruction.opcode, "0x56");

      const beyond = mappings.find(({ status }) => status === "beyond_map").pc;
      assert.equal(node.object.slice(beyond * 2, beyond * 2 + 2), "fe");

      for (const { id, entryPoint } of Object.values(node.functionDebugData)) {
        const expected = spans.get(id);
        if (entryPoint === null || expected === undefined) continue;
        const { instruction, span } = mappings[entryPoint];
        assert.equal(instruction.opcode, "0x5b");
        assert.equal(span.source_id, compiled.sources[UNIT].id);
        assert.ok(span.start >= expected.start);
        assert.ok(span.start + span.length <= expected.end);
        entryPoints += 1;
      }

      const altered = await decode(
        compiled,
        code,
        Buffer.concat([source, Buffer.from("\n")]),
      );
      assert.equal(altered.sources[0].binding, "mismatch");
      assert.ok(
        altered.mappings.every(
          (mapping) =>
            mapping.source?.kind !== "original" ||
            mapping.source.snippet === null,
        ),
      );

      if (!viaIR) generatedTexts.add(node.generatedSources[0].contents);
      const maximumDepth = Math.max(
        ...mappings.map(({ modifier_depth }) => modifier_depth ?? 0),
      );
      if (!viaIR && code === "deployed") assert.equal(maximumDepth, 2);
      cases.push({
        viaIR,
        optimizer: enabled,
        code,
        mapped: coverage.mapped,
        compiler_internal: coverage.compiler_internal,
        maximum_modifier_depth: maximumDepth,
      });
    }
    if (!viaIR) assert.equal(generatedTexts.size, 2);
  }
assert.ok(entryPoints > 0);
console.log(
  JSON.stringify({
    ok: true,
    compiler_version: solc.version(),
    contract_execution: "not-performed",
    function_entry_points: entryPoints,
    cases,
  }),
);
