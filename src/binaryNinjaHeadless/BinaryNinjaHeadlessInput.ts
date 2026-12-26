import { toolContract } from "../contracts/toolContracts.js";
import { AnalysisInputError } from "../domain/analysisErrorCore.js";
import type { BinaryTarget } from "../domain/binaryTargetTypes.js";
import { analysisInputErrorFromIssues } from "../domain/inputIssueProjection.js";
import { jsonValueSchema, type JsonValue } from "../domain/jsonValue.js";
import { err, ok, type Result } from "../domain/result.js";
import type { BinaryNinjaHeadlessOperation } from "./BinaryNinjaHeadlessProviderCapabilities.js";

export const parseBinaryNinjaHeadlessInput = (
  operation: BinaryNinjaHeadlessOperation,
  parameters: Readonly<Record<string, JsonValue>>,
  target: BinaryTarget,
): Result<Readonly<Record<string, JsonValue>>, AnalysisInputError> => {
  const parsed = toolContract(operation).inputSchema.safeParse(parameters);
  if (!parsed.success)
    return err(
      analysisInputErrorFromIssues(operation, parsed.error.issues, parameters, {
        cause: parsed.error,
      }),
    );
  const issue = (
    path: string,
    reason: "missing_argument" | "invalid_format" | "invalid_value",
    message: string,
  ) =>
    err(
      new AnalysisInputError(operation, undefined, [
        { path: [path], reason, message },
      ]),
    );
  const value: Record<string, JsonValue> = {};
  for (const [key, entry] of Object.entries(parsed.data))
    if (entry !== undefined) value[key] = jsonValueSchema.parse(entry);
  if (
    typeof value.document === "string" &&
    value.document !== target.path &&
    value.document !== target.sourcePath
  )
    return issue(
      "document",
      "invalid_value",
      "The document must be the admitted target path; omit document or pass that path.",
    );
  if (
    (operation === "xrefs" || operation === "resolve_containing_procedure") &&
    value.address === undefined
  )
    return issue(
      "address",
      "missing_argument",
      "Headless Binary Ninja analysis requires an explicit 0x-prefixed address.",
    );
  for (const key of ["address", "procedure"]) {
    const selector = value[key];
    if (selector === undefined) continue;
    if (
      typeof selector !== "string" ||
      !/^0[xX][0-9a-fA-F]+$/u.test(selector) ||
      (key === "address" && !selector.startsWith("0x"))
    ) {
      if (key === "procedure") continue;
      return issue(
        key,
        "invalid_format",
        "Binary Ninja addresses are 0x-prefixed hexadecimal.",
      );
    }
    if (selector.slice(2).replace(/^0+/u, "").length > 16)
      return issue(
        key,
        "invalid_value",
        "Use a Binary Ninja address between 0x0 and 0xffffffffffffffff.",
      );
  }
  if (typeof value.procedure === "string" && value.procedure.length === 0)
    return issue(
      "procedure",
      "invalid_value",
      "Supply a function name or 0x entry address.",
    );
  if (value.mode === "regex" && typeof value.pattern === "string")
    try {
      new RegExp(value.pattern, value.case_sensitive === true ? "u" : "iu");
    } catch (cause: unknown) {
      return err(
        new AnalysisInputError(operation, { cause }, [
          {
            path: ["pattern"],
            reason: "invalid_format",
            message: "Supply a valid ECMAScript Unicode regular expression.",
          },
        ]),
      );
    }
  return ok(value);
};
