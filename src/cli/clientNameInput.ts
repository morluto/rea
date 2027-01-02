import { z } from "zod";

import {
  SUPPORTED_CLIENT_DEFINITIONS,
  type SupportedClientName,
} from "../application/SupportedClients.js";
import {
  isMcpRegistrationClientId,
  MCP_REGISTRATION_CLIENT_ALIASES,
  MCP_REGISTRATION_CLIENTS,
} from "../contracts/mcpRegistration.js";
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
  const direct = supportedClientIds.find((id) => id === key);
  if (direct !== undefined) return direct;
  for (const id of Object.keys(MCP_REGISTRATION_CLIENTS)) {
    if (!isMcpRegistrationClientId(id)) continue;
    const aliases = MCP_REGISTRATION_CLIENT_ALIASES[id] ?? [];
    if (aliases.some((alias) => normalizedClientName(alias) === key))
      return MCP_REGISTRATION_CLIENTS[id];
  }
  return undefined;
};

const unknownClientMessage = (
  input: unknown,
  candidates: readonly string[],
): string | undefined => {
  if (typeof input !== "string") return undefined;
  const suggestion = suggestCommand(normalizedClientName(input), candidates);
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
