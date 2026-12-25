import {
  CLIENT_CAPABILITIES_META_KEY,
  CLIENT_INFO_META_KEY,
  PROTOCOL_VERSION_META_KEY,
  type McpServer,
  type ServerContext,
} from "@modelcontextprotocol/server";

import type { ClientFeatureAvailability } from "../contracts/toolOutputSchemaPrimitives.js";
import type { ConnectedClientIdentity } from "../process/ServerIdentity.js";
import { isRecord } from "../kernel/isRecord.js";

export type McpConnectionClientMetadata = Pick<
  McpServer["server"],
  "getClientCapabilities" | "getClientVersion" | "getNegotiatedProtocolVersion"
>;

export const mcpClientMetadata = (
  context: { readonly mcpReq: Pick<ServerContext["mcpReq"], "envelope"> },
  connection: McpConnectionClientMetadata,
) => {
  const envelope = context.mcpReq.envelope;
  const value = (key: string, initialized: () => unknown): unknown =>
    envelope === undefined ? initialized() : Reflect.get(envelope, key);
  const client = implementation(
    value(CLIENT_INFO_META_KEY, () => connection.getClientVersion()),
  );
  const protocolVersion = value(PROTOCOL_VERSION_META_KEY, () =>
    connection.getNegotiatedProtocolVersion(),
  );
  return {
    ...(client === undefined ? {} : { client }),
    clientFeatures: capabilityFeatures(
      value(CLIENT_CAPABILITIES_META_KEY, () =>
        connection.getClientCapabilities(),
      ),
    ),
    ...(typeof protocolVersion === "string" ? { protocolVersion } : {}),
  };
};

const implementation = (value: unknown): ConnectedClientIdentity | undefined =>
  isRecord(value) &&
  typeof value.name === "string" &&
  typeof value.version === "string"
    ? { name: value.name, version: value.version }
    : undefined;

const capabilityFeatures = (value: unknown): ClientFeatureAvailability => {
  const capabilities = isRecord(value) ? value : {};
  const elicitation = isRecord(capabilities.elicitation)
    ? capabilities.elicitation
    : undefined;
  return {
    elicitation_form:
      elicitation !== undefined &&
      (elicitation.form !== undefined || elicitation.url === undefined),
    elicitation_url: elicitation?.url !== undefined,
    roots: capabilities.roots !== undefined,
    sampling: capabilities.sampling !== undefined,
  };
};
