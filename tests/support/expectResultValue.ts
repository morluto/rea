import type { Result } from "../../src/domain/result.js";

export const expectResultValue = <Value, Failure>(
  result: Result<Value, Failure>,
): Value => {
  if (!result.ok)
    throw new Error("Expected a successful result", { cause: result.error });
  return result.value;
};

export const expectOk = <
  T extends
    | { readonly ok: true; readonly value: { readonly result: unknown } }
    | { readonly ok: false; readonly error: unknown },
>(
  executed: T,
): Extract<T, { readonly ok: true }> => {
  if (!executed.ok) {
    throw new Error(JSON.stringify(executed.error, null, 2));
  }
  return executed as Extract<T, { readonly ok: true }>;
};
