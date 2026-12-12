import { ConfigurationError } from "../domain/configurationErrors.js";
import { err, ok, type Result } from "../domain/result.js";
import { positiveDecimalIntegerSchema } from "../domain/positiveDecimalInteger.js";

/** Parse a bounded launch duration while preserving the caller's default object. */
export const createLaunchDurationParser = <Value>(
  setting: string,
  minimum: number,
  maximum: number,
  defaultMs: number,
  defaultValue: Value,
  fromMilliseconds: (milliseconds: number) => Value,
): ((value: string | undefined) => Result<Value, ConfigurationError>) => {
  const constraint = `${setting} must be a decimal integer from ${String(minimum)} to ${String(maximum)} ms; the default is ${String(defaultMs)} ms`;
  const schema = positiveDecimalIntegerSchema(minimum, maximum, constraint);
  return (value) => {
    if (value === undefined) return ok(defaultValue);
    const parsed = schema.safeParse(value);
    return parsed.success
      ? ok(fromMilliseconds(parsed.data))
      : err(
          new ConfigurationError(`Invalid ${setting}`, {
            cause: parsed.error,
            settings: [{ setting, constraint }],
            remediationAction: `Set ${setting} to a decimal integer from ${String(minimum)} to ${String(maximum)} ms, or unset it for the ${String(defaultMs)} ms default, in the environment that starts REA, then restart REA. update_analysis_settings does not change it.`,
          }),
        );
  };
};
