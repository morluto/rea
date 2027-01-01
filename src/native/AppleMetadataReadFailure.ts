import { parseFailureFromCause } from "../domain/parseFailure.js";
export const expectedAppleMetadataReadFailure = (
  cause: unknown,
): string | null => {
  const failure = parseFailureFromCause(cause);
  if (failure !== undefined) return failure.message;
  if (
    cause instanceof TypeError &&
    "code" in cause &&
    cause.code === "ERR_ENCODING_INVALID_ENCODED_DATA"
  )
    return cause.message;
  return null;
};
