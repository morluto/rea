import type { CliDeliveryDetail } from "./analysisEvidenceDeliveryOptions.js";
import type { z } from "zod";

import type { AnalysisError } from "../domain/analysisErrorBase.js";
import type { AnalysisInputError } from "../domain/analysisErrorCore.js";
import type { AnalysisViewRequest } from "../domain/analysisView/analysisViewRequest.js";
import type { CallerInputPaths } from "../domain/evidence.js";
import type { Result } from "../domain/result.js";
import type { CliSelectorKind } from "./analysisSelector.js";

export interface ProjectedContract<Name extends string = string> {
  readonly name: Name;
  readonly cli?: true;
  readonly inputSchema:
    | z.ZodObject
    | z.ZodDiscriminatedUnion<readonly z.ZodObject[]>
    | z.ZodUnion<readonly z.ZodObject[]>;
  readonly outputSchema?: z.ZodType;
  readonly effects?: { readonly idempotent: boolean };
}

export interface DocumentContract<Name extends string = string> {
  readonly name: Name;
  readonly cli?: true;
  readonly inputSchema: z.ZodType;
}

export type ContractField<Contract extends DocumentContract> =
  | (keyof z.input<Contract["inputSchema"]> & string)
  | (BranchKey<z.input<Contract["inputSchema"]>> & string);

type BranchKey<Input> = Input extends unknown ? keyof Input : never;

export type CliJsonInputCheck = (
  value: unknown,
) => Result<unknown, AnalysisError>;

export type CliCheckedJsonInputs<Checks> = {
  readonly [Key in keyof Checks]?: Checks[Key] extends (
    value: unknown,
  ) => Result<infer Value, AnalysisError>
    ? Value
    : never;
};

export interface CliFieldProjection {
  readonly name?: string;
  readonly alias?: string;
  readonly description?: string;
}

export interface CliMemberProjection extends CliFieldProjection {
  readonly callerPath?: true;
}

export interface CliFlattenedMembers {
  readonly [member: string]:
    | CliMemberProjection
    | { readonly flatten: CliFlattenedMembers };
}

export interface CliContractFieldProjection extends CliFieldProjection {
  readonly default?: string | number | boolean;
}

export interface CliContractProjection<
  Field extends string,
  CliOptions extends CliOptionShape = CliOptionShape,
> {
  readonly command?: string;
  readonly description: string;
  readonly inputBranches?: CliInputBranches<Field>;
  readonly positionals?: readonly Field[];
  readonly selectorOptions?: { readonly [Key in Field]?: CliSelectorOption };
  readonly callerPaths?: readonly Field[];
  readonly jsonText?: readonly Field[];
  readonly runtimeJson?: { readonly [Key in Field]?: string };
  readonly jsonInputs?: { readonly [Key in Field]?: string };
  readonly jsonInputChecks?: { readonly [Key in Field]?: CliJsonInputCheck };
  readonly nullFlags?: { readonly [Key in Field]?: CliNullFlag };
  readonly sessionTarget?: CliSessionTarget;
  readonly evidenceTargets?: CliEvidenceTargets<Field>;
  readonly flatten?: { readonly [Key in Field]?: CliFlattenedMembers };
  readonly fields?: { readonly [Key in Field]?: CliContractFieldProjection };
  readonly omit?: { readonly [Key in Field]?: string };
  readonly crossFieldRules?: "argv";
  readonly evidenceDelivery?: true;
  readonly viewDelivery?: CliViewDelivery;
  readonly cliOptions?: CliOptions;
  readonly cliPositionals?: readonly (keyof CliOptions & string)[];
  readonly handlerFields?: readonly Field[];
  readonly cliOptionDependencies?: Readonly<
    Partial<Record<keyof CliOptions & string, readonly string[]>>
  >;
  readonly operationBy?: CliOperationChoice<keyof CliOptions & string>;
  readonly fieldGroups?: Readonly<Record<string, CliFieldGroup<Field>>>;
}

export interface CliFieldGroup<Field extends string = string> {
  readonly fields: readonly [Field, ...Field[]];
  readonly description: string;
  readonly invalidJson: string;
}

export interface CliInputBranches<Field extends string = string> {
  readonly field: Field;
  readonly values: readonly [string, ...string[]];
}

export interface CliOperationChoice<Option extends string = string> {
  readonly option: Option;
  readonly contracts: Readonly<Record<string, ProjectedContract>>;
}

export type CliOptionShape = Readonly<Record<string, z.ZodType>>;

export type CliOptionValues<CliOptions extends CliOptionShape> = {
  readonly [Key in keyof CliOptions]: z.output<CliOptions[Key]>;
};

export interface CliSessionTarget {
  readonly description: string;
  readonly open?: CliTargetOpening;
}

export interface CliTargetOpening {
  readonly contract: {
    readonly name: string;
    readonly inputSchema: z.ZodObject;
  };
  readonly fields: Readonly<Record<string, CliOpeningFieldProjection>>;
}

export interface CliOpeningFieldProjection extends CliFieldProjection {
  readonly values?: readonly [string, ...string[]];
  readonly callerPath?: true;
  readonly members?: {
    readonly options: Readonly<Record<string, CliFieldProjection>>;
    readonly fixed?: Readonly<Record<string, string>>;
  };
}

export interface ContractCliOpeningOption {
  readonly field: string;
  readonly key: string;
  readonly description: string | undefined;
  readonly schema: z.ZodType;
  readonly callerPath: boolean;
}

export interface ContractCliSessionTarget {
  readonly key: string;
  readonly schema: z.ZodType;
  readonly opening: string | undefined;
  readonly options: readonly ContractCliOpeningOption[];
  readonly admitOpening: (
    operation: string,
    values: Readonly<Record<string, unknown>>,
  ) => Result<Readonly<Record<string, unknown>>, AnalysisInputError>;
}

export interface CliEvidenceTargets<Field extends string> {
  readonly fields: {
    readonly [Key in Field]?: CliFieldProjection & {
      readonly description: string;
    };
  };
  readonly source: CliTargetOpening;
}

export interface ContractCliEvidenceTarget {
  readonly field: string;
  readonly key: string;
  readonly schema: z.ZodType;
}

export interface ContractCliEvidenceTargets {
  readonly source: string;
  readonly targets: readonly ContractCliEvidenceTarget[];
  readonly options: readonly ContractCliOpeningOption[];
  readonly sourceFlags: Readonly<Record<string, string>>;
  readonly admitSource: (
    operation: string,
    values: Readonly<Record<string, unknown>>,
  ) => Result<Readonly<Record<string, unknown>>, AnalysisInputError>;
}

export interface CliNullFlag {
  readonly key: string;
  readonly description: string;
}

export interface CliViewDelivery {
  readonly invalidJson: string;
  readonly kind?: AnalysisViewRequest["kind"];
  readonly viewSelectsSummary?: true;
}

export interface CliOnlyOption {
  readonly key: string;
  readonly description: string | undefined;
  readonly schema: z.ZodType;
}

export interface CliEvidenceDeliveryChoice {
  readonly detail: CliDeliveryDetail;
  readonly evidenceOutput: string | undefined;
  readonly view?: AnalysisViewRequest;
  readonly rerunRecoversResult: boolean;
}

export interface CliSelectorOption {
  readonly name: string;
  readonly description: string;
  readonly kind?: CliSelectorKind;
  readonly required?: true;
  readonly alternative?: CliSelectorAlternative;
}

export interface CliSelectorAlternative {
  readonly name: string;
  readonly description: string;
  readonly schema: z.ZodType<string>;
  readonly selects: (value: string) => string;
}

export interface ContractCliSelectorAlternative {
  readonly key: string;
  readonly valueKey: string;
  readonly schema: z.ZodType;
  readonly selects: (value: string) => string;
}

export interface ContractCliSelectorOption {
  readonly key: string;
  readonly valueKey: string;
  readonly description: string;
  readonly schema: z.ZodType;
  readonly kind: CliSelectorKind;
  readonly required: boolean;
  readonly alternative: ContractCliSelectorAlternative | undefined;
}

export interface ContractCliParameter {
  readonly field: string;
  readonly key: string;
  readonly positional: boolean;
  readonly alias: string | undefined;
  readonly description: string | undefined;
  readonly schema: z.ZodType;
  readonly inbound: boolean;
  readonly booleanFlag: boolean;
  readonly cliDefault: string | number | boolean | undefined;
  readonly repeatable: boolean;
  readonly decimal: boolean;
  readonly callerPath: boolean;
  readonly jsonText: boolean;
  readonly delivery: boolean;
  readonly viewSelection: boolean;
  readonly runtimeJson: string | undefined;
  readonly jsonInput: boolean;
  readonly checkJsonInput: CliJsonInputCheck | undefined;
  readonly nullFlag: string | undefined;
  readonly member: readonly string[] | undefined;
  readonly selectorOption: ContractCliSelectorOption | undefined;
  readonly group: readonly string[] | undefined;
}

export interface ContractCliAdmission {
  readonly input: Record<string, unknown>;
  readonly parsed: unknown;
  readonly parseWholeInput:
    | (() => Result<unknown, AnalysisInputError>)
    | undefined;
  readonly delivery: CliEvidenceDeliveryChoice | undefined;
}

export interface ContractCliIssue {
  readonly path: readonly PropertyKey[];
  readonly message: string;
  readonly issue: z.core.$ZodIssue;
}

export interface ContractCliDescription {
  readonly command: string;
  readonly description: string;
  readonly contract: ProjectedContract;
  readonly fields: Readonly<Record<string, z.ZodType>>;
  readonly parameters: readonly ContractCliParameter[];
  readonly cliOnlyOptions: readonly CliOnlyOption[];
  readonly cliPositionals: readonly CliOnlyOption[];
  readonly omitted: Readonly<Record<string, string>>;
  readonly handlerFields: readonly string[];
  readonly fixedFields: Readonly<Record<string, string>>;
  readonly optionConstraints: Readonly<Record<string, unknown>> | undefined;
  readonly checkOptions:
    | ((
        options: Readonly<Record<string, unknown>>,
      ) => readonly ContractCliIssue[])
    | undefined;
  readonly toContractInput: (
    values: Readonly<Record<string, unknown>>,
  ) => Record<string, unknown>;
  readonly callerInputs: (
    values: Readonly<Record<string, unknown>>,
  ) => CallerInputPaths;
  readonly cliOptionValues: (
    values: Readonly<Record<string, unknown>>,
  ) => Readonly<Record<string, unknown>>;
  readonly sessionTarget: ContractCliSessionTarget | undefined;
  readonly evidenceTargets: ContractCliEvidenceTargets | undefined;
  readonly inputBinding: {
    readonly operation: string;
    readonly fields: Readonly<Record<string, string>>;
    readonly flags: Readonly<Record<string, string>>;
  };
  readonly evidenceDelivery: boolean;
  readonly admit: (
    values: Readonly<Record<string, unknown>>,
  ) => Result<ContractCliAdmission, AnalysisInputError>;
  readonly admitDeliveryOptions: (
    values: Readonly<Record<string, unknown>>,
  ) => Result<Record<string, unknown>, AnalysisInputError>;
}
