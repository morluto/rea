import { z } from "zod";

import type { AnalysisInputError } from "../domain/analysisErrorCore.js";
import type { AnalysisViewRequest } from "../domain/analysisView/analysisViewRequest.js";
import { getEvidenceInputContract } from "../domain/evidenceInputContract.js";
import { analysisInputErrorFromIssues } from "../domain/inputIssueProjection.js";
import { err, ok, type Result } from "../domain/result.js";
import {
  analysisEvidenceDeliveryOptions,
  cliEvidenceDeliveryInputError,
} from "./analysisEvidenceDeliveryOptions.js";
import { cliJsonCallerPathSchema } from "./cliJsonInput.js";
import { parseCliJsonOption } from "./cliJsonOption.js";
import type {
  CliEvidenceDeliveryChoice,
  CliOnlyOption,
  CliOptionShape,
  CliContractProjection,
  CliViewDelivery,
  ContractCliSessionTarget,
  ContractField,
  DocumentContract,
  ProjectedContract,
} from "./contractCliDescriptionTypes.js";
import {
  admitsOmission,
  core,
  describeCliOnlyOption,
  describeSessionTarget,
  projectedCommand,
  selectCliOptionValues,
  viewOptionHelp,
} from "./contractCliSchemaProjection.js";

export interface CliDocumentProjection<
  Field extends string,
  CliOptions extends CliOptionShape = CliOptionShape,
> extends Pick<
  CliContractProjection<Field, CliOptions>,
  | "command"
  | "description"
  | "omit"
  | "cliOptions"
  | "sessionTarget"
  | "evidenceDelivery"
  | "viewDelivery"
> {
  readonly document: string;
  readonly callerPaths?: readonly (readonly string[])[];
}

export interface ContractCliDocumentDescription {
  readonly command: string;
  readonly description: string;
  readonly contract: DocumentContract;
  readonly key: string;
  readonly documentDescription: string;
  readonly content: z.ZodType;
  readonly callerPaths: readonly (readonly string[])[];
  readonly omitted: Readonly<Record<string, string>>;
  readonly flagged: Readonly<Record<string, string>>;
  readonly documentRefusals: Readonly<Record<string, string>>;
  readonly sessionTarget: ContractCliSessionTarget | undefined;
  readonly deliveryOptions: readonly CliOnlyOption[];
  readonly admitDelivery: (
    values: Readonly<Record<string, unknown>>,
  ) => Result<CliEvidenceDeliveryChoice | undefined, AnalysisInputError>;
  readonly cliOnlyOptions: readonly CliOnlyOption[];
  readonly cliOptionValues: (
    values: Readonly<Record<string, unknown>>,
  ) => Readonly<Record<string, unknown>>;
}

const admitDocumentCallerPath = (
  schema: z.ZodType,
  path: readonly string[],
): z.ZodType => {
  const [head, ...tail] = path;
  if (head === undefined) {
    const admitted =
      core(schema) instanceof z.ZodArray
        ? z.array(cliJsonCallerPathSchema)
        : cliJsonCallerPathSchema;
    const field = admitsOmission(schema) ? admitted.optional() : admitted;
    const description = schema.description ?? core(schema).description;
    return description === undefined ? field : field.describe(description);
  }
  if (
    schema instanceof z.ZodOptional ||
    schema instanceof z.ZodExactOptional ||
    schema instanceof z.ZodDefault ||
    schema instanceof z.ZodPrefault ||
    schema instanceof z.ZodNullable ||
    schema instanceof z.ZodReadonly
  )
    return z.clone(
      schema,
      {
        ...schema.def,
        innerType: admitDocumentCallerPath(schema.unwrap() as z.ZodType, path),
      },
      { parent: true },
    );
  if (schema instanceof z.ZodUnion)
    return z.clone(
      schema,
      {
        ...schema.def,
        options: schema.options.map((option) =>
          admitDocumentCallerPath(option as z.ZodType, path),
        ),
      },
      { parent: true },
    );
  if (schema instanceof z.ZodObject && Object.hasOwn(schema.shape, head))
    return z.clone(
      schema,
      {
        ...schema.def,
        shape: {
          ...schema.shape,
          [head]: admitDocumentCallerPath(
            schema.shape[head] as z.ZodType,
            tail,
          ),
        },
      },
      { parent: true },
    );
  return schema;
};

const DOCUMENT_KEY = "inputJson";

const admitDocumentDelivery = (
  contract: Pick<ProjectedContract, "name" | "effects">,
  viewDelivery: (CliViewDelivery & { readonly schema: z.ZodType }) | undefined,
  values: Readonly<Record<string, unknown>>,
): Result<CliEvidenceDeliveryChoice, AnalysisInputError> => {
  const operation = contract.name;
  let view: AnalysisViewRequest | undefined;
  if (viewDelivery !== undefined) {
    const decoded = parseCliJsonOption(
      operation,
      "view",
      values.view as string | undefined,
      viewDelivery.invalidJson,
    );
    if (!decoded.ok) return decoded;
    if (decoded.value !== undefined) {
      const candidate = { view: decoded.value };
      const parsed = z
        .object({ view: viewDelivery.schema })
        .safeParse(candidate);
      if (!parsed.success)
        return err(
          analysisInputErrorFromIssues(
            operation,
            parsed.error.issues,
            candidate,
          ),
        );
      const selected = parsed.data.view as object;
      view = (
        viewDelivery.kind === undefined
          ? selected
          : { kind: viewDelivery.kind, ...selected }
      ) as AnalysisViewRequest;
    }
  }
  const detail =
    (values.detail as "complete" | "summary" | undefined) ??
    (view === undefined ? undefined : "summary");
  const delivery: CliEvidenceDeliveryChoice = {
    detail,
    evidenceOutput: values.evidence_output as string | undefined,
    rerunRecoversResult: contract.effects?.idempotent !== false,
    ...(view === undefined ? {} : { view }),
  };
  const refused = cliEvidenceDeliveryInputError({ ...delivery, operation });
  return refused === undefined ? ok(delivery) : err(refused);
};

export const describeContractDocumentCommand = <
  Contract extends DocumentContract,
  CliOptions extends CliOptionShape = CliOptionShape,
>(
  contract: Contract,
  projection: CliDocumentProjection<ContractField<Contract>, CliOptions>,
): ContractCliDocumentDescription => {
  const omitted: Readonly<Record<string, string>> = Object.fromEntries(
    Object.entries(projection.omit ?? {}).filter(
      (entry): entry is [string, string] => typeof entry[1] === "string",
    ),
  );
  const evidenceDelivery = projection.evidenceDelivery === true;
  const { viewDelivery } = projection;
  if (viewDelivery !== undefined && !evidenceDelivery)
    throw new Error(`${contract.name} view delivery requires evidenceDelivery`);
  const flagged: Readonly<Record<string, string>> = Object.fromEntries(
    (evidenceDelivery
      ? viewDelivery === undefined
        ? ["detail"]
        : ["detail", "view"]
      : []
    ).map((field) => [field, field]),
  );
  for (const field of Object.keys(flagged))
    if (Object.hasOwn(omitted, field))
      throw new Error(
        `${contract.name}.${field} is both omitted and an option`,
      );
  const removed = [...Object.keys(omitted), ...Object.keys(flagged)];
  let admitted: z.ZodType = contract.inputSchema;
  let viewSchema: z.ZodType = z.never();
  if (removed.length > 0) {
    const schema = contract.inputSchema;
    if (!(schema instanceof z.ZodObject))
      throw new Error(`${contract.name} omits fields from a union input`);
    const shape = schema.shape as Record<string, z.ZodType>;
    for (const field of removed)
      if (!Object.hasOwn(shape, field) || !admitsOmission(shape[field]!))
        throw new Error(`${contract.name}.${field} is not an optional field`);
    if (viewDelivery !== undefined) viewSchema = shape.view!;
    admitted = schema.omit(
      Object.fromEntries(removed.map((field) => [field, true])) as never,
    );
  }
  const callerPaths = projection.callerPaths ?? [];
  for (const path of callerPaths)
    admitted = admitDocumentCallerPath(admitted, path);
  const cliOptions: CliOptionShape = projection.cliOptions ?? {};
  const deliveryOptions: readonly CliOnlyOption[] = Object.entries({
    ...(evidenceDelivery
      ? {
          detail:
            viewDelivery?.viewSelectsSummary === true
              ? analysisEvidenceDeliveryOptions.detail.unwrap().optional()
              : analysisEvidenceDeliveryOptions.detail,
          evidence_output: analysisEvidenceDeliveryOptions.evidence_output,
        }
      : {}),
    ...(viewDelivery === undefined
      ? {}
      : {
          view: z.string().optional().describe(viewOptionHelp(viewDelivery)),
        }),
  }).map(describeCliOnlyOption);
  const sessionTarget = describeSessionTarget(projection.sessionTarget);
  const keys = [
    DOCUMENT_KEY,
    ...(sessionTarget === undefined
      ? []
      : [sessionTarget.key, ...sessionTarget.options.map(({ key }) => key)]),
    ...Object.keys(cliOptions),
    ...deliveryOptions.map(({ key }) => key),
  ];
  if (new Set(keys).size !== keys.length)
    throw new Error(`${contract.name} projects two fields to one CLI key`);
  const documentRefusals = Object.fromEntries([
    ...Object.entries(omitted).map(([field, reason]) => [
      field,
      `${field} is not accepted by this command: ${reason}`,
    ]),
    ...Object.entries(flagged).map(([field, key]) => [
      field,
      `${field} is not accepted in the document: pass --${key} beside it`,
    ]),
  ]);
  return {
    command: projectedCommand(contract, projection.command),
    description: projection.description,
    contract,
    key: DOCUMENT_KEY,
    documentDescription: projection.document,
    content: getEvidenceInputContract(admitted).frameSchema,
    callerPaths,
    omitted,
    flagged,
    documentRefusals,
    deliveryOptions,
    admitDelivery: (values) =>
      evidenceDelivery
        ? admitDocumentDelivery(
            contract,
            viewDelivery === undefined
              ? undefined
              : { ...viewDelivery, schema: viewSchema },
            values,
          )
        : ok(undefined),
    sessionTarget,
    cliOnlyOptions: Object.entries(cliOptions).map(describeCliOnlyOption),
    cliOptionValues: (values) => selectCliOptionValues(cliOptions, values),
  };
};
