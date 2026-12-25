import { z } from "zod";

import { cliCommandFor } from "../contracts/cliCommandNames.js";
import type { AnalysisInputError } from "../domain/analysisErrorCore.js";
import { analysisInputErrorFromIssues } from "../domain/inputIssueProjection.js";
import { localPathStringSchema } from "../domain/localPath.js";
import { err, ok, type Result } from "../domain/result.js";
import { schemaAnnotations } from "../domain/schemaAnnotations.js";
import { absoluteCallerPath } from "../filesystem/callerPath.js";
import { cliJsonText } from "./cliJsonOption.js";
import type {
  CliEvidenceTargets,
  CliInputBranches,
  CliOnlyOption,
  CliOptionShape,
  CliSessionTarget,
  CliOpeningFieldProjection,
  CliTargetOpening,
  CliViewDelivery,
  ContractCliEvidenceTargets,
  ContractCliOpeningOption,
  ContractCliSessionTarget,
  DocumentContract,
  ProjectedContract,
} from "./contractCliDescriptionTypes.js";
import { optionFlagName } from "./optionFields.js";
import { cliDecimalField, cliDecimalShape, isNumericCore } from "./options.js";

export const SESSION_TARGET_KEY = "path";

export const describeCliOnlyOption = ([key, schema]: readonly [
  string,
  z.ZodType,
]): CliOnlyOption => ({ key, description: schema.description, schema });

export const selectCliOptionValues = (
  shape: CliOptionShape,
  values: Readonly<Record<string, unknown>>,
): Readonly<Record<string, unknown>> =>
  Object.fromEntries(
    Object.keys(shape).flatMap((key) =>
      values[key] === undefined ? [] : [[key, values[key]]],
    ),
  );

export const viewOptionHelp = (viewDelivery: CliViewDelivery): string =>
  viewDelivery.viewSelectsSummary === true
    ? "JSON page selection; selects summary delivery, which requires --evidence_output"
    : "JSON page selection; requires --detail summary and --evidence_output";

export const projectedCommand = (
  contract: DocumentContract,
  command: string | undefined,
): string => {
  if (command !== undefined) return command;
  if (contract.cli !== true)
    throw new Error(`${contract.name} does not declare its CLI command`);
  return cliCommandFor(contract.name);
};

export const camelCase = (field: string): string =>
  field.replaceAll(/_([a-z0-9])/gu, (_, letter: string) =>
    letter.toUpperCase(),
  );

const admitsOmissionCache = new WeakMap<z.ZodType, boolean>();

export const admitsOmission = (field: z.ZodType): boolean => {
  const cached = admitsOmissionCache.get(field);
  if (cached !== undefined) return cached;
  const result = z.object({ value: field }).safeParse({}).success;
  admitsOmissionCache.set(field, result);
  return result;
};

const isWrapper = (value: z.ZodType) =>
  value instanceof z.ZodOptional ||
  value instanceof z.ZodExactOptional ||
  value instanceof z.ZodDefault ||
  value instanceof z.ZodPrefault ||
  value instanceof z.ZodNullable ||
  value instanceof z.ZodReadonly;

export const core = (value: z.ZodType): z.ZodType => {
  let current = value;
  while (isWrapper(current)) current = current.unwrap() as z.ZodType;
  return current;
};

export const describedThroughWrappers = (
  value: z.ZodType,
): string | undefined => {
  let current = value;
  while (current.description === undefined && isWrapper(current))
    current = current.unwrap() as z.ZodType;
  return current.description;
};

export const jsonTextField = (declared: z.ZodType, flag: string): z.ZodType => {
  const value =
    declared instanceof z.ZodOptional || declared instanceof z.ZodExactOptional
      ? (declared.unwrap() as z.ZodType)
      : declared;
  const expected =
    core(value) instanceof z.ZodObject ? "a JSON object" : "valid JSON";
  const decoded = cliJsonText(`${flag} must be ${expected}`, value);
  const admitted = admitsOmission(declared) ? decoded.optional() : decoded;
  return declared.description === undefined
    ? admitted
    : admitted.describe(declared.description);
};

export const assertArgvField = (
  contract: string,
  field: string,
  schema: z.ZodType,
) => {
  const current = core(schema);
  const text = (member: z.ZodType): boolean =>
    member instanceof z.ZodString ||
    member instanceof z.ZodEnum ||
    (member instanceof z.ZodLiteral &&
      [...member.values].every((value) => typeof value === "string"));
  const scalar =
    current instanceof z.ZodString ||
    isNumericCore(current) ||
    current instanceof z.ZodBoolean ||
    current instanceof z.ZodEnum ||
    (current instanceof z.ZodUnion &&
      (current.options as readonly z.ZodType[]).every(text));
  const element =
    current instanceof z.ZodArray ? core(current.element as z.ZodType) : null;
  if (
    !scalar &&
    !(
      element instanceof z.ZodString ||
      element instanceof z.ZodEnum ||
      element instanceof z.ZodNumber
    )
  )
    throw new Error(
      `${contract}.${field} has no argv projection; declare one before exposing it on the CLI`,
    );
};

export const inboundView = (field: z.ZodType): z.ZodType | undefined => {
  const inbound = (schema: z.ZodType): z.ZodType | undefined => {
    if (schema instanceof z.ZodPipe && schema.out instanceof z.ZodTransform)
      return inbound(schema.in as z.ZodType) ?? (schema.in as z.ZodType);
    if (schema instanceof z.ZodArray) {
      const element = inbound(schema.element as z.ZodType);
      return element === undefined
        ? undefined
        : (schema.clone({ ...schema.def, element }) as z.ZodType);
    }
    return undefined;
  };
  const view = inbound(core(field));
  if (view === undefined) return undefined;
  const optional = admitsOmission(field) ? view.optional() : view;
  const description = field.description ?? view.description;
  return description === undefined ? optional : optional.describe(description);
};

export const argvDecimal = (field: z.ZodType): z.ZodType => {
  const array = core(field);
  if (
    !(array instanceof z.ZodArray) ||
    !(core(array.element as z.ZodType) instanceof z.ZodNumber)
  )
    return cliDecimalShape({ field }).field;
  if (field instanceof z.ZodDefault)
    throw new Error("A defaulted number array has no argv projection");
  const decimal = new z.ZodArray({
    ...array._zod.def,
    element: cliDecimalField(array.element as z.ZodType),
  });
  const admitted = admitsOmission(field) ? decimal.optional() : decimal;
  return field.description === undefined
    ? admitted
    : admitted.describe(field.description);
};

export const argvOptional = (field: z.ZodType): z.ZodType => {
  if (!(field instanceof z.ZodExactOptional)) return field;
  const optional = (field.unwrap() as z.ZodType).optional();
  return field.description === undefined
    ? optional
    : optional.describe(field.description);
};

const CONDITIONAL_KEYWORDS: ReadonlySet<string> = new Set([
  "if",
  "then",
  "else",
]);
const OBJECT_CONSTRAINTS = [
  "dependentRequired",
  "allOf",
  ...CONDITIONAL_KEYWORDS,
];

const ROOT_ANNOTATIONS: ReadonlySet<string> = new Set([
  "description",
  "title",
  "examples",
]);

const renameConstraint = (
  contract: string,
  value: unknown,
  rename: (field: string) => string,
): unknown => {
  if (typeof value !== "object" || value === null || Array.isArray(value))
    throw new Error(`${contract} has an unsupported object constraint`);
  return Object.fromEntries(
    Object.entries(value).map(([keyword, inner]) => {
      if (CONDITIONAL_KEYWORDS.has(keyword))
        return [keyword, renameConstraint(contract, inner, rename)];
      if (keyword === "required" && Array.isArray(inner))
        return [keyword, inner.map((field: string) => rename(field))];
      if (keyword === "properties" && typeof inner === "object" && inner)
        return [
          keyword,
          Object.fromEntries(
            Object.entries(inner).map(([field, schema]) => [
              rename(field),
              schema,
            ]),
          ),
        ];
      throw new Error(
        `${contract} object constraint keyword ${keyword} has no CLI projection`,
      );
    }),
  );
};

export const projectObjectConstraints = (
  contract: ProjectedContract,
  rename: (field: string) => string,
  discriminatorFields: ReadonlySet<string>,
  cliOptionDependencies: Readonly<Record<string, readonly string[]>>,
  nullFlagLimits: readonly (readonly [flag: string, limit: string])[],
): Record<string, unknown> | undefined => {
  const metadata = contract.inputSchema.meta() ?? {};
  for (const keyword of Object.keys(metadata))
    if (!ROOT_ANNOTATIONS.has(keyword) && !OBJECT_CONSTRAINTS.includes(keyword))
      throw new Error(
        `${contract.name} input keyword ${keyword} has no CLI projection`,
      );
  const { rootDiscriminator } = schemaAnnotations(contract.inputSchema) ?? {};
  if (
    rootDiscriminator !== undefined &&
    !discriminatorFields.has(rootDiscriminator)
  )
    throw new Error(
      `${contract.name} root discriminator ${rootDiscriminator} has no CLI projection`,
    );
  const projected: Record<string, unknown> = {};
  for (const keyword of OBJECT_CONSTRAINTS) {
    const value = metadata[keyword];
    if (value === undefined) continue;
    if (keyword === "allOf") {
      if (!Array.isArray(value) || value.length === 0)
        throw new Error(`${contract.name} has an unsupported allOf constraint`);
      projected[keyword] = value.map((condition) =>
        renameConstraint(contract.name, condition, rename),
      );
      continue;
    }
    projected[keyword] =
      keyword === "dependentRequired"
        ? Object.fromEntries(
            Object.entries(value as Record<string, readonly string[]>).map(
              ([field, required]) => [rename(field), required.map(rename)],
            ),
          )
        : renameConstraint(contract.name, value, rename);
  }
  if (Object.keys(cliOptionDependencies).length > 0)
    projected.dependentRequired = {
      ...(projected.dependentRequired as object | undefined),
      ...cliOptionDependencies,
    };
  if (nullFlagLimits.length > 1)
    throw new Error(`${contract.name} has more than one null flag`);
  for (const [flag, limit] of nullFlagLimits)
    projected.not = {
      required: [flag, limit],
      properties: { [flag]: { const: true } },
    };
  return Object.keys(projected).length === 0 ? undefined : projected;
};

const branchSelectingFlag = (
  branches: readonly (z.ZodType | undefined)[],
): z.ZodType | undefined => {
  const values = branches.map((branch) => {
    const value = branch === undefined ? undefined : core(branch);
    return value instanceof z.ZodLiteral && value.values.size === 1
      ? [...value.values][0]
      : undefined;
  });
  if (
    values.some((value) => typeof value !== "boolean") ||
    new Set(values).size !== 2
  )
    return undefined;
  const omissions = branches.filter((branch) => admitsOmission(branch!));
  if (omissions.length > 1) return undefined;
  const flag = z.boolean();
  return omissions.length === 0
    ? flag
    : flag.default(omissions[0]!.parse(undefined) as boolean);
};

const textValues = (
  field: z.ZodType | undefined,
): readonly string[] | undefined => {
  const value = field === undefined ? undefined : core(field);
  const values =
    value instanceof z.ZodLiteral
      ? [...value.values]
      : value instanceof z.ZodEnum
        ? value.options
        : undefined;
  return values?.every((entry) => typeof entry === "string")
    ? values
    : undefined;
};

const branchSelectingChoice = (
  branches: readonly (z.ZodType | undefined)[],
): z.ZodType | undefined => {
  const valueSets = branches.map(textValues);
  if (valueSets.some((values) => values === undefined)) return undefined;
  const values = valueSets.flatMap((values) => values!);
  const omissions = branches.filter((branch) => admitsOmission(branch!));
  if (new Set(values).size !== values.length || omissions.length > 1)
    return undefined;
  const choice = z.enum(values as [string, ...string[]]);
  const omitted = omissions[0]?.parse(undefined) as string | undefined;
  const chosen =
    omissions.length === 0
      ? choice
      : omitted === undefined
        ? choice.optional()
        : choice.default(omitted);
  const described = branches.find((branch) => branch!.description);
  return described === undefined
    ? chosen
    : chosen.describe(described.description!);
};

const branchOnlyField = (
  branches: readonly (z.ZodType | undefined)[],
): z.ZodType | undefined => {
  const declared = branches.filter(
    (branch): branch is z.ZodType => branch !== undefined,
  );
  const [first] = declared;
  if (
    first === undefined ||
    declared.length === branches.length ||
    declared.some((branch) => branch !== first)
  )
    return undefined;
  if (admitsOmission(first)) return withoutDefault(first);
  const optional = first.optional();
  return first.description === undefined
    ? optional
    : optional.describe(first.description);
};

export const withoutDefault = (schema: z.ZodType): z.ZodType => {
  if (!(schema instanceof z.ZodDefault)) return schema;
  const value: unknown = schema.parse(undefined);
  const omittable = (schema.removeDefault() as z.ZodType).optional();
  return omittable.meta({ ...schema.meta(), default: value });
};

export const selectInputBranches = (
  contract: ProjectedContract,
  selection: CliInputBranches | undefined,
): {
  readonly inputSchema: ProjectedContract["inputSchema"];
  readonly fixed: readonly [field: string, value: string] | undefined;
} => {
  const schema = contract.inputSchema;
  if (selection === undefined) return { inputSchema: schema, fixed: undefined };
  const { field, values } = selection;
  if (schema instanceof z.ZodObject)
    throw new Error(`${contract.name} has one input branch`);
  const covered = new Set<string>();
  const selected = schema.options.filter((branch) => {
    const admitted = textValues(
      (branch.shape as Record<string, z.ZodType>)[field],
    );
    if (admitted === undefined)
      throw new Error(`${contract.name}.${field} does not tell branches apart`);
    const chosen = admitted.filter((value) => values.includes(value));
    if (chosen.length > 0 && chosen.length !== admitted.length)
      throw new Error(`${contract.name}.${field} would narrow an input branch`);
    for (const value of chosen) covered.add(value);
    return chosen.length > 0;
  });
  if (covered.size !== new Set(values).size)
    throw new Error(`${contract.name}.${field} selects no branch for a value`);
  return {
    inputSchema: selected.length === 1 ? selected[0]! : z.union(selected),
    fixed: values.length === 1 ? [field, values[0]] : undefined,
  };
};

export const inputFields = (
  contract: ProjectedContract,
  unprojectedFields: ReadonlySet<string>,
): {
  readonly shape: Record<string, z.ZodType>;
  readonly selectors: ReadonlySet<string>;
} => {
  const schema = contract.inputSchema;
  if (schema instanceof z.ZodObject)
    return {
      shape: schema.shape as Record<string, z.ZodType>,
      selectors: new Set(),
    };
  const shapes = schema.options.map(
    (option) => option.shape as Record<string, z.ZodType>,
  );
  const names = new Set(shapes.flatMap((shape) => Object.keys(shape)));
  const selectors = new Set<string>();
  const shape = Object.fromEntries(
    [...names].map((field) => {
      const branches = shapes.map((shape) => shape[field]);
      const [first] = branches;
      if (branches.every((branch) => branch === first)) return [field, first!];
      const selector =
        branchSelectingFlag(branches) ?? branchSelectingChoice(branches);
      if (selector !== undefined) {
        selectors.add(field);
        return [field, selector];
      }
      const branchOnly = branchOnlyField(branches);
      if (branchOnly !== undefined) return [field, branchOnly];
      if (
        !unprojectedFields.has(field) ||
        branches.some((branch) => branch === undefined)
      )
        throw new Error(
          `${contract.name}.${field} differs between input branches and has no argv projection`,
        );
      return [field, z.union(branches as z.ZodType[])];
    }),
  );
  return { shape, selectors };
};

const describeTargetOpening = (
  opening: CliTargetOpening | undefined,
): {
  readonly options: readonly ContractCliOpeningOption[];
  readonly admit: (
    operation: string,
    values: Readonly<Record<string, unknown>>,
    target: string,
  ) => Result<Readonly<Record<string, unknown>>, AnalysisInputError>;
} => {
  const opener = opening?.contract.name ?? "";
  const shape = (opening?.contract.inputSchema.shape ?? {}) as Record<
    string,
    z.ZodType
  >;
  const memberFields = new Map<
    string,
    { readonly fixed: Readonly<Record<string, string>> }
  >();
  const options: readonly ContractCliOpeningOption[] = Object.entries(
    opening?.fields ?? {},
  ).flatMap(([field, projected]): ContractCliOpeningOption[] => {
    const declared = shape[field];
    if (declared === undefined || field === SESSION_TARGET_KEY)
      throw new Error(`${opener} has no option field ${field}`);
    if (!admitsOmission(declared))
      throw new Error(`${opener}.${field} is required`);
    if (projected.members !== undefined) {
      const object = core(declared);
      if (!(object instanceof z.ZodObject))
        throw new Error(`${opener}.${field} is not an object`);
      const memberShape = object.shape as Record<string, z.ZodType>;
      memberFields.set(field, { fixed: projected.members.fixed ?? {} });
      return Object.entries(projected.members.options).map(
        ([member, memberProjection]) => {
          const memberSchema = memberShape[member];
          if (memberSchema === undefined)
            throw new Error(`${opener}.${field} has no member ${member}`);
          const description =
            memberProjection.description ??
            describedThroughWrappers(memberSchema);
          const schema = argvOptional(memberSchema.optional());
          return {
            field: `${field}.${member}`,
            key: memberProjection.name ?? camelCase(member),
            description,
            schema:
              description === undefined ? schema : schema.describe(description),
            callerPath: false,
          };
        },
      );
    }
    return [describeOpeningOption(opener, field, declared, projected)];
  });
  const keyOf = new Map(options.map(({ field, key }) => [field, key]));
  const callerPaths: ReadonlySet<string> = new Set(
    options.flatMap(({ field, callerPath }) => (callerPath ? [field] : [])),
  );
  return {
    options,
    admit: (operation, values, target) => {
      if (opening === undefined) return ok({});
      const selected: Record<string, unknown> = {};
      for (const { field, key } of options) {
        if (values[key] === undefined) continue;
        const [parent, member] = field.split(".");
        if (member === undefined || parent === undefined) {
          selected[field] = values[key];
          continue;
        }
        const object = (selected[parent] ??= {
          ...memberFields.get(parent)?.fixed,
        }) as Record<string, unknown>;
        object[member] = values[key];
      }
      if (Object.keys(selected).length === 0) return ok({});
      const candidate = {
        ...Object.fromEntries(
          Object.entries(selected).map(([field, value]) => [
            field,
            callerPaths.has(field)
              ? absoluteCallerPath(value as string)
              : value,
          ]),
        ),
        [SESSION_TARGET_KEY]: absoluteCallerPath(target),
      };
      const admitted = opening.contract.inputSchema.safeParse(candidate);
      if (!admitted.success)
        return err(
          analysisInputErrorFromIssues(
            operation,
            admitted.error.issues.map((issue) => {
              const [field, member, ...rest] = issue.path;
              const memberKey =
                typeof field === "string" && typeof member === "string"
                  ? keyOf.get(`${field}.${member}`)
                  : undefined;
              if (memberKey !== undefined)
                return { ...issue, path: [memberKey, ...rest] };
              const key =
                typeof field === "string" ? keyOf.get(field) : undefined;
              return key === undefined
                ? issue
                : {
                    ...issue,
                    path: [
                      key,
                      ...(member === undefined ? [] : [member]),
                      ...rest,
                    ],
                  };
            }),
            selected,
          ),
        );
      const data = admitted.data as Readonly<Record<string, unknown>>;
      return ok(
        Object.fromEntries(
          Object.keys(selected).map((field) => [
            field,
            callerPaths.has(field) ? selected[field] : data[field],
          ]),
        ),
      );
    },
  };
};

const describeOpeningOption = (
  opener: string,
  field: string,
  declared: z.ZodType,
  projected: CliOpeningFieldProjection,
): ContractCliOpeningOption => {
  let schema: z.ZodType;
  if (projected.callerPath === true) {
    if (!(core(declared) instanceof z.ZodString))
      throw new Error(`${opener}.${field} is not a path`);
    schema = localPathStringSchema.optional();
  } else if (projected.values === undefined) {
    assertArgvField(opener, field, declared);
    schema = argvDecimal(argvOptional(declared));
  } else {
    for (const value of projected.values)
      if (!declared.safeParse(value).success)
        throw new Error(`${opener}.${field} does not admit ${value}`);
    schema = z.enum(projected.values).optional();
  }
  const description =
    projected.description ?? describedThroughWrappers(declared);
  if (description !== undefined) schema = schema.describe(description);
  return {
    field,
    key: projected.name ?? camelCase(field),
    description,
    schema,
    callerPath: projected.callerPath === true,
  };
};

export const describeSessionTarget = (
  target: CliSessionTarget | undefined,
): ContractCliSessionTarget | undefined => {
  if (target === undefined) return undefined;
  const { options, admit } = describeTargetOpening(target.open);
  return {
    key: SESSION_TARGET_KEY,
    schema: localPathStringSchema.describe(target.description),
    opening: target.open?.contract.name,
    options,
    admitOpening: (operation, values) =>
      admit(operation, values, values[SESSION_TARGET_KEY] as string),
  };
};

export const describeEvidenceTargets = (
  contract: ProjectedContract,
  shape: Readonly<Record<string, z.ZodType>>,
  targets: CliEvidenceTargets<string> | undefined,
): ContractCliEvidenceTargets | undefined => {
  if (targets === undefined) return undefined;
  const { options, admit } = describeTargetOpening(targets.source);
  const described = Object.entries(targets.fields).flatMap(
    ([field, projected]) => {
      if (projected === undefined) return [];
      const declared = shape[field];
      if (declared === undefined)
        throw new Error(`${contract.name} has no input field ${field}`);
      if (admitsOmission(declared))
        throw new Error(`${contract.name}.${field} is not a required field`);
      return [
        {
          field,
          key: projected.name ?? camelCase(field),
          schema: localPathStringSchema.describe(projected.description),
        },
      ];
    },
  );
  if (described.length === 0)
    throw new Error(`${contract.name} declares no Evidence target`);
  return {
    source: targets.source.contract.name,
    targets: described,
    options,
    sourceFlags: Object.fromEntries(
      options.map(({ field, key }) => [field, `--${optionFlagName(key)}`]),
    ),
    admitSource: (operation, values) => {
      let admitted: Result<
        Readonly<Record<string, unknown>>,
        AnalysisInputError
      > = ok({});
      for (const { key } of described) {
        admitted = admit(operation, values, values[key] as string);
        if (!admitted.ok) return admitted;
      }
      return admitted;
    },
  };
};
