import { jsonObjectSchema, type JsonValue } from "../domain/jsonValue.js";
import { createServerIdentity } from "../process/ServerIdentity.js";
import { silentLogger } from "../logger.js";
import type { Logger } from "pino";
import type { DirectAnalysisDependencies } from "./DirectAnalysisDependencies.js";
import { providerCapabilitySet } from "../contracts/toolOutputSchemaPrimitives.js";
import { providerCapabilitySets } from "./binary/BinarySessionStatus.js";
import { sqliteDatabaseCapability } from "./sqlite/SqliteDatabaseCapability.js";
import { CURRENT_ENTRYPOINT_PATH } from "../process/CurrentEntrypointPath.js";
import { catalogIdentityForToolFamilies } from "../contracts/catalog/catalogIdentity.js";
import { progressiveCatalogIdentity } from "../contracts/catalog/catalogDiscovery.js";
import {
  directAnalysisCleanupFailure,
  projectInvocationFailure,
  withSessionCleanup,
} from "./DirectAnalysisCleanup.js";
import { err, ok, type Result } from "../domain/result.js";
import {
  COMPACT_INPUT_SCHEMA_PRESENTATION,
  resolveMcpOutputSchemaProfile,
} from "../contracts/mcpSchemaPresentation.js";

/** Read target-free provider status and operation availability. */
export const runSessionStatus = async (
  dependencies: Pick<
    DirectAnalysisDependencies,
    "createBinarySession" | "readConfiguration"
  >,
  logger: Logger = silentLogger,
): Promise<Result<JsonValue, JsonValue>> => {
  const config = dependencies.readConfiguration();
  if (!config.ok) return err({ error: projectInvocationFailure(config.error) });
  const session = await dependencies.createBinarySession(config.value, logger);
  return withSessionCleanup(
    session,
    async () => {
      const status = jsonObjectSchema.parse(await session.status());
      const catalog = catalogIdentityForToolFamilies(
        COMPACT_INPUT_SCHEMA_PRESENTATION,
        resolveMcpOutputSchemaProfile(config.value.mcpOutputSchemaProfile),
        config.value.mcpToolFamilies === undefined
          ? undefined
          : new Set(config.value.mcpToolFamilies),
      );
      return ok<JsonValue>({
        ...status,
        capabilities: [
          ...providerCapabilitySet.array().parse(status.capabilities),
          ...providerCapabilitySets([
            sqliteDatabaseCapability(process.versions.node),
          ]),
        ],
        server_identity: createServerIdentity({
          startedAt: new Date().toISOString(),
          commandPath: CURRENT_ENTRYPOINT_PATH,
          catalog:
            config.value.mcpToolCatalogProfile === "hot-cold"
              ? progressiveCatalogIdentity(catalog)
              : catalog,
        }),
      });
    },
    (status, cleanup) => err(directAnalysisCleanupFailure(status, cleanup)),
  );
};
