import {
  AnalysisCapabilityUnavailableError,
  AnalysisInputError,
} from "../domain/analysisErrorCore.js";
import {
  keccak256Available,
  parseSolidityAbi,
  type SolidityAbi,
  type SolidityAbiFailure,
} from "../domain/evm/solidityAbi.js";
import {
  matchAbiPayload,
  type AbiPayloadFailure,
} from "../domain/evm/solidityAbiMatch.js";
import {
  abiPayloadSelection,
  solidityAbiPayloadBudgetLimit,
  type DecodeSolidityAbiPayloadInput,
  type SolidityAbiPayload,
} from "../domain/evm/solidityAbiPayload.js";
import { SOLIDITY_ABI_PAYLOAD_PROVIDER } from "../domain/investigationProviders.js";
import { malformedInput, unrecognizedInput } from "../domain/parseFailure.js";
import { err } from "../domain/result.js";
import { decodeStrictUtf8 } from "../domain/strictUtf8.js";
import { sha256Hex } from "../kernel/sha256Hex.js";
import type { ExecutionOptions } from "../ports/AnalysisProvider.js";
import type { SolidityAbiPayloadPort } from "../ports/evm/SolidityAbiPayloadPort.js";
import {
  ArtifactResourceScope,
  closeArtifactScope,
} from "../resources/index.js";
import {
  inspectCallerFiles,
  type CallerFile,
} from "./CallerFilesInspection.js";
import { decodeEvmBytecodeCarrier } from "./EvmBytecodeCarrier.js";

const OPERATION = "decode_solidity_abi_payload";
const ABI_FORMAT = "solidity-abi";
const PAYLOAD_FORMAT = "evm-abi-payload";

const LIMITATIONS = [
  "Names and types come from the caller-selected ABI or Solidity's built-in errors. They are not checked against any bytecode, contract, transaction or chain.",
  "A selector match does not prove which function or error was meant; four-byte selectors can collide. An anonymous event has no identifier, so it is a candidate only by topic count and only when no named event matches.",
  "Indexed strings, bytes, arrays and tuples are stored as hashes; their original contents cannot be recovered from the log.",
] as const;

const ABI_FAILURES: Readonly<Record<SolidityAbiFailure, () => Error>> = {
  invalid_json: () =>
    malformedInput(ABI_FORMAT, "The ABI file is not valid UTF-8 JSON."),
  duplicate_json_member: () =>
    malformedInput(
      ABI_FORMAT,
      "A JSON object in the ABI file repeats a member name, so its declarations conflict.",
    ),
  unrecognized_shape: () =>
    unrecognizedInput(
      ABI_FORMAT,
      "Expected a JSON ABI array, an artifact with an abi array, or solc metadata with output.abi.",
    ),
  ambiguous_shape: () =>
    unrecognizedInput(
      ABI_FORMAT,
      "The file has both abi and output.abi arrays. Select a file with only the intended ABI.",
    ),
};

const readAbi = (bytes: Uint8Array): SolidityAbi => {
  let text: string;
  try {
    text = decodeStrictUtf8(bytes, "preserve");
  } catch {
    throw ABI_FAILURES.invalid_json();
  }
  const abi = parseSolidityAbi(text);
  if (!abi.ok) throw ABI_FAILURES[abi.error]();
  return abi.value;
};

const FUNCTION_FAILURES: Readonly<
  Record<
    AbiPayloadFailure,
    { readonly problem: string; readonly remediationAction: string }
  >
> = {
  function_not_in_abi: {
    problem: "The selected ABI has no usable function with the signature",
    remediationAction:
      "Set function to a canonical signature from the ABI: the name and parameter types only, without spaces, parameter names or return types, for example balanceOf(address). Write uint256 rather than uint, and a struct as its field types in parentheses.",
  },
  function_outputs_unusable: {
    problem:
      "The selected ABI declares return types that REA cannot decode for",
    remediationAction:
      "Select an ABI file whose outputs for this function are valid compiler-emitted ABI types. Fixed-point types are not supported. Calldata for this function can still be decoded.",
  },
};

const functionFailure = (
  failure: AbiPayloadFailure,
  signature: string | undefined,
): AnalysisInputError => {
  const { problem, remediationAction } = FUNCTION_FAILURES[failure];
  return new AnalysisInputError(
    OPERATION,
    {
      conformsToInputContract: true,
      userMessage: `${problem} ${JSON.stringify(signature)}.`,
      remediationAction,
    },
    [{ path: ["function"], reason: "invalid_value" }],
  );
};

const keccakUnavailable = (): AnalysisCapabilityUnavailableError =>
  new AnalysisCapabilityUnavailableError(
    SOLIDITY_ABI_PAYLOAD_PROVIDER.id,
    OPERATION,
    "This Node.js was built without the Keccak-256 hash that Solidity ABI identifiers need.",
    {
      retry: "change_first",
      userMessage:
        "The Node.js running REA does not provide the Keccak-256 hash needed to read Solidity ABIs. Other REA tools still work.",
      remediationAction:
        "Tell the user that decoding Solidity ABIs needs a different Node.js, and ask before changing it. The official Node.js 24 build from nodejs.org includes Keccak-256.",
    },
  );

export class SolidityAbiPayloadProvider implements SolidityAbiPayloadPort {
  readonly identity = SOLIDITY_ABI_PAYLOAD_PROVIDER;
  readonly #resources = new ArtifactResourceScope();

  close(): Promise<void> {
    return closeArtifactScope(
      this.#resources,
      SOLIDITY_ABI_PAYLOAD_PROVIDER,
      OPERATION,
    );
  }

  async inspect(
    input: DecodeSolidityAbiPayloadInput,
    options?: ExecutionOptions,
  ) {
    if (!keccak256Available()) return err(keccakUnavailable());
    const abiFile: CallerFile = {
      path: input.abi_path,
      field: "abi_path",
      description: "ABI file",
      format: ABI_FORMAT,
      limit: solidityAbiPayloadBudgetLimit(
        "max_abi_bytes",
        input.max_abi_bytes,
      ),
    };
    const payloadFile: CallerFile = {
      path: input.path,
      field: "path",
      description: "payload file",
      format: PAYLOAD_FORMAT,
      limit: solidityAbiPayloadBudgetLimit(
        "max_file_bytes",
        input.max_file_bytes,
      ),
    };
    return inspectCallerFiles<SolidityAbiPayload>(
      {
        resources: this.#resources,
        providerId: SOLIDITY_ABI_PAYLOAD_PROVIDER.id,
        operation: OPERATION,
        fallbackMessage: "Solidity ABI payload decoding failed.",
        first: abiFile,
        decodeLimit: solidityAbiPayloadBudgetLimit(
          "max_decoded_words",
          input.max_decoded_words,
        ),
      },
      options,
      async (read) => {
        const abiSource = await read(abiFile);
        const { shape, entries, items, rejected } = readAbi(abiSource.bytes);
        const source = await read(payloadFile);
        const payload = decodeEvmBytecodeCarrier(source.bytes, input.encoding);
        const matched = matchAbiPayload(
          items,
          payload,
          abiPayloadSelection(input),
          input.max_decoded_words,
        );
        if (!matched.ok) throw functionFailure(matched.error, input.function);
        return {
          artifact: { ...source.identity, encoding: input.encoding },
          payload: {
            role: input.role,
            sha256: sha256Hex(payload),
            bytes: payload.length,
          },
          abi: { ...abiSource.identity, shape, entries, rejected },
          ...matched.value,
          limitations: [...LIMITATIONS],
        };
      },
    );
  }
}
