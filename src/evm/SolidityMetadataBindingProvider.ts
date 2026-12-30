import {
  bindMetadataCommitment,
  solidityMetadataBudgetLimit,
  type SolidityMetadataVerification,
  type VerifySolidityMetadataInput,
} from "../domain/evm/solidityMetadataBinding.js";
import { SOLIDITY_METADATA_BINDING_PROVIDER } from "../domain/investigationProviders.js";
import { sha256Hex } from "../kernel/sha256Hex.js";
import type { ExecutionOptions } from "../ports/AnalysisProvider.js";
import type { SolidityMetadataBindingPort } from "../ports/evm/SolidityMetadataBindingPort.js";
import {
  ArtifactResourceScope,
  closeArtifactScope,
} from "../resources/index.js";
import {
  inspectCallerFiles,
  type CallerFile,
} from "./CallerFilesInspection.js";
import { decodeEvmBytecodeCarrier } from "./EvmBytecodeCarrier.js";
import { ipfsFileMultihash } from "./IpfsFileHash.js";
import { inspectSolidityMetadata } from "./SolidityMetadata.js";

const OPERATION = "verify_solidity_metadata";
const FORMAT = "evm-bytecode";

const LIMITATIONS = [
  "A match shows only that these exact metadata bytes have the hash recorded at the end of the selected bytecode. It does not verify source code, compilation, deployment or who produced either file.",
  "Only IPFS commitments are compared; Swarm (bzzr0, bzzr1) commitments stay unverified. A reformatted or newline-terminated copy of the metadata is a different file and does not match.",
  "Source URLs and hashes inside the metadata are not read or retrieved.",
] as const;

export class SolidityMetadataBindingProvider implements SolidityMetadataBindingPort {
  readonly identity = SOLIDITY_METADATA_BINDING_PROVIDER;
  readonly #resources = new ArtifactResourceScope();

  close(): Promise<void> {
    return closeArtifactScope(
      this.#resources,
      SOLIDITY_METADATA_BINDING_PROVIDER,
      OPERATION,
    );
  }

  inspect(input: VerifySolidityMetadataInput, options?: ExecutionOptions) {
    const carrierFile: CallerFile = {
      path: input.path,
      field: "path",
      description: "bytecode carrier",
      format: FORMAT,
      limit: solidityMetadataBudgetLimit(
        "max_file_bytes",
        input.max_file_bytes,
      ),
    };
    const metadataFile: CallerFile = {
      path: input.metadata_path,
      field: "metadata_path",
      description: "metadata file",
      format: FORMAT,
      limit: solidityMetadataBudgetLimit(
        "max_metadata_bytes",
        input.max_metadata_bytes,
      ),
    };
    return inspectCallerFiles<SolidityMetadataVerification>(
      {
        resources: this.#resources,
        providerId: SOLIDITY_METADATA_BINDING_PROVIDER.id,
        operation: OPERATION,
        fallbackMessage: "Solidity metadata verification failed.",
        first: carrierFile,
      },
      options?.signal,
      async (read) => {
        const carrier = await read(carrierFile);
        const code = decodeEvmBytecodeCarrier(carrier.bytes, input.encoding);
        const metadata = await read(metadataFile);
        const trailer = inspectSolidityMetadata(code);
        return {
          artifact: { ...carrier.identity, encoding: input.encoding },
          bytecode: { sha256: sha256Hex(code), bytes: code.length },
          metadata_file: metadata.identity,
          trailer,
          binding: bindMetadataCommitment(trailer, () =>
            ipfsFileMultihash(metadata.bytes),
          ),
          limitations: [...LIMITATIONS],
        };
      },
    );
  }
}
