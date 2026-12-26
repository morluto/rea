import { getManyValues, isMany, type Many } from "stream-chain/defs.js";
import { jsonParser, type Token } from "stream-json/core/parser.js";
import { isHostLimitFailure } from "../parseFailure.js";
import { strictUtf8Decoder } from "../strictUtf8.js";
import { textFormatProbeWindow } from "../textFormatProbe.js";
import { matchOpenApiVersion } from "./openApiVersion.js";

const AFTER_QUOTE = /(?<=")/u;

export const hasOpenApiJsonVersion = (prefix: Uint8Array): boolean => {
  const window = textFormatProbeWindow(prefix, "{");
  if (window === undefined) return false;
  const tokenize = jsonParser({
    packKeys: true,
    packStrings: true,
    packNumbers: false,
    streamValues: false,
  }) as (text: string) => Many<Token> | symbol;
  let depth = 0;
  let key: string | undefined;
  try {
    const text = strictUtf8Decoder("preserve").decode(window, { stream: true });
    for (const slice of text.split(AFTER_QUOTE)) {
      const tokens = tokenize(slice);
      if (!isMany(tokens)) continue;
      for (const token of getManyValues(tokens)) {
        if (token.name === "startObject" || token.name === "startArray")
          depth += 1;
        else if (token.name === "endObject" || token.name === "endArray")
          depth -= 1;
        else if (depth !== 1) continue;
        else if (token.name === "keyValue") key = token.value;
        else if (
          token.name === "stringValue" &&
          key === "openapi" &&
          matchOpenApiVersion(token.value) !== null
        )
          return true;
      }
    }
  } catch (cause: unknown) {
    if (isHostLimitFailure(cause)) throw cause;
  }
  return false;
};
