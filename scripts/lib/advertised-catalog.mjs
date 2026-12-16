import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { Client } from "@modelcontextprotocol/client";

import { createOwnedMcpStdioTransport } from "./owned-mcp-stdio.mjs";
import { VerifierFixture, withVerifierFixture } from "./verifier-fixture.mjs";
import { completeEvidenceClient } from "./complete-evidence.mjs";

const root = resolve(dirname(fileURLToPath(import.meta.url)), "../..");

const advertisedProfiles = async () => {
  const [
    { mcpInputSchemaProfileSchema },
    { mcpOutputSchemaProfileSchema },
    { mcpToolCatalogProfileSchema },
  ] = await Promise.all([
    import("../../dist/config/mcpInputSchemaProfile.js"),
    import("../../dist/config/mcpOutputSchemaProfile.js"),
    import("../../dist/config/mcpToolCatalogProfile.js"),
  ]);
  const inputs = mcpInputSchemaProfileSchema.options;
  const outputs = mcpOutputSchemaProfileSchema.options;
  const count = Math.max(inputs.length, outputs.length);
  return mcpToolCatalogProfileSchema.options.flatMap((catalog) =>
    Array.from({ length: count }, (_, index) => ({
      input: inputs[index % inputs.length],
      output: outputs[index % outputs.length],
      catalog,
    })),
  );
};

const listPackagedTools = async (profile, packageRoot) => {
  // The listing must not depend on the developer's account or configuration.
  const fixture = await VerifierFixture.open({
    prefix: "rea-advertised-catalog-",
  });
  const home = fixture.path;
  const environment = {
    PATH: process.env.PATH ?? "",
    HOME: home,
    USERPROFILE: home,
    XDG_CONFIG_HOME: join(home, "config"),
    XDG_CACHE_HOME: join(home, "cache"),
    XDG_STATE_HOME: join(home, "state"),
    REA_MCP_INPUT_SCHEMA_PROFILE: profile.input,
    REA_MCP_OUTPUT_SCHEMA_PROFILE: profile.output,
    REA_MCP_TOOL_CATALOG_PROFILE: profile.catalog,
  };
  if (process.env.SystemRoot !== undefined)
    environment.SystemRoot = process.env.SystemRoot;
  return withVerifierFixture(fixture, async () => {
    const transport = await createOwnedMcpStdioTransport({
      command: process.execPath,
      arguments: [join(packageRoot, "scripts/rea.mjs"), "mcp"],
      cwd: home,
      hostEnvironment: environment,
      expectedCommand: null,
      sweepTokenOwnedProcesses: true,
    });
    const client = completeEvidenceClient(
      new Client({ name: "rea-advertised-catalog", version: "1" }),
    );
    fixture.releaseAfter(() => client.close());
    try {
      await client.connect(transport);
      return (await client.listTools()).tools;
    } catch (cause) {
      throw new Error(
        `packaged MCP listing failed for ${describeProfile(profile)}: ${String(cause)}\n${transport.diagnostics()?.stderr ?? ""}`,
        { cause },
      );
    }
  });
};

const describeProfile = ({ input, output, catalog }) =>
  `${input}/${output}/${catalog}`;

export const listAdvertisedCatalogs = async (packageRoot = root) => {
  const profiles = await advertisedProfiles();
  return Promise.all(
    profiles.map(async (profile) => ({
      profile,
      tools: await listPackagedTools(profile, packageRoot),
    })),
  );
};

export const distinctAdvertisedSchemas = (catalogs) => {
  const schemas = new Map();
  for (const { profile, tools } of catalogs)
    for (const tool of tools)
      for (const kind of ["inputSchema", "outputSchema"]) {
        const schema = tool[kind];
        if (schema === undefined) continue;
        const key = JSON.stringify(schema);
        const site = {
          profile: describeProfile(profile),
          tool: tool.name,
          kind,
        };
        const entry = schemas.get(key);
        if (entry === undefined) schemas.set(key, { schema, sites: [site] });
        else entry.sites.push(site);
      }
  return [...schemas.values()];
};
