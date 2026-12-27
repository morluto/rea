import { createHash } from "node:crypto";
import { writeFile } from "node:fs/promises";
import { join } from "node:path";
import { describe, expect, it } from "vitest";

import { createTestTempDirectory } from "../../tests/fixtures/temporaryDirectory.js";
import { projectAnalysisError } from "../domain/analysisErrorProjection.js";
import { mapSoliditySourceInputSchema } from "../domain/evm/soliditySourceMapInspection.js";
import { ipfsFileCid } from "./IpfsFileHash.js";
import { SoliditySourceMapProvider } from "./SoliditySourceMapProvider.js";

const SOURCE = "// é\ncontract A {}\n";
const sha256 = (content: string) =>
  createHash("sha256").update(content).digest("hex");

const compilerOutput = (deployedBytecode: object, bytecode?: object) =>
  JSON.stringify({
    sources: { "A.sol": { id: 0 } },
    contracts: {
      "A.sol": {
        A: {
          metadata: JSON.stringify({
            sources: {
              "A.sol": {
                urls: [`dweb:/ipfs/${ipfsFileCid(Buffer.from(SOURCE)) ?? ""}`],
              },
            },
          }),
          evm: { bytecode, deployedBytecode },
        },
      },
    },
  });
const MAPPED = { object: "60ff00", sourceMap: "6:13:0:-:0;" };

const files = async (output = compilerOutput(MAPPED), source = SOURCE) => {
  const root = await createTestTempDirectory("rea-solidity-source-map-");
  const path = join(root, "output.json");
  const sourcePath = join(root, "A.sol");
  await writeFile(path, output);
  await writeFile(sourcePath, source);
  return {
    path,
    source_unit: "A.sol",
    contract: "A",
    code: "deployed",
    pcs: [0],
    sources: [{ name: "A.sol", path: sourcePath }],
  };
};
const map = async (input: Record<string, unknown>, signal?: AbortSignal) => {
  const provider = new SoliditySourceMapProvider();
  try {
    return await provider.inspect(
      mapSoliditySourceInputSchema.parse(input),
      signal === undefined ? undefined : { signal },
    );
  } finally {
    await provider.close();
  }
};
const failure = async (
  input: Record<string, unknown>,
  signal?: AbortSignal,
) => {
  const result = await map(input, signal);
  if (result.ok) throw new Error("expected a failure");
  return result.error;
};

describe("map_solidity_source", () => {
  it("qualifies source attribution separately from instruction alignment", async () => {
    const creation = { object: "60fe00", sourceMap: "0:5:0:-:0;" };
    const original = compilerOutput(MAPPED, creation);
    const swapped = compilerOutput(
      { ...MAPPED, sourceMap: creation.sourceMap },
      creation,
    );
    const input = await files(swapped);
    const candidate = await map(input);
    expect(candidate.ok && candidate.value).toMatchObject({
      artifact_binding: "unverified",
      association: "aligned",
      mappings: [
        {
          source: {
            span_status: "association_unverified",
            snippet: { text: "// é" },
          },
        },
      ],
    });

    const expected_sha256 = sha256(original);
    expect(await failure({ ...input, expected_sha256 })).toMatchObject({
      _tag: "AnalysisInputError",
      conformsToInputContract: true,
      issues: [
        {
          path: ["expected_sha256"],
          expected: expected_sha256,
          observed: sha256(swapped),
        },
      ],
    });
    const trusted = await map({ ...(await files(original)), expected_sha256 });
    expect(trusted.ok && trusted.value).toMatchObject({
      artifact_binding: "matched",
      association: "aligned",
      mappings: [
        {
          source: {
            span_status: "verified",
            snippet: { text: "contract A {}" },
          },
        },
      ],
    });
  });

  it("shows source text only for the file the compiler hashed", async () => {
    const verified = await map(await files());
    expect(verified.ok && verified.value).toMatchObject({
      sources: [{ binding: "verified", sha256: sha256(SOURCE) }],
      mappings: [
        {
          status: "mapped",
          source: { line: 2, snippet: { text: "contract A {}" } },
        },
      ],
    });
    const changed = await map(await files(undefined, `${SOURCE} `));
    expect(changed.ok && changed.value).toMatchObject({
      sources: [{ binding: "mismatch", sha256: sha256(`${SOURCE} `) }],
      mappings: [
        { source: { span_status: "source_unverified", snippet: null } },
      ],
    });
  });

  it("returns typed resource and cancellation failures", async () => {
    const input = await files();
    expect(await failure({ ...input, max_artifact_bytes: 3 })).toMatchObject({
      _tag: "AnalysisResourceConstraintError",
      limit: { parameter: "max_artifact_bytes" },
    });
    expect(await failure({ ...input, max_source_bytes: 3 })).toMatchObject({
      _tag: "AnalysisResourceConstraintError",
      limit: {
        parameter: "max_source_bytes",
        required_value: Buffer.byteLength(SOURCE),
      },
    });
    expect(await failure(input, AbortSignal.abort())).toMatchObject({
      _tag: "AnalysisCancelledError",
    });
  });

  it.each([
    ["compiler output", [0]],
    ["embedded metadata", [Number.MAX_SAFE_INTEGER, 0]],
  ])("refuses to parse %s that cannot fit in memory", async (_, available) => {
    const input = await files();
    const samples = [...available];
    const provider = new SoliditySourceMapProvider(() => samples.shift() ?? 0);
    const result = await provider.inspect(
      mapSoliditySourceInputSchema.parse(input),
    );
    await provider.close();
    expect(!result.ok && result.error).toMatchObject({
      _tag: "AnalysisResourceConstraintError",
      resource: "memory",
      reportedLimits: {
        input_path: input.path,
        boundary: "available_heap_bytes",
        maximum: 0,
      },
      partialObservation: { path: input.path },
    });
    expect(samples).toEqual([]);
  });

  it("honors cancellation that arrives while decoding", async () => {
    const entries = 200_000;
    const input = mapSoliditySourceInputSchema.parse(
      await files(
        compilerOutput({
          object: "00".repeat(entries),
          sourceMap: `6:13:0:-:0${";".repeat(entries - 1)}`,
        }),
      ),
    );
    const controller = new AbortController();
    const pcs = new Proxy(input.pcs, {
      get: (target, key, receiver) => {
        if (key === Symbol.iterator) setImmediate(() => controller.abort());
        return Reflect.get(target, key, receiver) as unknown;
      },
    });
    const provider = new SoliditySourceMapProvider();
    const result = await provider.inspect(
      { ...input, pcs },
      { signal: controller.signal },
    );
    await provider.close();
    expect(!result.ok && result.error).toMatchObject({
      _tag: "AnalysisCancelledError",
      partialObservation: { path: input.path },
      argumentObservations: [{ argument: "sources.0.path" }],
    });
  });

  it("keeps every completed read when a later source or stage fails", async () => {
    const input = await files();
    const [first] = input.sources;
    const read = {
      argument: "sources.0.path",
      observation: { path: first?.path, sha256: sha256(SOURCE) },
    };
    const missing = await failure({
      ...input,
      sources: [first, { name: "B.sol", path: "/rea-missing/B.sol" }],
    });
    expect(missing.argumentObservations).toMatchObject([
      { argument: "path", observation: { path: input.path } },
      read,
    ]);
    expect(projectAnalysisError(missing).details).toMatchObject({
      issues: [{ path: ["sources", 1, "path"] }],
      argument_observations: [{ argument: "path" }, read],
    });
    const unselected = await failure({ ...input, contract: "B" });
    expect(unselected.partialObservation).toMatchObject({ path: input.path });
    expect(unselected.argumentObservations).toMatchObject([read]);
  });

  it("keeps the read artifact and names the failing source field", async () => {
    const input = await files();
    const error = await failure({
      ...input,
      sources: [{ name: "A.sol", path: "/rea-missing/A.sol" }],
    });
    expect(error.argumentObservations).toMatchObject([
      {
        argument: "path",
        observation: {
          path: input.path,
          sha256: sha256(compilerOutput(MAPPED)),
        },
      },
    ]);
    expect(projectAnalysisError(error).details).toMatchObject({
      issues: [{ path: ["sources", 0, "path"] }],
    });
  });

  it.each([
    ["not JSON", "{", "malformed"],
    ["not compiler output", "[]", "malformed"],
    ["ambiguous", '{"contracts":{},"contracts":{}}', "malformed"],
    ["missing a source map", compilerOutput({ object: "00" }), "unsupported"],
    [
      "unlinked",
      compilerOutput({ ...MAPPED, object: `73__$${"a".repeat(34)}$__` }),
      "unsupported",
    ],
  ])("refuses an artifact that is %s", async (_, output, kind) => {
    const input = await files(output);
    expect(await failure(input)).toMatchObject({
      _tag: "AnalysisTargetFailureError",
      failure: { kind, format: "solidity-standard-json" },
      partialObservation: { path: input.path, sha256: sha256(output) },
    });
  });

  it("lists the contracts that can be selected", async () => {
    expect(await failure({ ...(await files()), contract: "B" })).toMatchObject({
      _tag: "AnalysisInputError",
      issues: [{ path: ["contract"] }],
      remediationAction: expect.stringContaining("A.sol:A"),
    });
  });
});
