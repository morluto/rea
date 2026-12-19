import { digestCanonicalValue } from "../domain/canonicalDigest.js";
import { isTransportCredentialHeader } from "../domain/explicitSensitiveValues.js";
import type { IdaConfiguration } from "./IdaConfiguration.js";

const isSensitiveHeader = (config: IdaConfiguration, name: string): boolean =>
  isTransportCredentialHeader(name) ||
  (config.sensitive?.headers.some(
    (selected) => selected.toLowerCase() === name.toLowerCase(),
  ) ??
    false);

export const idaExplicitSensitiveValues = (
  config: IdaConfiguration | undefined,
): readonly string[] => {
  if (config === undefined) return [];
  return "headers" in config
    ? Object.entries(config.headers)
        .filter(([name]) =>
          config.sensitive?.headers.some(
            (selected) => selected.toLowerCase() === name.toLowerCase(),
          ),
        )
        .map(([, value]) => value)
    : Object.entries(config.env)
        .filter(([name]) => config.sensitive?.env.includes(name))
        .map(([, value]) => value);
};

export const idaRegistrationDigest = (config: IdaConfiguration): string =>
  digestCanonicalValue(
    "headers" in config
      ? {
          ...config,
          headers: Object.fromEntries(
            Object.entries(config.headers).map(([name, value]) => [
              name,
              isSensitiveHeader(config, name) ? null : value,
            ]),
          ),
        }
      : {
          ...config,
          env: Object.fromEntries(
            Object.entries(config.env).map(([name, value]) => [
              name,
              config.sensitive?.env.includes(name) ? null : value,
            ]),
          ),
        },
    "IDA registration analysis identity",
  );
