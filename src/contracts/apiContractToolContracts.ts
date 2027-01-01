import { graphqlContractSchema } from "../domain/apiContract/graphqlContract.js";
import { z } from "zod";
import { apiContractSchema } from "../domain/apiContract/apiContract.js";
import { inspectApiContractInputSchema } from "../domain/apiContract/apiContractQuery.js";
import {
  apiContractPageViewResultSchema,
  apiContractSummaryViewResultSchema,
  graphqlContractPageViewResultSchema,
} from "../domain/analysisView/summarySchemas/apiContractSummarySchemas.js";
import { evidenceResultOf } from "./toolOutputSchemaPrimitives.js";
import { toolContractMetadata, evidenceEffects } from "./toolEffects.js";
import type { ToolContract } from "./toolContractTypes.js";

export const API_CONTRACT_TOOL_CONTRACTS = [
  {
    name: "inspect_api_contract",
    cli: true,
    ...toolContractMetadata("inspect_api_contract", evidenceEffects),
    kind: "application",
    description:
      'Inspect declared APIs in local OpenAPI JSON or OpenAPI YAML (format defaults to "openapi-json"; YAML callers must pass format:"openapi-yaml"), GraphQL SDL or a retained GraphQL introspection JSON result without a session, network requests or target execution. YAML decodes to the same JSON-compatible declaration document and a repeated mapping key is rejected instead of resolved last-value-wins. OpenAPI 3.0/3.1/3.2 returns method/path declarations with source pointers and resolves same-document Path Item JSON Pointers. External references remain unresolved. format:"graphql-sdl" returns types/fields and optional operations_path bindings, preserving aliases, fragment/spread owners and unknowns without expanding fragments or claiming full operation validation. format:"graphql-introspection-json" imports a local introspection result (data.__schema or __schema) into the same types/fields inventory with JSON Pointer provenance, explicit partial/missing-type diagnostics and the same optional operations_path bindings; it never contacts an endpoint or runs introspection. Default summary retains Evidence; view overrides detail. For HTTP rows use view {kind:"api-contract",collection:"operations",methods:["GET"],limit:20}; GraphQL uses view {kind:"graphql-contract",collection:"references",limit:20}. inspect_analysis_view pages the same retained facts. Source declaration coverage stays separate from page exhaustion; max_fact_bytes controls the retained-facts allowance (default 32 MiB, up to 128 MiB); paging does not raise it. Live introspection, runtime behavior and contract comparison are outside scope.',
    inputSchema: inspectApiContractInputSchema,
    outputSchema: evidenceResultOf(
      z.union([
        apiContractSchema,
        graphqlContractSchema,
        apiContractSummaryViewResultSchema,
        apiContractPageViewResultSchema,
        graphqlContractPageViewResultSchema,
      ]),
    ),
    examples: [
      {
        title: "Bind local GraphQL selections to supplied SDL fields",
        input: {
          path: "/artifacts/schema.graphql",
          format: "graphql-sdl",
          operations_path: "/artifacts/queries.graphql",
          view: {
            kind: "graphql-contract",
            collection: "references",
            limit: 20,
          },
        },
      },
      {
        title:
          "Read selected declared HTTP operations without contacting servers",
        input: {
          path: "/artifacts/openapi.json",
          view: {
            kind: "api-contract",
            collection: "operations",
            methods: ["GET"],
            limit: 20,
          },
        },
      },
    ],
  },
] as const satisfies readonly ToolContract[];
