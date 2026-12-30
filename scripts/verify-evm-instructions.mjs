import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import { isAbsolute } from "node:path";
import { pathToFileURL } from "node:url";
import { disassembleEvmBytecode } from "../dist/domain/evm/evmInstructions.js";
import { inspectSolidityMetadata } from "../dist/evm/SolidityMetadata.js";

const compilerModule = process.env.REA_VERIFY_SOLC_MODULE;
if (!isAbsolute(compilerModule ?? ""))
  throw new Error(
    "Select an absolute caller-installed solc 0.8.30 module with REA_VERIFY_SOLC_MODULE.",
  );
const solc = (await import(pathToFileURL(compilerModule).href)).default;
assert.equal(solc.version(), "0.8.30+commit.73712a01.Emscripten.clang");

const INTERFACE = { file: "evm-interface.sol", contract: "InterfaceFixture" };
const TRANSIENT = {
  file: "evm-transient-storage.sol",
  contract: "TransientStorageFixture",
};
const FORKS = [
  { fork: "paris", fixtures: [INTERFACE] },
  { fork: "shanghai", fixtures: [INTERFACE] },
  { fork: "cancun", fixtures: [INTERFACE, TRANSIENT] },
  { fork: "prague", fixtures: [INTERFACE, TRANSIENT] },
  { fork: "osaka", fixtures: [INTERFACE, TRANSIENT] },
];
const PIPELINES = [
  { pipeline: "unoptimized", optimizer: false, viaIR: false },
  { pipeline: "optimized", optimizer: true, viaIR: false },
  { pipeline: "viaIR", optimizer: true, viaIR: true },
];

const compile = async ({ file, contract }, fork, { optimizer, viaIR }) => {
  const source = new URL(`./fixtures/${file}`, import.meta.url);
  const compiled = JSON.parse(
    solc.compile(
      JSON.stringify({
        language: "Solidity",
        sources: { [file]: { content: await readFile(source, "utf8") } },
        settings: {
          evmVersion: fork,
          optimizer: { enabled: optimizer },
          viaIR,
          outputSelection: {
            "*": {
              "*": [
                "evm.deployedBytecode.object",
                "evm.deployedBytecode.opcodes",
                "evm.deployedBytecode.functionDebugData",
              ],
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
  return compiled.contracts[file][contract].evm.deployedBytecode;
};

const compilerInstructions = (opcodes) => {
  const rows = [];
  for (const token of opcodes.trim().split(/\s+/u))
    if (token.startsWith("0x")) rows.at(-1).immediate = BigInt(token);
    else rows.push({ mnemonic: token, immediate: null });
  return rows;
};

const cases = [];
for (const { fork, fixtures } of FORKS)
  for (const settings of PIPELINES)
    for (const fixture of fixtures) {
      const compiled = await compile(fixture, fork, settings);
      const code = Buffer.from(compiled.object, "hex");
      const trailer = inspectSolidityMetadata(code);
      assert.equal(trailer.status, "decoded");
      const report = disassembleEvmBytecode(code, fork);
      const executable = report.instructions.filter(
        ({ pc }) => pc < trailer.bytecode_offset,
      );
      assert.deepEqual(
        executable.map(({ mnemonic, immediate }) => ({
          mnemonic,
          immediate:
            immediate === undefined ? null : BigInt(`0x${immediate.hex}`),
        })),
        compilerInstructions(compiled.opcodes).slice(0, executable.length),
      );
      assert.ok(executable.every(({ status }) => status === "defined"));

      const starts = new Set(report.blocks.map(({ start_pc }) => start_pc));
      const entries = Object.values(compiled.functionDebugData)
        .map(({ entryPoint }) => entryPoint)
        .filter((entry) => typeof entry === "number");
      for (const entry of entries) assert.ok(starts.has(entry));
      const jumps = report.blocks.flatMap(({ start_pc, jump }) =>
        start_pc < trailer.bytecode_offset && jump !== null
          ? [jump.status]
          : [],
      );
      assert.ok(jumps.includes("direct"));
      assert.ok(!jumps.includes("invalid_target"));

      const uses = (mnemonic) =>
        executable.some((row) => row.mnemonic === mnemonic);
      assert.equal(uses("PUSH0"), fork !== "paris");
      for (const mnemonic of ["TLOAD", "TSTORE", "MCOPY"])
        assert.equal(uses(mnemonic), fixture === TRANSIENT, mnemonic);
      if (fork !== "paris")
        assert.ok(
          disassembleEvmBytecode(code, "paris").instructions.some(
            ({ mnemonic, status }) =>
              mnemonic === "PUSH0" && status === "undefined",
          ),
        );
      cases.push({
        contract: fixture.contract,
        fork,
        pipeline: settings.pipeline,
        bytes: code.length,
        compared_instructions: executable.length,
        function_entry_points: entries.length,
        ...report.counts,
      });
    }
assert.ok(cases.some((row) => row.function_entry_points > 0));

console.log(
  JSON.stringify({
    ok: true,
    compiler_version: solc.version(),
    contract_execution: "not-performed",
    cases,
  }),
);
