import { z } from "zod";

import {
  jsonInputError,
  jsonSyntaxFailure,
} from "../application/Utf8JsonInput.js";
import type { AnalysisInputError } from "../domain/analysisErrorCore.js";
import { err, ok, type Result } from "../domain/result.js";
import { safeParseJson } from "../domain/safeJson.js";
import { commandInputJsonSchema } from "./commandManifests.js";
import { hasOptionPath } from "./optionFields.js";

export const cliJsonText = <Output>(
  invalidMessage: string,
  schema: z.ZodType<Output>,
) => {
  const decoded = z.string().transform((text, context) => {
    const parsed = safeParseJson(text);
    if (!parsed.ok) {
      context.addIssue({ code: "custom", message: invalidMessage });
      return z.NEVER;
    }
    const result = schema.safeParse(parsed.value);
    if (result.success) return result.data;
    for (const issue of result.error.issues) {
      const field = {
        ...issue,
        cliOptionPresent: hasOptionPath(parsed.value, issue.path),
      };
      context.addIssue(field);
    }
    return z.NEVER;
  });
  decoded.out._zod.toJSONSchema = () => commandInputJsonSchema(schema);
  return decoded;
};

export const parseCliJsonOption = (
  operation: string,
  name: string,
  text: string | undefined,
  message: string,
): Result<unknown, AnalysisInputError> => {
  if (text === undefined) return ok(undefined);
  const parsed = safeParseJson(text);
  return parsed.ok
    ? parsed
    : err(
        jsonInputError(operation, jsonSyntaxFailure(text, parsed.cause), {
          key: name,
          message,
        }),
      );
};
