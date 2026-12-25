import type { AnalysisOperation } from "../ports/AnalysisProvider.js";
import { compareUnicodeCodePoints } from "../domain/unicodeCodePointOrder.js";

interface OperationAlternative {
  readonly operation: AnalysisOperation;
  readonly observes: string;
}

interface OperationAlternativeRelation {
  readonly question: string;
  readonly alternatives: readonly OperationAlternative[];
  readonly limitation: string;
}

const INSTRUCTION_OBSERVATIONS: OperationAlternativeRelation = {
  question: "instruction-level questions",
  alternatives: [
    {
      operation: "inspect_native_instruction",
      observes:
        "the decoded instruction or data at one exact address, with its length and static flow",
    },
    {
      operation: "read_function_instructions",
      observes: "one analyzed procedure's instruction listing in address order",
    },
    {
      operation: "procedure_assembly",
      observes: "one analyzed procedure's assembly text",
    },
  ],
  limitation:
    "None navigates arbitrary analyzed objects such as data or addresses outside a procedure, and neither listing order nor address plus length proves executed control flow.",
};

const OPERATION_ALTERNATIVES: ReadonlyMap<
  string,
  OperationAlternativeRelation
> = new Map<AnalysisOperation, OperationAlternativeRelation>([
  ["next_address", INSTRUCTION_OBSERVATIONS],
  ["prev_address", INSTRUCTION_OBSERVATIONS],
]);

export interface OfferedOperationAlternatives {
  readonly operations: readonly AnalysisOperation[];
  readonly remediation: string;
}

export const offeredOperationAlternatives = (
  operation: string,
  isOffered: (alternative: AnalysisOperation) => boolean,
): OfferedOperationAlternatives | undefined => {
  const relation = OPERATION_ALTERNATIVES.get(operation);
  if (relation === undefined) return undefined;
  const offered = relation.alternatives.filter((alternative) =>
    isOffered(alternative.operation),
  );
  if (offered.length === 0) return undefined;
  const described = offered.map(
    ({ operation: alternative, observes }) => `${alternative} (${observes})`,
  );
  const listed =
    described.length === 1
      ? described[0]
      : `${described.slice(0, -1).join(", ")} and ${described.at(-1)}`;
  return {
    operations: offered.map((alternative) => alternative.operation),
    remediation: `For ${relation.question}, the current provider offers ${listed}. ${relation.limitation} Running ${operation} itself requires a provider that declares it.`,
  };
};

export interface ProviderAlternative {
  readonly providerId: string;
}

export const alternativeProviderFor = (
  operation: string,
  candidates: readonly Readonly<{
    provider: Readonly<{ id: string }>;
    available: boolean;
    targetSupported: boolean;
    operations: readonly {
      readonly operation: string;
      readonly available: boolean;
    }[];
  }>[],
): ProviderAlternative | undefined => {
  const qualifying = candidates
    .filter(
      (candidate) =>
        candidate.available &&
        candidate.targetSupported &&
        candidate.operations.some(
          (declared) => declared.operation === operation && declared.available,
        ),
    )
    .map((candidate) => candidate.provider.id)
    .sort(compareUnicodeCodePoints);
  const [providerId] = qualifying;
  return providerId === undefined ? undefined : { providerId };
};
