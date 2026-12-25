import { constants } from "node:buffer";
import { printParseErrorCode, visit } from "jsonc-parser";

import {
  AnalysisInputError,
  AnalysisResourceConstraintError,
} from "../domain/analysisErrorCore.js";
import { isHostLimitFailure } from "../domain/parseFailure.js";
import { safeParseJson, type SafeJsonParseResult } from "../domain/safeJson.js";
import { strictUtf8Decoder } from "../domain/strictUtf8.js";

export const JSON_INPUT_RESOURCE_REMEDIATION =
  "Provide a smaller valid JSON value. For Evidence workflows, re-analyze a smaller selection of the original target and use its complete Evidence; splitting JSON text or trimming Evidence fields does not produce valid workflow input.";

export const JSON_BYTE_ORDER_MARK_MESSAGE =
  "JSON input begins with a UTF-8 byte-order mark (EF BB BF), which strict JSON input does not accept. Save the file as UTF-8 without a byte-order mark.";

type JsonInputFailure = Extract<SafeJsonParseResult, { ok: false }> &
  (
    | { readonly kind: "encoding"; readonly location?: never }
    | {
        readonly kind: "syntax";
        readonly location?: { readonly line: number; readonly column: number };
      }
  );

const syntaxHints: Partial<
  Record<ReturnType<typeof printParseErrorCode>, string>
> = {
  CommaExpected: "Expected a comma between entries.",
  ColonExpected: "Expected a colon after the property name.",
  PropertyNameExpected: "Expected a double-quoted property name.",
  ValueExpected: "Expected a JSON value.",
  CloseBraceExpected: "Expected a closing brace.",
  CloseBracketExpected: "Expected a closing bracket.",
  EndOfFileExpected: "Remove extra content after the JSON value.",
  InvalidCommentToken: "Remove the comment.",
  UnexpectedEndOfString: "Expected a closing double quote.",
  InvalidEscapeCharacter: "Check the escape sequence in this string.",
};

export const jsonSyntaxFailure = (
  text: string,
  cause?: unknown,
): JsonInputFailure => {
  const stop = new Error();
  let failure: JsonInputFailure | undefined;
  try {
    visit(
      text,
      {
        onError(code, ...[, , startLine, startColumn]) {
          const line = startLine + 1;
          const column = startColumn + 1;
          const hint =
            syntaxHints[printParseErrorCode(code)] ?? "Check the syntax here.";
          failure = {
            ok: false,
            kind: "syntax",
            error: `Invalid JSON at line ${line}, column ${column}. ${hint}`,
            cause,
            location: { line, column },
          };
          throw stop;
        },
      },
      { disallowComments: true, allowTrailingComma: false },
    );
  } catch (error) {
    if (error !== stop && !isHostLimitFailure(error)) throw error;
  }
  return (
    failure ?? {
      ok: false,
      kind: "syntax",
      error: "Invalid JSON. Check the input syntax.",
      cause,
    }
  );
};

export interface JsonInputField {
  readonly key: string;
  readonly message: string | undefined;
}

export const jsonInputError = (
  operation: string,
  { error, cause, location }: JsonInputFailure,
  field?: JsonInputField,
): AnalysisInputError =>
  new AnalysisInputError(
    operation,
    {
      cause,
      userMessage: error,
      ...(location === undefined
        ? {}
        : {
            remediationAction:
              "Check the JSON at or just before the reported location, then retry.",
          }),
    },
    [
      {
        path: field === undefined ? [] : [field.key],
        reason: "invalid_format",
        expected: "JSON",
        message: field?.message ?? error,
        ...(location === undefined ? {} : { observed: location }),
      },
    ],
  );

export const parseUtf8Json = (
  bytes: Uint8Array,
  operation: string,
  path: string,
  boundary = "json-input",
): Extract<SafeJsonParseResult, { ok: true }> | JsonInputFailure => {
  const stringLimitFailure = (
    cause?: unknown,
    decodedUnits?: number,
  ): AnalysisResourceConstraintError =>
    new AnalysisResourceConstraintError(
      operation,
      "memory",
      "JSON input exceeds the runtime's maximum decoded string length",
      {
        boundary,
        input_path: path,
        input_bytes: bytes.byteLength,
        max_string_code_units: constants.MAX_STRING_LENGTH,
        ...(decodedUnits === undefined
          ? {}
          : { decoded_string_code_units_at_least: decodedUnits }),
      },
      {
        ...(cause === undefined ? {} : { cause }),
        remediationAction: JSON_INPUT_RESOURCE_REMEDIATION,
      },
    );
  let text: string;
  try {
    const decoder = strictUtf8Decoder("preserve");
    if (bytes.byteLength <= constants.MAX_STRING_LENGTH) {
      text = decoder.decode(bytes);
    } else {
      const parts: string[] = [];
      let decodedUnits = 0;
      const append = (part: string): void => {
        decodedUnits += part.length;
        if (decodedUnits > constants.MAX_STRING_LENGTH)
          throw stringLimitFailure(undefined, decodedUnits);
        parts.push(part);
      };
      const chunkBytes = 1024 * 1024;
      for (let offset = 0; offset < bytes.byteLength; offset += chunkBytes)
        append(
          decoder.decode(bytes.subarray(offset, offset + chunkBytes), {
            stream: true,
          }),
        );
      append(decoder.decode());
      text = parts.join("");
    }
  } catch (cause: unknown) {
    if (cause instanceof AnalysisResourceConstraintError) throw cause;
    const code =
      typeof cause === "object" && cause !== null && "code" in cause
        ? cause.code
        : undefined;
    if (code === "ERR_STRING_TOO_LONG") throw stringLimitFailure(cause);
    if (code !== "ERR_ENCODING_INVALID_ENCODED_DATA") throw cause;
    return {
      ok: false,
      kind: "encoding",
      error: "JSON input is not valid UTF-8",
      cause,
    };
  }
  if (text.startsWith("\uFEFF"))
    return {
      ok: false,
      kind: "encoding",
      error: JSON_BYTE_ORDER_MARK_MESSAGE,
      cause: undefined,
    };
  const parsed = safeParseJson(text);
  return parsed.ok ? parsed : jsonSyntaxFailure(text, parsed.cause);
};
