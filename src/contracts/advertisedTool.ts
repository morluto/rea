import { projectToAdvertisedDialect } from "./advertisedDialectProjection.js";
import {
  presentAdvertisedInput,
  type CompactInputSchemaPresentation,
} from "./compactInputSchema.js";
import {
  presentAdvertisedOutputSchema,
  type CompactOutputSchemaPresentation,
} from "./compactOutputSchema.js";

export interface RecordedOutputAdvertisement {
  readonly recordedTools: ReadonlySet<string>;
  readonly live: CompactOutputSchemaPresentation;
}

export interface AdvertisedToolPresentation {
  readonly input: CompactInputSchemaPresentation | "annotated";
  readonly output:
    | CompactOutputSchemaPresentation
    | RecordedOutputAdvertisement
    | undefined;
}

export interface AdvertisedToolSchemas {
  readonly description?: string | undefined;
  readonly inputSchema?: Record<string, unknown> | undefined;
  readonly outputSchema?: Record<string, unknown> | undefined;
}

const describe = (
  description: string | undefined,
  guidance: readonly string[],
): string | undefined => {
  if (guidance.length === 0) return description;
  const input = guidance.join(" ");
  return description === undefined || description === ""
    ? input
    : `${description}\n\n${input}`;
};

const annotated = new WeakMap<
  object,
  ReturnType<typeof projectToAdvertisedDialect>
>();

const presentInput = (
  schema: Record<string, unknown>,
  presentation: AdvertisedToolPresentation["input"],
): {
  readonly schema: Record<string, unknown>;
  readonly guidance: readonly string[];
} => {
  if (presentation !== "annotated")
    return presentAdvertisedInput(schema, presentation);
  let projected = annotated.get(schema);
  if (projected === undefined)
    annotated.set(schema, (projected = projectToAdvertisedDialect(schema)));
  return projected;
};

export const advertiseToolInput = (
  description: string | undefined,
  inputSchema: Record<string, unknown>,
  presentation: AdvertisedToolPresentation["input"],
): {
  readonly description: string | undefined;
  readonly inputSchema: Record<string, unknown>;
} => {
  const input = presentInput(inputSchema, presentation);
  return {
    description: describe(description, input.guidance),
    inputSchema: input.schema,
  };
};

const compactedOutput = new WeakMap<
  object,
  Map<number, Record<string, unknown>>
>();

export const advertiseToolOutput = (
  outputSchema: Record<string, unknown>,
  presentation: AdvertisedToolPresentation["output"],
  toolName?: string,
): Record<string, unknown> | undefined => {
  if (presentation === undefined) return undefined;
  let budgetBytes: number | undefined;
  if (
    typeof presentation === "object" &&
    presentation !== null &&
    "recordedTools" in presentation
  ) {
    if (toolName === undefined || !presentation.recordedTools.has(toolName))
      budgetBytes = presentation.live.budgetBytes;
  } else {
    budgetBytes = presentation.budgetBytes;
  }
  if (budgetBytes === undefined) return outputSchema;
  let byBudget = compactedOutput.get(outputSchema);
  if (byBudget === undefined)
    compactedOutput.set(outputSchema, (byBudget = new Map()));
  let advertised = byBudget.get(budgetBytes);
  if (advertised === undefined)
    byBudget.set(
      budgetBytes,
      (advertised = presentAdvertisedOutputSchema(outputSchema, {
        budgetBytes,
      })),
    );
  return advertised;
};

export const advertiseTool = (
  canonical: AdvertisedToolSchemas,
  presentation: AdvertisedToolPresentation,
): AdvertisedToolSchemas => {
  const input =
    canonical.inputSchema === undefined
      ? { description: canonical.description }
      : advertiseToolInput(
          canonical.description,
          canonical.inputSchema,
          presentation.input,
        );
  const outputSchema =
    canonical.outputSchema === undefined
      ? undefined
      : advertiseToolOutput(canonical.outputSchema, presentation.output);
  return {
    ...(input.description === undefined
      ? {}
      : { description: input.description }),
    ...("inputSchema" in input ? { inputSchema: input.inputSchema } : {}),
    ...(outputSchema === undefined ? {} : { outputSchema }),
  };
};
