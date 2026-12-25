import { z } from "zod";

import {
  SUPPORTED_CLIENT_DEFINITIONS,
  supportedClientDefinition,
  type SupportedClientName,
} from "../application/SupportedClients.js";
import { suggestCommand } from "./commandSuggestion.js";

const supportedClientIds = SUPPORTED_CLIENT_DEFINITIONS.map(({ name }) => name);

const normalizedClientName = (input: string): string =>
  input
    .trim()
    .toLowerCase()
    .replace(/[-_\s]+/gu, "_");

export const resolveSupportedClientName = (
  input: string,
): SupportedClientName | undefined => {
  const key = normalizedClientName(input);
  return (
    supportedClientIds.find((id) => id === key) ??
    supportedClientIds.find((id) =>
      (supportedClientDefinition(id).mcpAdd?.aliases ?? []).some(
        (alias) => normalizedClientName(alias) === key,
      ),
    )
  );
};

const unknownClientMessage = (
  input: unknown,
  candidates: readonly string[],
): string | undefined => {
  if (typeof input !== "string") return undefined;
  const key = normalizedClientName(input);
  const suggestion = key === "" ? undefined : suggestCommand(key, candidates);
  return suggestion === undefined
    ? `Unknown client '${input}'. Supported clients: ${candidates.join(", ")}.`
    : `Unknown client '${input}'. Did you mean '${suggestion}'?`;
};

const resolvedClientInput = (value: unknown): unknown =>
  typeof value === "string"
    ? (resolveSupportedClientName(value) ?? value)
    : value;

export const supportedClientSchema = z.preprocess(
  resolvedClientInput,
  z.enum(supportedClientIds, {
    error: (issue) => unknownClientMessage(issue.input, supportedClientIds),
  }),
);

const skillClientIds = ["shared", ...supportedClientIds];

export const skillClientSchema = z.preprocess(
  (value) =>
    typeof value === "string" && normalizedClientName(value) === "shared"
      ? "shared"
      : resolvedClientInput(value),
  z.union([z.literal("shared"), z.enum(supportedClientIds)], {
    error: (issue) => unknownClientMessage(issue.input, skillClientIds),
  }),
);
