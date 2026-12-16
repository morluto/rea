import { ownedJsonValueSchema, type JsonValue } from "../domain/jsonValue.js";
import { ok, type Result } from "../domain/result.js";

export const jsonValueResult = <Error>(
  result: Result<unknown, Error>,
): Result<JsonValue, Error> =>
  result.ok ? ok(ownedJsonValueSchema.parse(result.value)) : result;
