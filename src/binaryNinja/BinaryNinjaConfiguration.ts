import { MAX_NODE_TIMER_DELAY_MS } from "../domain/analysisResourceLimits.js";
import { jsonRecordSchema } from "../domain/jsonRecord.js";
import { isRecord } from "../kernel/isRecord.js";
import { readProviderRegistration } from "../providers/ReadProviderRegistration.js";
import { z } from "zod";
import type { RetainedResourceScope } from "../ports/AnalysisProvider.js";
import { ConfigurationError } from "../domain/configurationErrors.js";
import { err, ok, type Result } from "../domain/result.js";
import { toolSetupRemediation } from "../domain/toolSetupRemediation.js";

export const BINARY_NINJA_DEFAULT_MAX_INPUT_BYTES = 256 * 1024 * 1024;

const loopbackUrl = (value: string): boolean => {
  const url = URL.parse(value);
  if (url === null) return false;
  return (
    ["http:", "https:"].includes(url.protocol) &&
    ["127.0.0.1", "[::1]"].includes(url.hostname) &&
    url.username === "" &&
    url.password === "" &&
    !value.includes("?") &&
    !value.includes("#")
  );
};

const registrationSchema = z
  .object({
    type: z.literal("http").optional(),
    url: z
      .string()
      .trim()
      .refine(
        loopbackUrl,
        "Binary Ninja MCP must use a 127.0.0.1 or [::1] HTTP endpoint without URL credentials, query, or fragment",
      ),
    headers: jsonRecordSchema(z.string()).default({}),
    timeoutMs: z
      .number()
      .int()
      .positive()
      .max(MAX_NODE_TIMER_DELAY_MS)
      .default(300_000),
    maxInputBytes: z
      .number()
      .int()
      .positive()
      .max(Number.MAX_SAFE_INTEGER)
      .default(BINARY_NINJA_DEFAULT_MAX_INPUT_BYTES),
  })
  .strict();

export type BinaryNinjaConfiguration = z.infer<typeof registrationSchema>;

export const readBinaryNinjaConfiguration = (
  path: string,
  options: {
    readonly signal?: AbortSignal;
    readonly resourceScope: RetainedResourceScope;
  },
): Promise<Result<BinaryNinjaConfiguration, ConfigurationError>> =>
  readProviderRegistration(path, options, {
    setting: "REA_BINARY_NINJA_MCP_CONFIG",
    label: "Binary Ninja MCP",
    operation: "binary-ninja:registration",
    parse: (input) => {
      const servers =
        isRecord(input) && isRecord(input.mcpServers)
          ? Object.values(input.mcpServers)
          : [input];
      if (servers.length !== 1)
        return err(
          binaryNinjaConfigurationError(
            "REA_BINARY_NINJA_MCP_CONFIG must name exactly one Binary Ninja MCP server.",
          ),
        );
      const parsed = registrationSchema.safeParse(servers[0]);
      if (!parsed.success)
        return err(
          binaryNinjaConfigurationError(
            "REA_BINARY_NINJA_MCP_CONFIG must contain the Binary Ninja GUI MCP url and optional Authorization header; see docs/providers/binary-ninja.md.",
            parsed.error,
          ),
        );
      try {
        const headers = Object.fromEntries(
          new Headers(Object.entries(parsed.data.headers)),
        );
        return ok({ ...parsed.data, headers });
      } catch {
        return err(
          binaryNinjaConfigurationError(
            "REA_BINARY_NINJA_MCP_CONFIG headers must use valid HTTP names and values (no newlines or non-byte characters); see docs/providers/binary-ninja.md.",
          ),
        );
      }
    },
  });

export const binaryNinjaConfigurationError = (
  constraint: string,
  cause?: unknown,
  remediationAction?: string,
): ConfigurationError =>
  new ConfigurationError(constraint, {
    ...(cause === undefined ? {} : { cause }),
    ...(remediationAction === undefined ? {} : { remediationAction }),
    settings: [{ setting: "REA_BINARY_NINJA_MCP_CONFIG", constraint }],
  });

export const BINARY_NINJA_NOT_CONFIGURED_REMEDIATION = toolSetupRemediation(
  "binary-ninja",
  "Set REA_BINARY_NINJA_MCP_CONFIG to your Binary Ninja GUI MCP registration JSON; see docs/providers/binary-ninja.md.",
);
