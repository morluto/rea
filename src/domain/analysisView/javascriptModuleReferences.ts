import { z } from "zod";
import { prefixedDigestSchema } from "../digests.js";
import {
  applicationGraphEvidenceSchema,
  applicationNodeIdentitySchema,
} from "../javascript/javascriptApplicationEvidenceSchemas.js";

const moduleKindSchema = z.enum([
  "javascript-asset",
  "javascript-module",
  "source-module",
]);

export const javascriptModuleReferencesRequestSchema = z.strictObject({
  kind: z.literal("javascript"),
  collection: z.literal("modules"),
  projection: z.literal("references"),
  where: z
    .strictObject({
      path: z.string().nullable().optional(),
      kind: moduleKindSchema.optional(),
      imports_node_id: prefixedDigestSchema("jag_node")
        .describe(
          "Return modules with a retained direct imports edge to this node ID.",
        )
        .optional(),
    })
    .default({}),
  offset: z.int().nonnegative().default(0),
  limit: z.int().positive().default(64),
});

export const javascriptFactBasisSchema = z.strictObject({
  authority: applicationGraphEvidenceSchema.shape.authority,
  state: applicationGraphEvidenceSchema.shape.state,
  confidence: applicationGraphEvidenceSchema.shape.confidence,
});

type JavaScriptFactBasis = z.infer<typeof javascriptFactBasisSchema>;

export const javascriptFactBasis = (
  evidence: Iterable<JavaScriptFactBasis>,
): JavaScriptFactBasis[] => {
  const support = new Map<string, JavaScriptFactBasis>();
  for (const { authority, state, confidence } of evidence)
    support.set(`${authority}:${state}:${confidence}`, {
      authority,
      state,
      confidence,
    });
  return [...support.values()];
};

export const javascriptModuleReferenceSchema = z.strictObject({
  node_id: prefixedDigestSchema("jag_node"),
  kind: moduleKindSchema,
  path: z.string().nullable(),
  identity: applicationNodeIdentitySchema,
  retained_source_range_count: z.int().nonnegative(),
  basis: z.array(javascriptFactBasisSchema).min(1),
});

export type JavaScriptModuleReference = z.infer<
  typeof javascriptModuleReferenceSchema
>;
