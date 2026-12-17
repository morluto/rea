import type { EvidenceRequestFrameInput } from "../domain/evidenceInputContract.js";
import type { Logger } from "pino";
import type { z } from "zod";

import type {
  AnalysisOperationPort,
  ExecutionOptions,
} from "../ports/AnalysisProvider.js";
import type { AnalysisViewRetention } from "../application/analysisView/AnalysisViewRetention.js";
import type { EvidenceLookup } from "../application/EvidenceInputResolver.js";
import type {
  EvidenceUnknownWriter,
  EvidenceWriter,
} from "../application/investigation/InvestigationRecordPort.js";
import type { AnalysisViewRequest } from "../domain/analysisView/analysisViewRequest.js";
import {
  toolContractEntry,
  type TOOL_CONTRACTS,
} from "../contracts/toolContracts.js";
import type { ToolContract } from "../contracts/toolContractTypes.js";
import type { AnalysisError } from "../domain/analysisErrorBase.js";
import type { Evidence } from "../domain/evidence.js";
import type { JsonValue } from "../domain/jsonValue.js";
import { invariantViolation } from "../domain/internalInvariant.js";
import { err, ok, type Result } from "../domain/result.js";
import type {
  CallToolResult,
  ServerContext,
} from "@modelcontextprotocol/server";
import {
  optionalProviderUnavailable,
  type OptionalProviderLoadFailure,
} from "../ports/OptionalObservationProviders.js";
import type { WithAdmittedAnalysis } from "./analysisAdmission.js";
import type { BinarySessionPort } from "../application/binary/BinarySessionPort.js";
import type { InvestigationWorkflowExecution } from "../application/investigation/InvestigationWorkflows.js";
import type { ArtifactResourceScope } from "../resources/index.js";
import {
  type AnalysisWorkflow,
  type AnalysisWorkflowOutcome,
  type AnalysisWorkflowOptions,
  type ApplicationWorkflow,
  type ApplicationWorkflowRequest,
  createAnalysisToolHandler,
  createApplicationToolHandler,
  createDerivedToolHandler,
  type DerivedAcquisition,
  type DerivedSources,
  createEvidenceToolHandler,
  createRetainedSummaryToolHandler,
  type RetainedSummaryOperation,
  createValueToolHandler,
  type ContractToolService,
  type ValueOutcome,
  type ValueToolRequest,
} from "./contractToolHandler.js";
import type { EvidenceMcpServer } from "./EvidenceMcpServer.js";
import type { ToolResultDelivery } from "./ToolResultDelivery.js";
import type { ExternalMutationAdmission } from "./externalMutationAdmission.js";
import {
  createProviderOperationToolHandler,
  type ProviderOperation,
  type ProviderOperationOptions,
} from "./providerOperationToolHandler.js";
import {
  createExternalMutationToolHandler,
  type ExternalMutation,
} from "./externalMutationToolHandler.js";
import {
  applicationToolRegistrationOptions,
  toolRegistrationOptions,
} from "./toolRegistrationOptions.js";

type CatalogContract = (typeof TOOL_CONTRACTS)[number];

export type CatalogToolName = CatalogContract["name"];

type ContractNamed<Name extends CatalogToolName> = Extract<
  CatalogContract,
  { readonly name: Name }
>;

type ContractInput<Name extends CatalogToolName> = z.output<
  ContractNamed<Name>["inputSchema"]
>;

export type ContractInputAdmission = "sdk" | "application";

type BindingModeKey =
  | "run"
  | "summary"
  | "value"
  | "derive"
  | "acquire"
  | "workflow"
  | "view"
  | "analyze"
  | "mutation"
  | "query"
  | "provider";

type ExclusiveBinding<Allowed extends BindingModeKey> = {
  readonly [Key in Exclude<BindingModeKey, Allowed>]?: never;
};

type EvidenceOperation<Input> = (
  input: Input,
  options: ExecutionOptions,
) => Promise<Result<Evidence, AnalysisError>>;

type EvidenceBinding<Input = unknown> = (
  | {
      readonly admission: "sdk";
      readonly run: EvidenceOperation<Input>;
    }
  | {
      readonly admission: "application";
      readonly run: EvidenceOperation<unknown>;
    }
) &
  ExclusiveBinding<"run"> & {
    /** Optional content added after contract validation and Evidence delivery. */
    readonly presentResult?: (
      result: CallToolResult,
      delivery: ToolResultDelivery,
    ) => CallToolResult;
    /**
     * The source a view's response-overflow recovery may name again, read from
     * the raw request, when the operation projects a view of other Evidence.
     */
    readonly viewSource?: (input: unknown) => JsonValue | undefined;
    readonly retainResult?: (input: unknown) => boolean;
    readonly unavailable?: OptionalProviderLoadFailure | undefined;
  };

type ValueOperation<Input> = (
  input: Input,
  request: ValueToolRequest,
) => Promise<ValueOutcome>;

type ValueBinding<Input = unknown> = {
  readonly admitted?: true;
  readonly presentResult?: (result: CallToolResult) => CallToolResult;
} & ExclusiveBinding<"value"> &
  (
    | {
        readonly admission: "sdk";
        readonly value: ValueOperation<Input>;
      }
    | {
        readonly admission: "application";
        readonly value: ValueOperation<unknown>;
      }
  );

type AnalysisQuery<Input> = (
  input: Input,
  analysis: AnalysisOperationPort,
  request: ValueToolRequest,
) => Promise<ValueOutcome>;

type QueryBinding<Input> = {
  readonly admission: "sdk";
  readonly query: AnalysisQuery<Input>;
} & ExclusiveBinding<"query">;

type ProviderBinding<Operation extends ProviderOperation> = {
  readonly admission: "sdk";
  readonly provider: ProviderOperationOptions & {
    readonly operation: Operation;
  };
} & ExclusiveBinding<"provider">;

type DerivedBinding = {
  readonly admission: ContractInputAdmission;
  readonly session: BinarySessionPort;
  readonly view?: ApplicationWorkflow["view"];
} & ExclusiveBinding<"derive" | "acquire" | "view"> &
  (
    | {
        readonly derive: (
          input: unknown,
          evidenceForAnalysis: BinarySessionPort["evidenceForAnalysis"],
          signal: AbortSignal,
        ) => Result<InvestigationWorkflowExecution, AnalysisError>;
        readonly acquire?: never;
        readonly resources?: never;
      }
    | {
        readonly resources: ArtifactResourceScope;
        readonly acquire: (
          input: unknown,
          sources: DerivedSources & {
            readonly resources: ArtifactResourceScope;
          },
        ) => ReturnType<DerivedAcquisition>;
        readonly derive?: never;
      }
  );

type RetainedSummaryBinding<Input> = RetainedSummaryOperation<Input> &
  ExclusiveBinding<"summary">;

type ApplicationWorkflowBinding<Input> = {
  readonly workflow: (
    input: Input,
    request: ApplicationWorkflowRequest,
  ) => Promise<Result<InvestigationWorkflowExecution, AnalysisError>>;
  readonly view?: (input: Input) => AnalysisViewRequest | undefined;
} & ExclusiveBinding<"workflow" | "view">;

type ApplicationBinding<Input = unknown> =
  | (ApplicationWorkflowBinding<Input> & { readonly admission: "sdk" })
  | (ApplicationWorkflowBinding<unknown> & {
      readonly admission: "application";
    });

type HasDeliveryDetail<Input> = string extends keyof Input
  ? false
  : "detail" extends keyof Input
    ? Input extends { readonly detail?: "complete" | "summary" | undefined }
      ? true
      : false
    : false;

type AnalysisBinding<Input> = {
  readonly admission: "sdk";
  readonly completionProgress?: AnalysisWorkflowOptions["completionProgress"];
} & ExclusiveBinding<"analyze"> &
  (HasDeliveryDetail<Input> extends true
    ? {
        readonly detail: "delivery";
        readonly analyze: AnalysisOperation<Omit<Input, "detail">>;
      }
    : {
        readonly detail?: never;
        readonly analyze: AnalysisOperation<Input>;
      });

type AnalysisOperation<Input> = (
  input: Input,
  analysis: AnalysisOperationPort,
  request: ApplicationWorkflowRequest,
) => Promise<Result<AnalysisWorkflowOutcome, AnalysisError>>;

type ExternalMutationBinding<Input> = {
  readonly admission: "sdk";
  readonly session: ExternalMutationAdmission | undefined;
  readonly mutation: ExternalMutation<Input>;
} & ExclusiveBinding<"mutation">;

export type ContractToolBinding<Name extends CatalogToolName> =
  | EvidenceBinding<EvidenceRequestFrameInput<ContractInput<Name>>>
  | ValueBinding<EvidenceRequestFrameInput<ContractInput<Name>>>
  | ApplicationBinding<EvidenceRequestFrameInput<ContractInput<Name>>>
  | DerivedBinding
  | AnalysisBinding<ContractInput<Name>>
  | ExternalMutationBinding<EvidenceRequestFrameInput<ContractInput<Name>>>
  | QueryBinding<ContractInput<Name>>
  | (Name extends ProviderOperation ? ProviderBinding<Name> : never)
  | (HasDeliveryDetail<ContractInput<Name>> extends true
      ? RetainedSummaryBinding<ContractInput<Name>>
      : never);

export type ContractToolBindings = {
  readonly [Name in CatalogToolName]?: ContractToolBinding<Name>;
};

export interface ContractToolDependencies {
  readonly logger: Logger;
  readonly recordEvidence?: EvidenceWriter["recordEvidence"] | undefined;
  readonly recordEvidenceWithUnknown?:
    | EvidenceUnknownWriter["recordEvidenceWithUnknown"]
    | undefined;
  readonly evidenceById?: EvidenceLookup | undefined;
  readonly withAdmittedAnalysis?: WithAdmittedAnalysis | undefined;
}

const derivedAcquisition = (binding: DerivedBinding): DerivedAcquisition => {
  if (binding.acquire !== undefined) {
    const { acquire, resources } = binding;
    return (input, sources) => acquire(input, { ...sources, resources });
  }
  const { derive } = binding;
  return async (input, { evidenceForAnalysis, signal }) =>
    ok(() => derive(input, evidenceForAnalysis, signal));
};

const unavailableToolHandler =
  (
    server: EvidenceMcpServer,
    contract: ToolContract,
    failure: OptionalProviderLoadFailure,
  ) =>
  async (): Promise<CallToolResult> =>
    server.delivery.toCallToolResult(
      err(optionalProviderUnavailable(failure, contract.name)),
      contract,
    );

const requiredAdmission = (
  admission: WithAdmittedAnalysis | undefined,
  name: string,
): WithAdmittedAnalysis => {
  if (admission === undefined)
    throw invariantViolation(
      `MCP tool ${name} runs on admitted analysis, but the server admits none`,
    );
  return admission;
};

const analysisQuery =
  (query: AnalysisQuery<unknown>, name: string) =>
  (
    input: unknown,
    request: ValueToolRequest & { readonly analysis?: AnalysisOperationPort },
  ): Promise<ValueOutcome> => {
    if (request.analysis === undefined)
      throw invariantViolation(
        `MCP tool ${name} reads admitted analysis, but admission granted none`,
      );
    return query(input, request.analysis, request);
  };

export const contractServiceBindings = <Name extends CatalogToolName>(
  service: ContractToolService<Name>,
  names: readonly Name[],
  admission: ContractInputAdmission = "sdk",
): ContractToolBindings =>
  Object.fromEntries(
    names.map((name) => [
      name,
      {
        admission,
        run: (input: unknown, options: ExecutionOptions) =>
          service.execute(name, input, options),
      },
    ]),
  );

type SummaryContract = ToolContract<
  string,
  z.ZodType<
    Readonly<Record<string, unknown>> & {
      readonly detail?: "complete" | "summary" | undefined;
    }
  >
>;

type ErasedContractBinding =
  | EvidenceBinding
  | ValueBinding
  | ApplicationBinding
  | DerivedBinding
  | ({
      readonly admission: "sdk";
      readonly analyze: AnalysisWorkflow;
    } & ExclusiveBinding<"analyze"> &
      AnalysisWorkflowOptions)
  | ExternalMutationBinding<unknown>
  | QueryBinding<unknown>
  | ProviderBinding<ProviderOperation>
  | RetainedSummaryBinding<Readonly<Record<string, unknown>>>;

const createContractBindingHandler = (
  server: EvidenceMcpServer,
  contract: CatalogContract,
  binding: ErasedContractBinding,
  dependencies: ContractToolDependencies,
  retention: AnalysisViewRetention,
): ((input: unknown, context: ServerContext) => Promise<CallToolResult>) => {
  const {
    logger,
    recordEvidence,
    recordEvidenceWithUnknown,
    evidenceById,
    withAdmittedAnalysis,
  } = dependencies;
  if (binding.run !== undefined && binding.unavailable !== undefined)
    return unavailableToolHandler(server, contract, binding.unavailable);
  if (binding.provider !== undefined)
    return createProviderOperationToolHandler(
      server,
      binding.provider.operation,
      binding.provider,
      {
        logger,
        recordEvidence,
        evidenceById,
        withAdmittedAnalysis: requiredAdmission(
          withAdmittedAnalysis,
          contract.name,
        ),
      },
    )(contract);
  if (binding.mutation !== undefined)
    return createExternalMutationToolHandler(
      server,
      binding.session,
      binding.mutation,
      logger,
      retention,
    )(contract);
  if (binding.analyze !== undefined)
    return createAnalysisToolHandler(
      server,
      binding.analyze,
      logger,
      retention,
      requiredAdmission(withAdmittedAnalysis, contract.name),
      {
        detail: binding.detail,
        completionProgress: binding.completionProgress,
      },
    )(contract);
  if (binding.query !== undefined)
    return createValueToolHandler(
      server,
      analysisQuery(binding.query, contract.name),
      logger,
      requiredAdmission(withAdmittedAnalysis, contract.name),
      recordEvidence,
    )(contract);
  if (binding.value !== undefined)
    return createValueToolHandler(
      server,
      binding.value,
      logger,
      binding.admitted === true ? withAdmittedAnalysis : undefined,
      recordEvidence,
    )(contract);
  if (binding.workflow !== undefined)
    return createApplicationToolHandler(
      server,
      binding,
      logger,
      {
        recordEvidence,
        recordEvidenceWithUnknown,
        evidenceById,
      },
      withAdmittedAnalysis,
    )(contract);
  if (binding.derive !== undefined || binding.acquire !== undefined)
    return createDerivedToolHandler(
      server,
      binding.session,
      derivedAcquisition(binding),
      logger,
      binding.view,
    )(contract);
  if (binding.run !== undefined)
    return createEvidenceToolHandler(
      server,
      binding.run,
      logger,
      recordEvidence,
      withAdmittedAnalysis,
      binding.viewSource,
      binding.retainResult,
    )(contract);
  return createRetainedSummaryToolHandler(
    server,
    contract as SummaryContract,
    binding,
    logger,
    retention,
    withAdmittedAnalysis,
  );
};

export const registerContractTools = (
  server: EvidenceMcpServer,
  bindings: ContractToolBindings,
  dependencies: ContractToolDependencies,
): void => {
  const retention: AnalysisViewRetention = {
    recordEvidence: dependencies.recordEvidence,
    evidenceById: dependencies.evidenceById,
  };
  const table: Readonly<Record<string, ErasedContractBinding | undefined>> =
    bindings as never;
  const matched: {
    readonly contract: CatalogContract;
    readonly index: number;
    readonly binding: ErasedContractBinding;
  }[] = [];
  const unbound: string[] = [];
  for (const name of Object.keys(table)) {
    const binding = table[name];
    if (binding === undefined) continue;
    const entry = toolContractEntry(name);
    if (entry === undefined) unbound.push(name);
    else
      matched.push({ contract: entry.contract, index: entry.index, binding });
  }
  matched.sort((left, right) => left.index - right.index);
  for (const { contract, binding } of matched) {
    if (
      binding.provider !== undefined &&
      binding.provider.operation !== contract.name
    )
      throw invariantViolation(
        `MCP tool ${contract.name} binds provider operation ${binding.provider.operation}`,
      );
    const registration =
      binding.admission === "sdk"
        ? toolRegistrationOptions(contract)
        : applicationToolRegistrationOptions(contract);
    const handler = createContractBindingHandler(
      server,
      contract,
      binding,
      dependencies,
      retention,
    );
    const present =
      binding.value !== undefined || binding.run !== undefined
        ? binding.presentResult
        : undefined;
    server.registerTool(
      contract.name,
      registration,
      present === undefined
        ? handler
        : async (input: unknown, context: ServerContext) =>
            present(await handler(input, context), server.delivery),
    );
  }
  if (unbound.length > 0)
    throw invariantViolation(
      `MCP tool bindings name no registered contract: ${unbound.join(", ")}`,
    );
};
