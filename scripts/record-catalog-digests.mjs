import { writeFile } from "node:fs/promises";

import {
  createCatalogDigestProfiles,
  createCatalogIdentity,
  DEFAULT_CATALOG_IDENTITY,
} from "#dist/contracts/catalog/catalogIdentity.js";
import { RECORDED_CATALOG_DIGEST_PROFILES } from "#dist/contracts/catalog/recordedCatalogDigests.js";
import { MCP_TOOL_PACKS } from "#dist/contracts/mcpToolPacks.js";
import { contractsForToolFamilies } from "#dist/contracts/toolFamilies.js";
import { promptsForToolFamilies } from "#dist/contracts/promptToolFamilyScope.js";

/** @param {import("#dist/contracts/catalog/recordedCatalogDigests.js").CatalogDigestProfiles} profiles */
const frozenProfiles = (profiles) => {
  const entries = Object.entries(profiles)
    .map(
      ([output, digests]) =>
        `${JSON.stringify(output)}: Object.freeze(${JSON.stringify(digests)})`,
    )
    .join(",");
  return `Object.freeze({${entries}})`;
};

const digestProfiles =
  RECORDED_CATALOG_DIGEST_PROFILES === undefined
    ? {
        off: DEFAULT_CATALOG_IDENTITY.digests,
        compact: createCatalogIdentity({ outputSchemaProfile: "compact" })
          .digests,
      }
    : createCatalogDigestProfiles();
const packs = MCP_TOOL_PACKS.filter(({ id }) => id !== "all").map(
  ({ families }) => {
    const selection = new Set(families);
    const profiles = createCatalogDigestProfiles(
      contractsForToolFamilies(selection),
      promptsForToolFamilies(selection),
    );
    return `Object.freeze({families: Object.freeze(${JSON.stringify(families)}), profiles: ${frozenProfiles(profiles)}})`;
  },
);
const defaultCounts = JSON.stringify(DEFAULT_CATALOG_IDENTITY.counts);
await writeFile(
  new URL(
    "../dist/contracts/catalog/recordedCatalogDigests.js",
    import.meta.url,
  ),
  `/** Recorded from compiled catalog profiles by scripts/record-catalog-digests.mjs; do not edit. */\nexport const RECORDED_CATALOG_DIGEST_PROFILES = ${frozenProfiles(digestProfiles)};\nexport const RECORDED_TOOL_PACK_DIGESTS = Object.freeze([${packs.join(",")}]);\nexport const RECORDED_DEFAULT_CATALOG_IDENTITY = Object.freeze({ counts: Object.freeze(${defaultCounts}), digests: RECORDED_CATALOG_DIGEST_PROFILES.off });\n`,
  "utf8",
);
