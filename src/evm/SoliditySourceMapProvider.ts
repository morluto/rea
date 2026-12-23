import type { AnalysisError } from "../domain/analysisErrorBase.js";
import {
  AnalysisInputError,
  AnalysisTargetFailureError,
  unsupportedTarget,
} from "../domain/analysisErrorCore.js";
import { boundedList, describeBoundedList } from "../domain/boundedList.js";
import {
  decodeSoliditySourceMap,
  type SoliditySourceMapFailure,
} from "../domain/evm/soliditySourceMap.js";
import {
  soliditySourceMapBudgetLimit,
  type MapSoliditySourceInput,
} from "../domain/evm/soliditySourceMapInspection.js";
import { SOLIDITY_SOURCE_MAP_PROVIDER } from "../domain/investigationProviders.js";
import { parseJsonWithDuplicatePolicy } from "../domain/jsonDuplicateMember.js";
import { err, ok } from "../domain/result.js";
import { decodeStrictUtf8 } from "../domain/strictUtf8.js";
import type { ExecutionOptions } from "../ports/AnalysisProvider.js";
import type { SoliditySourceMapPort } from "../ports/evm/SoliditySourceMapPort.js";
import { classifyProviderFailure } from "../providers/classifyProviderFailure.js";
import {
  artifactFileSizeConstraintFor,
  offlineArtifactFailureDialect,
} from "../providers/offlineArtifactFailure.js";
import {
  artifactFilePrimaryFacts,
  ArtifactResourceScope,
  assertArtifactReadActive,
  closeArtifactScope,
  completedStableArtifactObservation,
  projectStableArtifactFailure,
  readStableArtifact,
  yieldArtifactRead,
  type ArtifactFilePrimaryFacts,
} from "../resources/index.js";
import { ipfsFileCid } from "./IpfsFileHash.js";

const OPERATION = "map_solidity_source";
const FORMAT = "solidity-standard-json";
const LISTED_CONTRACTS = 20;

const LIMITATIONS = [
  "Positions are what the compiler attributed to each instruction. They are not runtime observations or decompiled pseudocode, and optimized or viaIR maps can be coarse.",
  "A modifier depth of 0 does not prove that no modifier applies: viaIR output can report 0 throughout.",
  "PCs refer to the bytecode object in this artifact. A deployed contract can differ, and no on-chain code was compared.",
  "Entry and instruction counts catch only some mismatched maps. An artifact edited to be inconsistent is not detected.",
] as const;

interface SelectedFile {
  readonly path: string;
  readonly field: readonly (string | number)[];
  readonly budget: "max_artifact_bytes" | "max_source_bytes";
  readonly maximum: number;
}

interface CompletedRead {
  readonly file: SelectedFile;
  readonly identity: { readonly sha256: string; readonly bytes: number };
}

interface SuppliedSource {
  readonly name: string;
  readonly path: string;
  readonly bytes: Uint8Array;
  readonly identity: { readonly sha256: string; readonly bytes: number };
}

export class SoliditySourceMapProvider implements SoliditySourceMapPort {
  readonly identity = SOLIDITY_SOURCE_MAP_PROVIDER;
  readonly #resources = new ArtifactResourceScope();

  close(): Promise<void> {
    return closeArtifactScope(
      this.#resources,
      SOLIDITY_SOURCE_MAP_PROVIDER,
      OPERATION,
    );
  }

  async inspect(input: MapSoliditySourceInput, options?: ExecutionOptions) {
    const artifactFile: SelectedFile = {
      path: input.path,
      field: ["path"],
      budget: "max_artifact_bytes",
      maximum: input.max_artifact_bytes,
    };
    let current = artifactFile;
    let observed: { sha256: string; bytes: number } | undefined;
    const completed: CompletedRead[] = [];
    const read = async (file: SelectedFile) => {
      current = file;
      observed = undefined;
      const snapshot = await readStableArtifact(
        file.path,
        file.maximum,
        options?.signal,
        undefined,
        this.#resources,
      );
      const identity = {
        sha256: snapshot.sha256,
        bytes: snapshot.bytes.length,
      };
      observed = identity;
      assertArtifactReadActive(options?.signal);
      completed.push({ file, identity });
      return { bytes: snapshot.bytes, identity };
    };
    try {
      return await this.#resources.run(async () => {
        const artifact = await read(artifactFile);
        const compilerOutput = parseCompilerOutput(input.path, artifact.bytes);
        const supplied: SuppliedSource[] = [];
        for (const [index, { name, path }] of (input.sources ?? []).entries())
          supplied.push({
            name,
            path,
            ...(await read({
              path,
              field: ["sources", index, "path"],
              budget: "max_source_bytes",
              maximum: input.max_source_bytes,
            })),
          });
        current = artifactFile;
        observed = artifact.identity;
        const decoded = await decodeSoliditySourceMap(compilerOutput, {
          sourceUnit: input.source_unit,
          contract: input.contract,
          code: input.code,
          pcs: input.pcs,
          suppliedSources: new Map(
            supplied.map(({ name, bytes }) => [name, bytes]),
          ),
          ipfsCid: ipfsFileCid,
          maxSnippetBytes: input.max_snippet_bytes,
          checkpoint: () => yieldArtifactRead(options?.signal),
        });
        assertArtifactReadActive(options?.signal);
        if (!decoded.ok) throw decodingFailure(input, decoded.error);
        return ok({
          artifact: { path: input.path, ...artifact.identity },
          selection: {
            source_unit: input.source_unit,
            contract: input.contract,
            code: input.code,
          },
          ...decoded.value,
          sources: decoded.value.sources.map((binding, index) => ({
            ...binding,
            path: supplied[index]!.path,
            ...supplied[index]!.identity,
          })),
          limitations: [...LIMITATIONS],
        });
      });
    } catch (cause) {
      const facts = artifactFilePrimaryFacts(cause);
      const primary = classifyProviderFailure(
        facts.cause,
        sourceMapDialect(facts, current),
      );
      retainCompletedReads(
        primary,
        completed.filter(({ file }) => file !== current),
      );
      return err(
        projectStableArtifactFailure(
          cause,
          primary,
          current.path,
          SOLIDITY_SOURCE_MAP_PROVIDER.id,
          OPERATION,
          observed,
        ),
      );
    }
  }
}

const retainCompletedReads = (
  failure: AnalysisError,
  completed: readonly CompletedRead[],
): void => {
  for (const { file, identity } of completed) {
    const observation = completedStableArtifactObservation(
      undefined,
      file.path,
      identity,
    );
    if (observation !== undefined)
      failure.retainArgumentObservation(file.field.join("."), observation);
  }
};

const malformedArtifact = (path: string, detail: string, cause?: unknown) =>
  new AnalysisTargetFailureError(
    OPERATION,
    path,
    { kind: "malformed", format: FORMAT, detail },
    cause === undefined ? undefined : { cause },
  );

const parseCompilerOutput = (path: string, bytes: Uint8Array): unknown => {
  let text: string;
  try {
    text = decodeStrictUtf8(bytes, "strip-signature");
  } catch (cause: unknown) {
    throw malformedArtifact(path, "The file is not valid UTF-8.", cause);
  }
  const parsed = parseJsonWithDuplicatePolicy(text, "reject");
  if (parsed.ok) return parsed.value;
  if (parsed.duplicate !== undefined)
    throw malformedArtifact(
      path,
      `The JSON repeats the member ${JSON.stringify(parsed.duplicate.name)}, so a selection would be ambiguous.`,
    );
  throw malformedArtifact(path, "The file is not valid JSON.", parsed.cause);
};

const UNSUPPORTED_DETAIL = {
  code_not_requested:
    "The compiler output has no bytecode for the selected code kind. Recompile with evm.bytecode and evm.deployedBytecode in outputSelection.",
  source_map_not_requested:
    "The compiler output has no source map for the selected code kind. Recompile with evm.bytecode.sourceMap and evm.deployedBytecode.sourceMap in outputSelection.",
  no_bytecode:
    "The selected contract has no bytecode. Interfaces and abstract contracts produce none.",
  unlinked_bytecode:
    "The bytecode has unlinked library placeholders. Recompile with settings.libraries addresses.",
  eof_bytecode:
    "Container marker EF00 is outside the legacy flat-bytecode profile.",
} as const satisfies Record<
  Exclude<
    SoliditySourceMapFailure["kind"],
    "malformed_artifact" | "contract_not_found"
  >,
  string
>;

const decodingFailure = (
  input: MapSoliditySourceInput,
  failure: SoliditySourceMapFailure,
): AnalysisError => {
  if (failure.kind === "malformed_artifact")
    return malformedArtifact(input.path, failure.detail);
  if (failure.kind !== "contract_not_found")
    return unsupportedTarget(
      OPERATION,
      input.path,
      FORMAT,
      UNSUPPORTED_DETAIL[failure.kind],
    );
  const contracts =
    failure.available.length === 0
      ? "none"
      : describeBoundedList(
          boundedList(failure.available, LISTED_CONTRACTS),
          ", ",
        );
  return new AnalysisInputError(
    OPERATION,
    {
      conformsToInputContract: true,
      userMessage: `The compiler output has no contract ${input.contract} in source unit ${input.source_unit}.`,
      remediationAction: `Select source_unit and contract from: ${contracts}.`,
    },
    [{ path: ["contract"], reason: "invalid_value", observed: input.contract }],
  );
};

const sourceMapDialect = (
  facts: ArtifactFilePrimaryFacts,
  file: SelectedFile,
) =>
  offlineArtifactFailureDialect(facts, {
    providerId: SOLIDITY_SOURCE_MAP_PROVIDER.id,
    operation: OPERATION,
    path: file.path,
    field: file.field,
    description:
      file.budget === "max_artifact_bytes" ? "compiler output" : "source file",
    fallbackMessage: "Solidity source mapping failed.",
    fileSize: artifactFileSizeConstraintFor(
      OPERATION,
      file.budget === "max_artifact_bytes" ? FORMAT : "solidity-source",
      () => soliditySourceMapBudgetLimit(file.budget, file.maximum),
    ),
  });
