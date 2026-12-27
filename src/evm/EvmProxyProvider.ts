import { AnalysisTargetFailureError } from "../domain/analysisErrorCore.js";
import {
  evmProxyBudgetLimit,
  deriveProxyFacts,
  followProxyChain,
  type EvmProxyPartialObservation,
  type InspectEvmProxyInput,
} from "../domain/evm/evmProxy.js";
import { decodeLimit } from "../domain/parseFailure.js";
import { parseLimitConstraint } from "../domain/parseFailureAnalysisError.js";
import { EVM_PROXY_PROVIDER } from "../domain/investigationProviders.js";
import { err, ok } from "../domain/result.js";
import { sha256Hex } from "../kernel/sha256Hex.js";
import type { ExecutionOptions } from "../ports/AnalysisProvider.js";
import type { EvmProxyPort } from "../ports/evm/EvmProxyPort.js";
import { classifyProviderFailure } from "../providers/classifyProviderFailure.js";
import { offlineArtifactFailureDialect } from "../providers/offlineArtifactFailure.js";
import {
  artifactFilePrimaryFacts,
  type ArtifactFilePrimaryFacts,
  ArtifactResourceScope,
  assertArtifactReadActive,
  closeArtifactScope,
  completedStableArtifactObservation,
  projectStableArtifactFailure,
  readStableArtifact,
  type RequestField,
  type StableArtifactFileSystem,
} from "../resources/index.js";
import {
  decodeEvmBytecodeCarrier,
  EvmCarrierFailure,
} from "./EvmBytecodeCarrier.js";

const OPERATION = "inspect_evm_proxy";

const EVM_PROXY_LIMITATIONS = [
  "Only the exact 45-byte ERC-1167 runtime is recognized; shortened-address clones and other proxy patterns are not, so none_recognized does not show the code is not a proxy.",
  "Edges are inferred from the selected bytes and caller-supplied slot words. Deployment, snapshot authenticity, whether bytecode belongs to its snapshot account and any executed delegatecall are not established.",
  "A supplied chain step means the caller provided an artifact for that account, chain and block; it does not verify the relationship on chain.",
  "A delegated account runs with its caller's storage, so only its bytecode edge is followed from there, not the slot words recorded for it.",
  "A beacon's implementation is not resolved; implementation() is never called.",
] as const;

export class EvmProxyProvider implements EvmProxyPort {
  readonly identity = EVM_PROXY_PROVIDER;
  readonly #resources = new ArtifactResourceScope();
  readonly #fileSystem: StableArtifactFileSystem | undefined;

  constructor(options?: { readonly fileSystem?: StableArtifactFileSystem }) {
    this.#fileSystem = options?.fileSystem;
  }

  close(): Promise<void> {
    return closeArtifactScope(this.#resources, EVM_PROXY_PROVIDER, OPERATION);
  }

  async inspect(input: InspectEvmProxyInput, options?: ExecutionOptions) {
    let path = input.path;
    let field: RequestField = "path";
    let observed: { sha256: string; bytes: number } | undefined;
    let used = 0;
    let budget: CarrierBudget = {
      name: "max_file_bytes",
      maximum: input.max_file_bytes,
      used: 0,
    };
    const completed: ReturnType<typeof followedAccount>[] = [];
    const read = async (selected: Parameters<typeof followedAccount>[0]) => {
      path = selected.path;
      observed = undefined;
      const remaining = input.max_total_bytes - used;
      budget =
        remaining < input.max_file_bytes
          ? {
              name: "max_total_bytes",
              maximum: input.max_total_bytes,
              used,
              isLast: selected === (input.related?.at(-1) ?? input),
            }
          : { name: "max_file_bytes", maximum: input.max_file_bytes, used: 0 };
      const carrier = await readStableArtifact(
        selected.path,
        Math.min(remaining, input.max_file_bytes),
        options?.signal,
        this.#fileSystem,
        this.#resources,
      );
      observed = { sha256: carrier.sha256, bytes: carrier.bytes.length };
      used += carrier.bytes.length;
      assertArtifactReadActive(options?.signal);
      const account = followedAccount(selected, carrier);
      completed.push(account);
      observed = undefined;
      return account;
    };
    try {
      return await this.#resources.run(async () => {
        const root = await read(input);
        const accounts = [];
        for (const [index, entry] of (input.related ?? []).entries()) {
          field = ["related", index, "path"];
          accounts.push(await read(entry));
        }
        const { chain, reached } = followProxyChain(root, accounts);
        return ok({
          ...root,
          related: accounts.map((account, index) => ({
            ...account,
            reached: reached[index] === true,
          })),
          chain,
          limitations: [...EVM_PROXY_LIMITATIONS],
        });
      });
    } catch (cause) {
      const facts = artifactFilePrimaryFacts(cause);
      const selected = { path, field, budget };
      const primary = classifyProviderFailure(
        facts.cause,
        evmProxyDialect(facts, selected),
      );
      if (completed.length > 0) {
        const failed = completedStableArtifactObservation(
          cause,
          path,
          observed,
        );
        primary.retainPartialObservation({
          kind: "evm-proxy-accounts",
          accounts: completed,
          failed_carrier:
            failed?.kind === "file-snapshot-hash" && failed.sha256 !== null
              ? { path, sha256: failed.sha256, bytes: failed.bytes }
              : null,
        } satisfies EvmProxyPartialObservation);
      }
      return err(
        projectStableArtifactFailure(
          cause,
          primary,
          path,
          EVM_PROXY_PROVIDER.id,
          OPERATION,
          observed,
        ),
      );
    }
  }
}

interface CarrierBudget {
  readonly name: "max_file_bytes" | "max_total_bytes";
  readonly maximum: number;
  readonly used: number;
  readonly isLast?: boolean;
}

const followedAccount = (
  selected: Pick<InspectEvmProxyInput, "path" | "encoding" | "snapshot">,
  carrier: { readonly sha256: string; readonly bytes: Uint8Array },
) => {
  const code = decodeEvmBytecodeCarrier(carrier.bytes, selected.encoding);
  return {
    artifact: {
      path: selected.path,
      sha256: carrier.sha256,
      bytes: carrier.bytes.length,
      encoding: selected.encoding,
    },
    bytecode: { sha256: sha256Hex(code), bytes: code.length },
    ...deriveProxyFacts(code, selected.snapshot),
  };
};

const evmProxyDialect = (
  facts: ArtifactFilePrimaryFacts,
  input: Pick<InspectEvmProxyInput, "path"> & {
    readonly field: RequestField;
    readonly budget: CarrierBudget;
  },
) =>
  offlineArtifactFailureDialect(facts, {
    providerId: EVM_PROXY_PROVIDER.id,
    operation: OPERATION,
    path: input.path,
    field: input.field,
    description: "bytecode carrier",
    fallbackMessage: "EVM proxy inspection failed.",
    recognise: (failure) =>
      failure instanceof EvmCarrierFailure
        ? new AnalysisTargetFailureError(OPERATION, input.path, {
            kind: "malformed",
            format: "evm-bytecode",
            detail: failure.message,
          })
        : undefined,
    fileSize: (failure) => {
      const { name, maximum, used, isLast } = input.budget;
      const observed = used + Number(failure.observedBytes);
      const required =
        Number.isSafeInteger(observed) && isLast !== false
          ? observed
          : undefined;
      const limit = evmProxyBudgetLimit(name, maximum);
      return parseLimitConstraint(
        OPERATION,
        "file-size",
        decodeLimit(
          "evm-bytecode",
          failure.message,
          {
            name,
            maximum,
            ...(required === undefined ? {} : { required }),
          },
          { cause: failure },
        ),
        {
          retryable: false,
          limit:
            required === undefined
              ? limit
              : { ...limit, required_value: required },
        },
      );
    },
  });
